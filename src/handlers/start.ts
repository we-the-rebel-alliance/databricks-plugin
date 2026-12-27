/**
 * `databricks_start`: commit a `plan_start`, which is the one place a start's billing permission is asked. The register
 * asks `databricks.start` on the declared operations before this runs, so the ask is not hidden inside a read or a
 * change.
 *
 * The commit re-reads the warehouse first: one that was resized or restarted since the preview answers `PLAN_CHANGED`.
 * A start happens only when the policy still allows it, and it is charged to the spend ledger before Databricks is
 * asked, so a `refuse` budget stops it here.
 */
import { summaryUserId } from "../auth/host.js"
import { startBoundDbuHours } from "../provider/cost.js"
import { DatabricksError } from "../domain/errors.js"
import { chargeStart } from "../provider/guards/budget.js"
import { describe, dbuPerHour, kindOf, sizeOf, startRefusal, startVerdict, stateClass, usdPerHourMicros } from "../provider/guards/warehouse.js"
import { usdOfMicros } from "../provider/cost.js"
import type { Deps } from "./deps.js"
import type { Handler } from "./types.js"
import { planChanged, storedControl, unchanged, withOutcome } from "./changes/control.js"
import { waitWithinLimit } from "./reads/context.js"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitForRunning(deps: Deps, account: string, warehouseId: string, seconds: number, signal: AbortSignal) {
  const until = deps.clock.now() + Math.max(0, seconds) * 1000
  let current = await deps.databricks.getWarehouse(account, warehouseId, signal)
  while (current.state !== "RUNNING" && deps.clock.now() < until) {
    if (signal.aborted) throw new DatabricksError("CANCELLED")
    await sleep(1000)
    current = await deps.databricks.getWarehouse(account, warehouseId, signal)
    if (current.state !== "STARTING" && current.state !== "RUNNING") return current
  }
  return current
}

const start: Handler<"start"> = async (_input, call, deps) => {
  const plan = storedControl<{ readonly warehouse: string; readonly wait: number }>(call, "start")
  const account = plan.account
  const wait = waitWithinLimit(deps, plan.payload.wait)
  const warehouse = await deps.databricks.getWarehouse(account, plan.payload.warehouse, call.signal)
  // Every field the preview showed is re-checked, so a warehouse that was resized, stopped, restarted or had a cluster
  // bound changed since the preview answers PLAN_CHANGED instead of acting on a plan made for something else.
  unchanged(plan, "id", warehouse.id)
  unchanged(plan, "state", warehouse.state)
  unchanged(plan, "size", warehouse.clusterSize)
  unchanged(plan, "autoStopMinutes", warehouse.autoStopMins ?? null)
  unchanged(plan, "minClusters", warehouse.minNumClusters ?? null)
  unchanged(plan, "maxClusters", warehouse.maxNumClusters ?? null)
  const state = stateClass(warehouse.state)
  if (state === "ready") return withOutcome(startOutcome(warehouse, deps.options, warehouse.state, wait))
  if (state === "starting") {
    const running = await waitForRunning(deps, account, warehouse.id, wait, call.signal)
    if (running.state !== "RUNNING") throw new DatabricksError("UNAVAILABLE", `The warehouse is starting and did not reach RUNNING within ${wait} seconds.`, "Check it with databricks_warehouses; the start, if any, already bills until it auto-stops and no automatic retry is made.")
    return withOutcome(startOutcome(running, deps.options, running.state, wait))
  }
  if (state === "hopeless") {
    const refusal = startRefusal(warehouse, deps.options, { allowed: false, reasons: [`it is ${warehouse.state.toLowerCase()}`] })
    throw new DatabricksError(refusal.code, refusal.detail, refusal.next)
  }
  const verdict = startVerdict(warehouse, deps.options)
  if (!verdict.allowed) {
    const refusal = startRefusal(warehouse, deps.options, verdict)
    throw planChanged(refusal.detail, `Plan the start again; ${refusal.next}`)
  }
  const size = sizeOf(warehouse)
  if (!size) throw new DatabricksError("START_REFUSED", `${describe(warehouse, deps.options)} has a size this version's DBU table does not know.`, "Use another warehouse.")
  const maxClusters = warehouse.maxNumClusters
  const minClusters = warehouse.minNumClusters
  const autoStop = warehouse.autoStopMins
  // A stopped warehouse reports num_clusters = 0: the current snapshot is not a bound. Reserve from the hard maximum.
  if (
    maxClusters === undefined ||
    !Number.isFinite(maxClusters) ||
    maxClusters < 1 ||
    minClusters === undefined ||
    !Number.isFinite(minClusters) ||
    minClusters < 1 ||
    minClusters > maxClusters ||
    autoStop === undefined ||
    !Number.isFinite(autoStop) ||
    autoStop < 1
  ) {
    throw new DatabricksError(
      "START_REFUSED",
      `${describe(warehouse, deps.options)} has a cluster or auto-stop bound this version cannot price, so its cost cannot be bounded.`,
      "Set finite cluster bounds and a finite auto-stop on the warehouse, or use another warehouse.",
    )
  }
  const accountMeta = deps.auth.account(account)
  const userId = summaryUserId(deps.auth, account, accountMeta.host, accountMeta.role?.groupId, accountMeta.mode)
  const charged = await chargeStart(deps.ledger, deps.options, {
    account,
    host: accountMeta.host,
    ...(userId !== undefined ? { userId } : {}),
    sessionId: call.sessionID,
    warehouseId: warehouse.id,
    // The upper bound uses the hard maximum cluster count the warehouse may scale to, never the active snapshot.
    dbuHours: startBoundDbuHours({ size, autoStopMinutes: autoStop, maxClusters }),
  })
  await deps.databricks.startWarehouse(account, warehouse.id, call.signal)
  const running = await waitForRunning(deps, account, warehouse.id, wait, call.signal)
  if (running.state !== "RUNNING") {
    throw new DatabricksError(
      "UNAVAILABLE",
      `${describe(warehouse, deps.options)} was started and did not reach RUNNING within ${wait} seconds, so its outcome and measured usage are uncertain.`,
      "Check it with databricks_warehouses; the start already bills until it auto-stops, its reservation is kept and no automatic retry is made. Reconcile system.billing.usage.",
    )
  }
  return withOutcome({ ...startOutcome(running, deps.options, running.state, wait), ...(charged.warning ? { warnings: [charged.warning] } : {}) })
}

function startOutcome(warehouse: Awaited<ReturnType<Deps["databricks"]["getWarehouse"]>>, options: Parameters<typeof usdPerHourMicros>[1], status: string, wait: number) {
  const dbu = dbuPerHour(warehouse)
  const hourly = usdPerHourMicros(warehouse, options)
  return {
    state: "ok" as const,
    trust: "untrusted" as const,
    warehouse: warehouse.id,
    status,
    wait,
    ...(dbu === undefined ? {} : { dbuPerHour: dbu }),
    ...(hourly === undefined ? {} : { usdPerHourMicros: hourly, usdPerHour: usdOfMicros(hourly) }),
    kind: kindOf(warehouse),
  }
}

export default start
