/**
 * `databricks.saved`, the snapshot source (design §11.3), and its `scope.suggest` (`saved_list`):
 *
 * - `saved_read` accepts exactly one `id#sha256` selection in `scope.queries`; there is no caller override field,
 *   the hash is required, and the query's current text must still match it (`INPUT_INVALID`, "the saved query changed
 *   since you chose it"). It fetches that exact query, verifies its id and hash, runs the full read path on the query's
 *   warehouse, and **only if that warehouse is already RUNNING** (`UNAVAILABLE`, "the warehouse is stopped, and this
 *   source never starts one"): this source never starts a warehouse, so it never bills for a start;
 * - it shapes the answer into the registry's `table` at most 8 columns and 100 rows, cells cut at 200 characters, and
 *   a larger result is `TOO_LARGE`, never silently truncated;
 * - `saved_list` is the bind-time suggestion: the account's saved queries as `id#sha256` options, so the id a person
 *   confirms carries the exact SQL text it was chosen as.
 *
 * The contract's register asks each method's declared operations before it runs; the read path's table and function
 * dependency reads are declared on the method and source, and the warehouse policy is the same one every read uses.
 */
import { summaryUserId } from "../../auth/host.js"
import { createHash } from "node:crypto"
import { sourceAccountOf, sourceError, sourceErrorOf } from "./errors.js"
import { typedCell } from "../save/inline.js"
import { reserveStatement, settleStatement } from "../../provider/guards/budget.js"
import { DatabricksError } from "../../domain/errors.js"
import type { StatementAnswer, Warehouse } from "../../ports.js"
import type { Deps } from "../deps.js"
import type { Call } from "../types.js"

/** The registry's `table` output: named columns and rows of typed cells. */
export interface TableData {
  readonly columns: readonly { readonly key: string; readonly label: string }[]
  readonly rows: readonly Record<string, string | number | boolean | null>[]
}

export interface SnapshotAnswer {
  readonly data: TableData
  readonly asOf: string
  /** Independently verified measured usage when available; an unverified cost is omitted, never estimated or zero. */
  readonly cost?: {
    readonly units?: readonly { readonly per: string; readonly count: number }[]
    readonly usd?: number
    readonly usd_micros?: number
  }
  readonly trust: "untrusted"
}

const MAX_COLUMNS = 8
const MAX_ROWS = 100
const CELL = 200

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex")

/** One cell as the registry's table takes it: strings cut at 200 characters, nested values as JSON text. */
function cell(value: unknown): string | number | boolean | null {
  if (value === null || value === undefined) return null
  if (typeof value === "boolean" || typeof value === "number") return value
  if (typeof value === "string") return value.length > CELL ? `${value.slice(0, CELL - 1)}…` : value
  const text = JSON.stringify(value)
  return text.length > CELL ? `${text.slice(0, CELL - 1)}…` : text
}

export interface SavedInput {
  readonly account: string
  /** The confirmed scope: `queries` holds exactly one `id#sha256` selection. */
  readonly scope?: Readonly<Record<string, readonly string[]>>
}

/** `saved_read`: the snapshot, after the read path, on a warehouse that is already running. */
export async function savedRead(deps: Deps, input: SavedInput, call: Call): Promise<SnapshotAnswer> {
  const scope = input.scope
  const scopeKeys = scope === undefined ? [] : Object.keys(scope)
  const queries = scope?.["queries"]
  if (scopeKeys.length !== 1 || scopeKeys[0] !== "queries" || !Array.isArray(queries) || queries.length !== 1) {
    throw sourceError(
      "INPUT_INVALID",
      "A saved read needs exactly one query in scope.queries, bound as id#sha256.",
      "Choose one query from saved_list, confirm its scope.queries as [id#sha256], then read it.",
    )
  }
  const selected = queries[0]!
  if (typeof selected !== "string" || selected.length === 0 || selected.length > 200) {
    throw sourceError("INPUT_INVALID", "The saved query binding is not an id#sha256 selection.", "Choose the query again from saved_list.")
  }
  const match = /^([^#\s]{1,135})#([0-9a-f]{64})$/u.exec(selected)
  if (match === null) {
    throw sourceError("INPUT_INVALID", "The saved query binding must be id#sha256, with the exact 64-character sha256 of its SQL.", "Choose the query again from saved_list, and pass the id#sha256 it offers.")
  }
  const queryId = match[1]!
  const boundSha = match[2]!
  let query: Awaited<ReturnType<Deps["databricks"]["getQuery"]>>
  try {
    query = await deps.databricks.getQuery(input.account, queryId, call.signal)
  } catch (error) {
    throw sourceErrorOf(error)
  }
  if (query.id !== queryId) {
    throw sourceError("INPUT_INVALID", "Databricks answered another saved query than the bound one.", "Choose the query again from saved_list, then read it.")
  }
  const sql = query.queryText
  if (sha256(sql) !== boundSha) {
    throw sourceError("INPUT_INVALID", "The saved query changed since you chose it.", "Choose the query again in the source's binding, and read it with its new sha256.")
  }
  if (query.warehouseId === undefined || query.warehouseId.length === 0) {
    throw sourceError("UNAVAILABLE", "The saved query names no warehouse, so this source cannot read it without starting one.", "Give the saved query a warehouse in the SQL editor, then bind it again.")
  }
  let warehouse: Warehouse
  try {
    warehouse = await deps.databricks.getWarehouse(input.account, query.warehouseId, call.signal)
  } catch (error) {
    throw sourceErrorOf(error)
  }
  if (warehouse.state !== "RUNNING") {
    throw sourceError("UNAVAILABLE", `The saved query's warehouse is ${warehouse.state.toLowerCase()}, and this source never starts one.`, "Start the warehouse in Databricks and read again; a start here would bill without the person asking.")
  }
  let prepared: Awaited<ReturnType<Deps["reads"]["prepare"]>>
  try {
    prepared = await deps.reads.prepare(
      {
        account: input.account,
        sql,
        warehouse: query.warehouseId,
        runningOnly: true,
        tool: "saved_read",
        sessionID: call.sessionID,
        messageID: call.messageID,
        callID: call.id,
      },
      call.signal,
    )
  } catch (error) {
    // The read path's refusals (a missing sign-in, a fence, a policy) are the source contract's, not this plugin's.
    throw sourceErrorOf(error)
  }
  let reservation: Awaited<ReturnType<typeof reserveStatement>>
  try {
    const accountMeta = deps.auth.account(input.account)
    const userId = summaryUserId(deps.auth, input.account, accountMeta.host, accountMeta.role?.groupId, accountMeta.mode)
    reservation = await reserveStatement(deps.ledger, deps.clock, deps.options, {
      account: input.account,
      host: accountMeta.host,
      ...(userId !== undefined ? { userId } : {}),
      sessionId: call.sessionID,
      warehouse: prepared.warehouse,
      maxDurationMs: (deps.options.maxRunSeconds + 60) * 1000,
    })
  } catch (error) {
    throw sourceErrorOf(error)
  }
  const startedAt = deps.clock.now()
  let answer: StatementAnswer
  try {
    answer = await deps.databricks.submit(
      {
        account: input.account,
        operation: "sql.statements.query",
        statement: prepared.sent,
        warehouseId: prepared.warehouseId,
        ...(prepared.catalog ? { catalog: prepared.catalog } : {}),
        ...(prepared.schema ? { schema: prepared.schema } : {}),
        rowLimit: MAX_ROWS + 1,
        byteLimit: 1024 * 1024,
        disposition: "INLINE",
        format: "JSON_ARRAY",
        waitTimeout: 50,
        onWaitTimeout: "CANCEL",
        queryTags: { oc_plugin: "databricks", oc_tool: "saved_read", oc_call: call.id },
      },
      call.signal,
    )
    if (answer.ambiguous) throw new DatabricksError("UNAVAILABLE", "The submit got no answer, so the statement is uncertain and may have run.", "Do not retry automatically. Reconcile its actual usage in system.billing.usage against the kept local reservation; databricks_history({}) shows the statement.")
    if (answer.state === "PENDING" || answer.state === "RUNNING") {
      answer = await deps.databricks.waitForStatement(input.account, answer.statementId, { untilMs: deps.clock.now() + deps.options.maxRunSeconds * 1000 }, call.signal)
      if (answer.state === "PENDING" || answer.state === "RUNNING") {
        await deps.databricks.cancelStatement?.(input.account, answer.statementId, AbortSignal.timeout(10_000)).catch(() => undefined)
      }
    }
  } catch (error) {
    throw sourceErrorOf(error)
  }
  const durationMs = Math.max(0, deps.clock.now() - startedAt)
  let settled: Awaited<ReturnType<typeof settleStatement>> | undefined
  if (reservation && (answer.state === "SUCCEEDED" || answer.state === "FAILED" || answer.state === "CANCELED")) {
    settled = await settleStatement(deps.ledger, deps.clock, deps.options, reservation, { statementId: answer.statementId, durationMs })
  }
  if (answer.state !== "SUCCEEDED") {
    if (answer.state === "FAILED") throw sourceError("UNAVAILABLE", "The saved query failed on its warehouse.", "Fix the query in Databricks; its error is in the SQL editor's history.")
    if (answer.state === "CANCELED") throw sourceError("UNAVAILABLE", "Databricks cancelled the saved query at its 50-second wait.", "Make the query cheaper, or run it in Databricks.")
    throw sourceError("UNAVAILABLE", "The saved query's result is no longer available.", "Run it again in Databricks, then read it.")
  }
  const measured = settled?.reconciliation
  const columns = answer.manifest?.columns ?? []
  if (columns.length > MAX_COLUMNS) {
    throw sourceError("TOO_LARGE", `The saved query returns ${columns.length} columns, and this source reads at most ${MAX_COLUMNS}.`, "Change the query to return at most 8 columns.")
  }
  if (answer.manifest?.truncated === true) {
    throw sourceError("TOO_LARGE", `Databricks truncated the saved query's result, and this source reads only a complete result of at most ${MAX_ROWS} rows.`, "Change the query to return at most 100 rows with no server-side truncation.")
  }
  const total = answer.manifest?.totalRowCount
  if (total !== undefined && total > MAX_ROWS) {
    throw sourceError("TOO_LARGE", `The saved query returns more than ${MAX_ROWS} rows, and this source reads at most ${MAX_ROWS}.`, "Change the query to return at most 100 rows.")
  }
  const rows: (readonly (string | null)[])[] = []
  const push = (values: readonly (readonly (string | null)[])[] | undefined) => {
    for (const row of values ?? []) rows.push(row)
  }
  push(answer.rows)
  if (rows.length > MAX_ROWS) {
    throw sourceError("TOO_LARGE", `The saved query returns more than ${MAX_ROWS} rows, and this source reads at most ${MAX_ROWS}.`, "Change the query to return at most 100 rows.")
  }
  let next = answer.nextChunkIndex
  let guard = 0
  while (next !== undefined) {
    if (++guard > 100) {
      throw sourceError("TOO_LARGE", `The saved query's result has more chunks than this source reads, and it will not deliver a partial result.`, "Change the query to return at most 100 rows in fewer chunks.")
    }
    let chunk: Awaited<ReturnType<Deps["databricks"]["getChunk"]>>
    try {
      chunk = await deps.databricks.getChunk(input.account, answer.statementId, next, call.signal)
    } catch (error) {
      throw sourceErrorOf(error)
    }
    push(chunk.rows)
    if (rows.length > MAX_ROWS) {
      throw sourceError("TOO_LARGE", `The saved query returns more than ${MAX_ROWS} rows, and this source reads at most ${MAX_ROWS}.`, "Change the query to return at most 100 rows.")
    }
    next = chunk.nextChunkIndex
  }
  // The registry's table keys are `[A-Za-z0-9_-]{1,40}`; a Databricks column name may hold anything, so the key is a
  // sanitised, unique form of the name and the label is the name itself.
  const keys: string[] = []
  const used = new Set<string>()
  for (const column of columns) {
    const base = column.name.replace(/[^A-Za-z0-9_-]/gu, "_").slice(0, 40) || "column"
    let key = base
    let n = 2
    while (used.has(key)) key = `${base.slice(0, 36)}_${n++}`
    used.add(key)
    keys.push(key)
  }
  const data: TableData = {
    columns: columns.map((column, index) => ({ key: keys[index]!, label: column.name.slice(0, 40) })),
    rows: rows.map((row) => Object.fromEntries(columns.map((column, index) => [keys[index]!, cell(typedCell(row[index] ?? null, column))]))),
  }
  const dbu = measured?.state === "measured" ? measured.measuredDbuHours : undefined
  const usd = measured?.state === "measured" ? measured.measuredUsdMicros : undefined
  const cost =
    dbu !== undefined || usd !== undefined
      ? {
          ...(dbu !== undefined && Number.isSafeInteger(dbu) ? { units: [{ per: "dbu", count: dbu }] } : {}),
          ...(usd !== undefined ? { usd_micros: usd } : {}),
        }
      : undefined
  return { data, asOf: new Date(deps.clock.now()).toISOString(), ...(cost === undefined ? {} : { cost }), trust: "untrusted" }
}

export interface SavedOption {
  /** `queryId#sha256`: the id a consumer confirms, with the exact SQL it was chosen as. */
  readonly id: string
  readonly label: string
}

/** `saved_list` (the snapshot's `scope.suggest`): the account's saved queries as `id#sha256` options. */
export async function savedList(deps: Deps, input: { readonly account?: string; readonly source?: string }, call: Call): Promise<{ options: SavedOption[] }> {
  const account = sourceAccountOf(deps.options.accounts, input.account, deps.auth)
  try {
    deps.auth.account(account)
  } catch {
    throw sourceError("ACCOUNT_MISMATCH", `This plugin is not signed in to "${account}".`, "Pass an account this plugin has, or sign in with /connect.")
  }
  const options: SavedOption[] = []
  let pageToken: string | undefined
  let guard = 0
  do {
    let page: Awaited<ReturnType<Deps["databricks"]["listQueries"]>>
    try {
      page = await deps.databricks.listQueries(account, { ...(pageToken === undefined ? {} : { pageToken }) }, call.signal)
    } catch (error) {
      throw sourceErrorOf(error)
    }
    for (const query of page.items) {
      options.push({ id: `${query.id}#${sha256(query.queryText)}`, label: query.name.slice(0, 200) })
      if (options.length >= 64) break
    }
    pageToken = page.nextPageToken
    guard += 1
  } while (pageToken !== undefined && options.length < 64 && guard < 4)
  return { options }
}
