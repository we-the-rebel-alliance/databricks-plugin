/**
 * `databricks_start`: commit a `plan_start`, which is the one place a start's billing permission is asked. The register
 * asks `databricks.start` on the declared operations before this runs, so the ask is not hidden inside a read or a
 * change.
 *
 * The commit re-reads the warehouse first: one that was resized or restarted since the preview answers `PLAN_CHANGED`.
 * A start happens only when the policy still allows it, and it is charged to the spend ledger before Databricks is
 * asked, so a `refuse` budget stops it here.
 */
import { startDbuHours } from "../provider/cost.js"
import { DatabricksError } from "../domain/errors.js"
import { chargeStart } from "../provider/guards/budget.js"
import { describe, sizeOf, startRefusal, startVerdict, stateClass, usdPerHour } from "../provider/guards/warehouse.js"
import type { Deps } from "./deps.js"
import type { Handler } from "./types.js"
import { planChanged, storedControl, unchanged, withOutcome } from "./changes/control.js"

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
  const wait = plan.payload.wait
  const warehouse = await deps.databricks.getWarehouse(account, plan.payload.warehouse, call.signal)
  // Every field the preview showed is re-checked, so a warehouse that was resized, stopped, restarted or had a cluster
  // bound changed since the preview answers PLAN_CHANGED instead of acting on a plan made for something else.
  unchanged(plan, "id", warehouse.id)
  unchanged(plan, "state", warehouse.state)
  unchanged(plan, "size", warehouse.clusterSize)
  unchanged(plan, "autoStopMinutes", warehouse.autoStopMins)
  unchanged(plan, "minClusters", warehouse.minNumClusters)
  unchanged(plan, "maxClusters", warehouse.maxNumClusters)
  const state = stateClass(warehouse.state)
  if (state === "ready") return withOutcome({ state: "ok" as const, trust: "untrusted" as const, warehouse: warehouse.id, status: warehouse.state, usdPerHour: usdPerHour(warehouse, deps.options) })
  if (state === "starting") {
    const running = await waitForRunning(deps, account, warehouse.id, wait, call.signal)
    if (running.state !== "RUNNING") throw new DatabricksError("UNAVAILABLE", `The warehouse is starting and did not reach RUNNING within ${wait} seconds.`, "Try again in a few seconds.")
    return withOutcome({ state: "ok" as const, trust: "untrusted" as const, warehouse: running.id, status: running.state, usdPerHour: usdPerHour(running, deps.options) })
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
  const charged = await chargeStart(deps.ledger, deps.options, {
    account,
    sessionId: call.sessionID,
    warehouseId: warehouse.id,
    dbuHours: startDbuHours({ size, autoStopMinutes: warehouse.autoStopMins, clusters: Math.max(1, warehouse.numClusters ?? warehouse.minNumClusters ?? 1) }),
  })
  await deps.databricks.startWarehouse(account, warehouse.id, call.signal)
  const running = await waitForRunning(deps, account, warehouse.id, wait, call.signal)
  if (running.state !== "RUNNING") {
    throw new DatabricksError(
      "UNAVAILABLE",
      `${describe(warehouse, deps.options)} was started and did not reach RUNNING within ${wait} seconds.`,
      "Check it with databricks_warehouses; the start already bills until it auto-stops.",
    )
  }
  return withOutcome({ state: "ok" as const, trust: "untrusted" as const, warehouse: running.id, status: running.state, usdPerHour: usdPerHour(running, deps.options), ...(charged.warning ? { warnings: [charged.warning] } : {}) })
}

export default start
