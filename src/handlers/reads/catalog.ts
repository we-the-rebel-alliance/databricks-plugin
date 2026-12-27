/**
 * `databricks_catalog` (design §4): browse Unity Catalog for free — catalogs, then schemas, then the objects of one
 * schema (tables, functions and volumes). It never reads data and never needs a warehouse, so it is the first tool to
 * call on an unfamiliar workspace.
 *
 * - `{}` → catalogs; `{ catalog }` → its schemas; `{ catalog, schema }` → that schema's tables, functions and volumes.
 * - `filter` matches a case-insensitive substring of the name within what was listed; `limit` (default 100) caps the
 *   items returned.
 * - At the catalogs and schemas levels `pageToken` is passed to the provider list call. At the objects level the
 *   three lists have independent provider cursors, so each call reads every page of tables, functions and volumes,
 *   unions and sorts them stably by kind and name, and pages that merged list with its own continuation token. A
 *   merged page therefore never loses or repeats an object because another provider cursor moved.
 *
 * Names, comments and owners come from Unity Catalog and are untrusted data (design §5.8): they are never put in
 * `message` or `next`, and the result carries `trust: "untrusted"`.
 */
import { refusal, RegisterError } from "@we-the-rebel-alliance/plugin-contract/register"
import { DatabricksError } from "../../domain/errors.js"
import type { Handler } from "../types.js"
import { accountOf } from "./context.js"

const DEFAULT_LIMIT = 100

interface Item {
  readonly name: string
  readonly kind: string
  readonly comment?: string
  readonly owner?: string
  readonly format?: string
  readonly updatedAt?: string
}

const when = (millis: number | undefined): string | undefined => (millis === undefined ? undefined : new Date(millis).toISOString())

/** Pages a list to its end, bounded so a runaway provider cursor cannot loop forever. */
async function everyPage<T>(
  fetch: (pageToken: string | undefined) => Promise<{ readonly items: readonly T[]; readonly nextPageToken?: string }>,
  what: string,
  signal: AbortSignal,
): Promise<T[]> {
  const items: T[] = []
  let pageToken: string | undefined
  for (let page = 0; page < 100; page++) {
    if (signal.aborted) throw new DatabricksError("CANCELLED")
    const answer = await fetch(pageToken)
    items.push(...answer.items)
    pageToken = answer.nextPageToken
    if (pageToken === undefined) return items
    if (items.length > 100_000) break
  }
  throw new RegisterError(refusal("TOO_LARGE", `${what} has more pages than this version reads in one call.`, "Use Databricks to browse the whole list."))
}

const matching = (items: readonly Item[], filter: string | undefined): Item[] => {
  if (!filter) return [...items]
  const needle = filter.toLowerCase()
  return items.filter((item) => item.name.toLowerCase().includes(needle))
}

const catalog: Handler<"catalog"> = async (input, call, deps) => {
  const account = accountOf(input, deps)
  const limit = input.limit ?? DEFAULT_LIMIT
  const page = (maxResults?: number) => ({ ...(input.pageToken ? { pageToken: input.pageToken } : {}), ...(maxResults === undefined ? {} : { maxResults }) })
  if (input.schema && !input.catalog) throw new DatabricksError("INPUT_INVALID", "A schema needs its catalog: pass catalog with schema.", "Pass both catalog and schema, or neither.")
  if (!input.catalog) {
    const answer = await deps.databricks.listCatalogs(account, page(limit), call.signal)
    const items = matching(answer.items.map((item) => ({ name: item.name, kind: "catalog", ...(item.comment ? { comment: item.comment } : {}), ...(item.owner ? { owner: item.owner } : {}) })), input.filter)
    return { state: "ok", trust: "untrusted", level: "catalogs" as const, items: items.slice(0, limit), ...(answer.nextPageToken ? { nextPageToken: answer.nextPageToken } : {}) }
  }
  if (!input.schema) {
    const answer = await deps.databricks.listSchemas(account, input.catalog, page(limit), call.signal)
    const items = matching(answer.items.map((item) => ({ name: item.name, kind: "schema", ...(item.comment ? { comment: item.comment } : {}), ...(item.owner ? { owner: item.owner } : {}) })), input.filter)
    return { state: "ok", trust: "untrusted", level: "schemas" as const, items: items.slice(0, limit), ...(answer.nextPageToken ? { nextPageToken: answer.nextPageToken } : {}) }
  }
  const catalogName = input.catalog
  const schemaName = input.schema
  let offset = 0
  if (input.pageToken !== undefined) {
    const match = /^o:(\d+)$/u.exec(input.pageToken)
    const parsed = match === null ? Number.NaN : Number(match[1])
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      throw new DatabricksError("INPUT_INVALID", "The objects pageToken is not one this method issued.", "Pass the nextPageToken from the previous objects answer, or omit pageToken to start again.")
    }
    offset = parsed
  }
  const pageSize = Math.min(1000, Math.max(limit, 100))
  const [tables, functions, volumes] = await Promise.all([
    everyPage(
      (pageToken) => deps.databricks.listTables(account, catalogName, schemaName, { maxResults: pageSize, ...(pageToken ? { pageToken } : {}) }, call.signal),
      "The tables list",
      call.signal,
    ),
    everyPage(
      (pageToken) => deps.databricks.listFunctions(account, catalogName, schemaName, { maxResults: pageSize, ...(pageToken ? { pageToken } : {}) }, call.signal),
      "The functions list",
      call.signal,
    ),
    everyPage(
      (pageToken) => deps.databricks.listVolumes(account, catalogName, schemaName, { maxResults: pageSize, ...(pageToken ? { pageToken } : {}) }, call.signal),
      "The volumes list",
      call.signal,
    ),
  ])
  const items: Item[] = [
    ...tables.map((item) => ({ name: item.name, kind: item.tableType.toLowerCase() || "table", ...(item.comment ? { comment: item.comment } : {}), ...(item.owner ? { owner: item.owner } : {}), ...(when(item.updatedAt) ? { updatedAt: when(item.updatedAt)! } : {}) })),
    ...functions.map((item) => ({ name: item.name, kind: "function" })),
    ...volumes.map((item) => ({ name: item.name, kind: `volume:${item.volumeType.toLowerCase()}` })),
  ]
  const sorted = matching(items, input.filter).sort((left, right) => (left.kind === right.kind ? left.name.localeCompare(right.name) : left.kind.localeCompare(right.kind)))
  const pageItems = sorted.slice(offset, offset + limit)
  const nextOffset = offset + pageItems.length
  const nextPageToken = nextOffset < sorted.length ? `o:${nextOffset}` : undefined
  return { state: "ok", trust: "untrusted", level: "objects" as const, items: pageItems, ...(nextPageToken ? { nextPageToken } : {}) }
}

export default catalog
