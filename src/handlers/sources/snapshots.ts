/**
 * The free snapshot sources: `databricks.warehouses`, `databricks.jobs` and `databricks.catalogs`.
 *
 * Each one is a pull-only table snapshot built from an existing free control-plane read: SQL warehouses, jobs with
 * their latest run state, and Unity Catalog catalogs. None sends a statement, starts a warehouse or needs a metered
 * call. Names, comments, owners and run states are provider text and stay marked `trust: "untrusted"`.
 *
 * The table stays inside the registry's bounds: at most 8 columns, 100 rows and 200 characters a cell, with any
 * provider truncation or row cap reported as `truncated: true` rather than silently dropped.
 */
import { requireFeature } from "../changes/context.js"
import type { Deps } from "../deps.js"
import type { Call } from "../types.js"
import { startVerdict, usdPerHour } from "../../provider/guards/warehouse.js"
import { sourceAccountOf, sourceErrorOf } from "./errors.js"
import type { SnapshotAnswer, TableData } from "./saved.js"

const MAX_COLUMNS = 8
const MAX_ROWS = 100
const CELL = 200

/** One table cell: primitive values stay typed, strings are cut at 200 characters and nested values become JSON text. */
function cell(value: unknown): string | number | boolean | null {
  if (value === null || value === undefined) return null
  if (typeof value === "boolean" || typeof value === "number") return value
  if (typeof value === "string") return value.length > CELL ? `${value.slice(0, CELL - 1)}…` : value
  const text = JSON.stringify(value)
  return text.length > CELL ? `${text.slice(0, CELL - 1)}…` : text
}

/** Build a bounded table snapshot from named columns and raw rows. */
function tableSnapshot(
  deps: Deps,
  columns: readonly (readonly [key: string, label: string])[],
  rows: readonly Record<string, unknown>[],
  truncated: boolean,
): SnapshotAnswer {
  const kept = columns.slice(0, MAX_COLUMNS).map(([key, label]) => ({ key, label }))
  const limited = rows.slice(0, MAX_ROWS)
  const data: TableData = {
    columns: kept,
    rows: limited.map((row) => Object.fromEntries(kept.map(({ key }) => [key, cell(row[key])]))),
    ...(truncated || rows.length > MAX_ROWS ? { truncated: true } : {}),
  }
  return { data, asOf: new Date(deps.clock.now()).toISOString(), trust: "untrusted" }
}

/** `databricks.warehouses`: every SQL warehouse this identity can see, with its state, size and estimated hourly rate. */
export async function warehousesSnapshot(deps: Deps, input: { readonly account?: string }, call: Call): Promise<SnapshotAnswer> {
  const account = sourceAccountOf(deps.options.accounts, input.account, deps.auth)
  try {
    const warehouses = await deps.databricks.listWarehouses(account, call.signal)
    const rows = warehouses.map((warehouse) => {
      const verdict = startVerdict(warehouse, deps.options)
      return {
        id: warehouse.id,
        name: warehouse.name,
        state: warehouse.state,
        size: warehouse.clusterSize,
        type: warehouse.serverless ? "serverless" : warehouse.warehouseType === "PRO" ? "pro" : "classic",
        autoStopMinutes: warehouse.autoStopMins,
        usdPerHour: usdPerHour(warehouse, deps.options),
        mayStart: verdict.allowed,
      }
    })
    return tableSnapshot(
      deps,
      [
        ["id", "id"],
        ["name", "name"],
        ["state", "state"],
        ["size", "size"],
        ["type", "type"],
        ["autoStopMinutes", "autoStopMinutes"],
        ["usdPerHour", "usdPerHour"],
        ["mayStart", "mayStart"],
      ],
      rows,
      false,
    )
  } catch (error) {
    throw sourceErrorOf(error)
  }
}

/** `databricks.jobs`: jobs this identity can see, with their creator and the state of the most recent visible run. */
export async function jobsSnapshot(deps: Deps, input: { readonly account?: string }, call: Call): Promise<SnapshotAnswer> {
  const account = sourceAccountOf(deps.options.accounts, input.account, deps.auth)
  try {
    requireFeature(deps, account, "jobs", "The databricks.jobs snapshot")
    const page = await deps.databricks.listJobs(account, { limit: 100 }, call.signal)
    const latest = await deps.databricks.listRuns(account, { limit: 25 }, call.signal)
    const lastState = new Map<number, string>()
    for (const run of latest.items) {
      if (run.jobId !== undefined && !lastState.has(run.jobId)) {
        lastState.set(run.jobId, run.state.resultState ?? run.state.lifeCycleState)
      }
    }
    const rows = page.items.map((job) => ({
      id: job.jobId,
      name: job.name,
      creator: job.creatorUserName,
      lastRunState: lastState.get(job.jobId),
    }))
    return tableSnapshot(
      deps,
      [
        ["id", "id"],
        ["name", "name"],
        ["creator", "creator"],
        ["lastRunState", "lastRunState"],
      ],
      rows,
      page.nextPageToken !== undefined,
    )
  } catch (error) {
    throw sourceErrorOf(error)
  }
}

/** `databricks.catalogs`: the Unity Catalog catalogs this identity can see, with comment and owner. */
export async function catalogsSnapshot(deps: Deps, input: { readonly account?: string }, call: Call): Promise<SnapshotAnswer> {
  const account = sourceAccountOf(deps.options.accounts, input.account, deps.auth)
  try {
    const page = await deps.databricks.listCatalogs(account, { maxResults: MAX_ROWS }, call.signal)
    const rows = page.items.map((catalog) => ({
      name: catalog.name,
      comment: catalog.comment,
      owner: catalog.owner,
    }))
    return tableSnapshot(
      deps,
      [
        ["name", "name"],
        ["comment", "comment"],
        ["owner", "owner"],
      ],
      rows,
      page.nextPageToken !== undefined,
    )
  } catch (error) {
    throw sourceErrorOf(error)
  }
}
