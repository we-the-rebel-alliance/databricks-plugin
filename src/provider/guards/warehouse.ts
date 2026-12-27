/**
 * The warehouse policy (design §6.2, D4): no call silently starts a stopped warehouse.
 *
 * - Every statement checks the warehouse first (`warehouses.get`, free): a `RUNNING` one is used as it is; a `STARTING`
 *   one is waited for, within the call's wait; anything else is `WAREHOUSE_STOPPED` until the call passes `start: true`.
 * - A start needs **all** of: `start: true`, a serverless warehouse, a size at most `maxStartSize` (default `Small`),
 *   and a finite auto-stop of 1 to `maxStartAutoStopMinutes` minutes (default 15). Auto-stop 0 means unbounded and
 *   never a zero price. Otherwise `START_REFUSED`, with the warehouse's estimated $/hour and what starting it would
 *   cost at least.
 * - A start is its own action (`databricks.start`, design §10.2) and asks fresh on stock OpenCode with an unknown-price
 *   cost in vendor units before starting a stopped warehouse.
 * - `maxRunSize` (off by default) refuses a warehouse above it for an agent's statements even while it runs.
 * - A source read (`runningOnly`, design §11.3) never starts one: it answers `UNAVAILABLE` when the warehouse is not
 *   already `RUNNING`.
 *
 * **TOCTOU** (design §6.2): a warehouse that stops between this check and the submit is restarted by Databricks, which
 * documents that "running a query against a stopped warehouse starts it automatically" [18]. The window is one round
 * trip, and status counts such a start as ours. The check cannot close it.
 *
 * Cost facts: DBU per hour by size and the configured estimate rates are `src/provider/cost.ts` (design §6.1) [21]; the
 * warehouse object's `warehouse_type`, `enable_serverless_compute`, `cluster_size`, `auto_stop_mins` and
 * `num_clusters` are the Warehouses API's [15]. Every figure here is an estimate with no verified source or date, and
 * the result says so (`ESTIMATE_ONLY`).
 */
import { DBU_PER_HOUR, PRICE_GAP, dbuCostMicros, microsTimes, positiveUsdMicrosOf, sizeRank, usdOfMicros, type Size } from "../cost.js"
import type { Options } from "../../options.js"
import type { Warehouse, WarehouseState } from "../../ports.js"
import { quoted, safeText } from "./pattern.js"
import type { Refusal } from "./refusal.js"

export type WarehouseKind = "serverless" | "pro" | "classic"

/** The warehouse types the cost table names (design §6.1): serverless, pro and classic. */
export function kindOf(warehouse: Warehouse): WarehouseKind {
  if (warehouse.serverless) return "serverless"
  return warehouse.warehouseType === "PRO" ? "pro" : "classic"
}

/** The size, when it is one the DBU table knows. An unknown size makes a warehouse unstartable and unpriced. */
export function sizeOf(warehouse: Warehouse): Size | undefined {
  return Object.hasOwn(DBU_PER_HOUR, warehouse.clusterSize) ? (warehouse.clusterSize as Size) : undefined
}

/** DBU per hour while it runs; undefined when the size is not one the table knows. */
export function dbuPerHour(warehouse: Warehouse): number | undefined {
  const size = sizeOf(warehouse)
  return size ? DBU_PER_HOUR[size] : undefined
}

/** Whole USD microdollars per DBU for this warehouse kind, or undefined when the configured rate is not exact and positive. */
export function usdPerDbuMicros(warehouse: Warehouse, options: Options): number | undefined {
  return positiveUsdMicrosOf(options.usdPerDbu[kindOf(warehouse)])
}

/** Whole USD microdollars per hour while it runs, or undefined when size or rate is unknown. */
export function usdPerHourMicros(warehouse: Warehouse, options: Options): number | undefined {
  const dbu = dbuPerHour(warehouse)
  const rate = usdPerDbuMicros(warehouse, options)
  if (dbu === undefined || rate === undefined) return undefined
  return microsTimes(rate, dbu)
}

/** The estimated per-hour price as a decimal, for display only. */
export function usdPerHour(warehouse: Warehouse, options: Options): number | undefined {
  const micros = usdPerHourMicros(warehouse, options)
  return micros === undefined ? undefined : usdOfMicros(micros)
}

/** What starting it costs at least: it runs until its auto-stop, at its minimum cluster bound. */
export function minStartDbuHours(warehouse: Warehouse): number | undefined {
  const size = sizeOf(warehouse)
  if (!size) return undefined
  const clusters = warehouse.minNumClusters
  const autoStop = warehouse.autoStopMins
  if (clusters === undefined || !Number.isFinite(clusters) || clusters < 1) return undefined
  if (autoStop === undefined || !Number.isFinite(autoStop) || autoStop < 1) return undefined
  return (DBU_PER_HOUR[size] * clusters * autoStop) / 60
}

/** What starting it costs at most before inactivity extends it: its hard maximum cluster bound and auto-stop. */
export function maxStartDbuHours(warehouse: Warehouse): number | undefined {
  const size = sizeOf(warehouse)
  if (!size) return undefined
  const clusters = warehouse.maxNumClusters
  const autoStop = warehouse.autoStopMins
  if (clusters === undefined || !Number.isFinite(clusters) || clusters < 1) return undefined
  if (autoStop === undefined || !Number.isFinite(autoStop) || autoStop < 1) return undefined
  return (DBU_PER_HOUR[size] * clusters * autoStop) / 60
}

/** The least estimated start cost in whole USD microdollars, or undefined when inputs are unbounded or unknown. */
export function minStartUsdMicros(warehouse: Warehouse, options: Options): number | undefined {
  const dbu = dbuPerHour(warehouse)
  const rate = usdPerDbuMicros(warehouse, options)
  const clusters = warehouse.minNumClusters
  const autoStop = warehouse.autoStopMins
  if (dbu === undefined || rate === undefined || clusters === undefined) return undefined
  if (!Number.isFinite(clusters) || clusters < 1) return undefined
  if (autoStop === undefined || !Number.isFinite(autoStop) || autoStop < 1) return undefined
  const billedMs = autoStop * 60_000
  if (!Number.isSafeInteger(billedMs)) return undefined
  return dbuCostMicros({ rateMicros: rate, dbuPerHour: dbu, clusters, billedMs, round: "floor" })
}

/** The conditional upper bound on a start in whole USD microdollars, or undefined when inputs are unbounded or unknown. */
export function maxStartUsdMicros(warehouse: Warehouse, options: Options): number | undefined {
  const dbu = dbuPerHour(warehouse)
  const rate = usdPerDbuMicros(warehouse, options)
  const clusters = warehouse.maxNumClusters
  const autoStop = warehouse.autoStopMins
  if (dbu === undefined || rate === undefined || clusters === undefined) return undefined
  if (!Number.isFinite(clusters) || clusters < 1) return undefined
  if (autoStop === undefined || !Number.isFinite(autoStop) || autoStop < 1) return undefined
  const billedMs = autoStop * 60_000
  if (!Number.isSafeInteger(billedMs)) return undefined
  return dbuCostMicros({ rateMicros: rate, dbuPerHour: dbu, clusters, billedMs, round: "ceil" })
}

/** A one-line description for the plugin's own words: `a Small serverless warehouse "bi" at ~$8.40/hour`. */
export function describe(warehouse: Warehouse, options: Options): string {
  const price = usdPerHour(warehouse, options)
  return `a ${safeText(warehouse.clusterSize, 24)} ${kindOf(warehouse)} warehouse ${quoted(warehouse.name)}${price === undefined ? " at an unknown price" : ` at about $${price.toFixed(2)}/hour (estimated; ${PRICE_GAP})`}`
}

export interface StartVerdict {
  readonly allowed: boolean
  /** Why not, in the plugin's words, one per failed condition. */
  readonly reasons: readonly string[]
}

/** The start policy, for `databricks_warehouses` and for the refusal. No call, no side effect. */
export function startVerdict(warehouse: Warehouse, options: Options): StartVerdict {
  const reasons: string[] = []
  if (!warehouse.serverless) reasons.push("only a serverless warehouse may be started")
  const size = sizeOf(warehouse)
  if (!size) reasons.push("its size is not one this version's DBU table knows")
  else if (sizeRank(size) > sizeRank(options.maxStartSize)) reasons.push(`it is ${warehouse.clusterSize}, above maxStartSize ${options.maxStartSize}`)
  const autoStop = warehouse.autoStopMins
  if (autoStop === undefined) reasons.push("its auto-stop is unknown")
  else if (!Number.isFinite(autoStop) || autoStop < 1) reasons.push("it never auto-stops")
  else if (autoStop > options.maxStartAutoStopMinutes) reasons.push(`its auto-stop is ${autoStop} minutes, above maxStartAutoStopMinutes ${options.maxStartAutoStopMinutes}`)
  const maxClusters = warehouse.maxNumClusters
  const minClusters = warehouse.minNumClusters
  if (maxClusters === undefined || !Number.isFinite(maxClusters) || maxClusters < 1) reasons.push("its maximum cluster bound is unknown")
  else if (minClusters === undefined || !Number.isFinite(minClusters) || minClusters < 1) reasons.push("its minimum cluster bound is unknown")
  else if (minClusters > maxClusters) reasons.push("its minimum cluster bound is above its maximum")
  if (usdPerDbuMicros(warehouse, options) === undefined) reasons.push("its configured per-DBU rate is not a positive exact USD microdollar rate")
  return { allowed: reasons.length === 0, reasons }
}

/** The `START_REFUSED` refusal, naming every failed condition and what a start would cost. */
export function startRefusal(warehouse: Warehouse, options: Options, verdict: StartVerdict): Refusal {
  const least = minStartUsdMicros(warehouse, options)
  return {
    code: "START_REFUSED",
    detail: `The start policy refuses ${describe(warehouse, options)}: ${verdict.reasons.join("; ")}.${least === undefined ? "" : ` Starting it would cost at least an estimated $${usdOfMicros(least).toFixed(2)} before inactivity extends it.`}`,
    next: "Use a running warehouse, or one the policy allows; maxStartSize and maxStartAutoStopMinutes are the options that widen it.",
  }
}

/** The `WAREHOUSE_STOPPED` refusal, with the price per hour and the least a start would cost (design §6.2, §6.3). */
export function stoppedRefusal(warehouse: Warehouse, options: Options, state: WarehouseState): Refusal {
  const least = minStartUsdMicros(warehouse, options)
  const stopped = state === "STOPPED" ? "is stopped" : `is ${state.toLowerCase()}`
  return {
    code: "WAREHOUSE_STOPPED",
    detail: `${describe(warehouse, options)} ${stopped}, and this call does not start one.${least === undefined ? "" : ` Starting it would cost at least an estimated $${usdOfMicros(least).toFixed(2)} before inactivity extends it.`}`,
    next: "Use a warehouse that is already running (databricks_warehouses lists them), or plan a start with databricks_plan_start and commit it with databricks_start.",
  }
}

/** Whether a state may be used for a statement as it is, waited for, or started. */
export function stateClass(state: WarehouseState): "ready" | "starting" | "startable" | "hopeless" {
  if (state === "RUNNING") return "ready"
  if (state === "STARTING") return "starting"
  if (state === "STOPPED") return "startable"
  return "hopeless"
}
