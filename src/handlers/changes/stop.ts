/**
 * `databricks_stop` (design §4, §7, §6.2): commit a `plan_stop`, stopping a SQL warehouse. Free, and it lowers cost: an
 * idle warehouse "continue[s] to accumulate DBU … charges until [it is] stopped" [16].
 *
 * **It refuses rather than ends someone else's work.** Before stopping, it reads Query History for the warehouse
 * (`/api/2.0/sql/history/queries` with `filter_by.warehouse_ids`, scope `query-history`, [24]) and refuses
 * `STOP_NOT_PERMITTED` when a statement that is `RUNNING` or `QUEUED` belongs to another user, or belongs to nobody
 * this call can name, which is the fail-closed reading of a record whose owner it cannot see. There is **no `force`**:
 * ending other people's queries is not this tool's: the warehouse owner or a person with Can manage must do it.
 *
 * **What it cannot prove.** Databricks shows other users' statements only to an identity with Can monitor or above [16],
 * and neither Query History nor the warehouse object says which the identity holds, so a person who sees only their own
 * statements looks exactly like a warehouse nobody is using. Stopping needs Can manage [16] regardless: without it
 * Databricks refuses the stop, and that refusal is `STOP_NOT_PERMITTED` here. A page of history with a
 * `next_page_token` is refused too: this call cannot claim it saw every running statement.
 *
 * The check runs twice: once in `plan_stop`, so the preview names the warehouse's state and the statements on it, and
 * again at the commit, so a warehouse that was resized or restarted since the preview answers `PLAN_CHANGED`.
 */
import { DatabricksError } from "../../domain/errors.js"
import type { Deps } from "../deps.js"
import type { Warehouse } from "../../ports.js"
import type { Handler } from "../types.js"
import { storedControl, unchanged, withOutcome } from "./control.js"
import { accountOf } from "./context.js"

/** The window Query History is read over: a statement that started longer ago is still on one page of the newest ones. */
export const STOP_HISTORY_LOOKBACK_MS = 60 * 60 * 1000

const stopNotPermitted = (detail: string, next: string): DatabricksError => new DatabricksError("STOP_NOT_PERMITTED", detail, next)

/** What a stop plan found: the warehouse, and whether it is stopped and whose statements run on it. */
export interface StopCheck {
  readonly warehouse: Warehouse
  /** It is already stopped, so committing sends nothing. */
  readonly alreadyStopped: boolean
  /** How many statements from other identities are running on it. */
  readonly foreign: number
}

/**
 * The warehouse's state and the statements running on it. Reads the warehouse (free) and Query History; sends nothing
 * that changes anything. A plan and its commit both call it, and it refuses what it cannot prove.
 */
export async function checkStop(deps: Deps, account: string, warehouseId: string, signal: AbortSignal): Promise<StopCheck> {
  const warehouse = await deps.databricks.getWarehouse(account, warehouseId, signal)
  if (warehouse.state === "STOPPED") return { warehouse, alreadyStopped: true, foreign: 0 }
  const epoch = deps.auth.identityEpoch?.(account)
  const me = await deps.databricks.me(account, signal)
  await deps.auth.recordIdentity?.(account, { host: deps.auth.account(account).host, userId: me.id, userName: me.userName }, epoch)
  const mine = Number(me.id)
  let page: Awaited<ReturnType<Deps["databricks"]["history"]>>
  try {
    page = await deps.databricks.history(account, { warehouseIds: [warehouseId], startMs: deps.clock.now() - STOP_HISTORY_LOOKBACK_MS, maxResults: 1000 }, signal)
  } catch (error) {
    const code = error instanceof DatabricksError ? error.code : undefined
    if (code === "PERMISSION_DENIED" || code === "AUTH_SCOPE_MISSING" || code === "UNAVAILABLE" || code === "RATE_LIMITED") {
      throw stopNotPermitted("This call could not read Query History for the warehouse, so it cannot tell whose statements are running on it.", "Ask someone with Can monitor on the warehouse to stop it, or ask the warehouse's owner.")
    }
    throw error
  }
  if (page.nextPageToken) {
    throw stopNotPermitted("The warehouse has more statements this call could read, so it cannot tell whether another user's statement is running.", "Try again when it is quieter, or stop it in Databricks.")
  }
  const foreign = page.items.filter((query) => {
    if (query.status !== "RUNNING" && query.status !== "QUEUED") return false
    const owner = query.executedAsUserId ?? query.userId
    return !Number.isSafeInteger(mine) || owner === undefined || owner !== mine
  })
  if (foreign.length > 0) {
    throw stopNotPermitted(
      `${foreign.length} statement${foreign.length === 1 ? "" : "s"} on the warehouse ${foreign.length === 1 ? "is" : "are"} still running, and ${foreign.length === 1 ? "it is" : "they are"} not this identity's.`,
      "This tool never ends other people's queries; ask them to stop, or ask the warehouse's owner.",
    )
  }
  return { warehouse, alreadyStopped: false, foreign: 0 }
}

/** `databricks_stop`: commit a `plan_stop`; the register has checked the plan and its single use. */
const stop: Handler<"stop"> = async (_input, call, deps) => {
  const plan = storedControl<{ readonly warehouse: string }>(call, "stop")
  const account = accountOf({ account: plan.account }, deps)
  const check = await checkStop(deps, account, plan.payload.warehouse, call.signal)
  // Every field the preview showed is re-checked, so a warehouse that was resized, restarted, stopped or had a cluster
  // bound changed since the preview answers PLAN_CHANGED instead of acting on a plan made for something else.
  unchanged(plan, "id", check.warehouse.id)
  unchanged(plan, "state", check.warehouse.state)
  unchanged(plan, "size", check.warehouse.clusterSize)
  unchanged(plan, "autoStopMinutes", check.warehouse.autoStopMins ?? null)
  unchanged(plan, "minClusters", check.warehouse.minNumClusters ?? null)
  unchanged(plan, "maxClusters", check.warehouse.maxNumClusters ?? null)
  if (check.alreadyStopped) {
    return withOutcome({ state: "ok" as const, trust: "untrusted" as const, warehouse: check.warehouse.id, stopped: false, next: "It is already stopped: nothing was sent. An idle warehouse that is STOPPED bills nothing." })
  }
  try {
    await deps.databricks.stopWarehouse(account, check.warehouse.id, call.signal)
  } catch (error) {
    if (error instanceof DatabricksError && error.code === "PERMISSION_DENIED") {
      throw stopNotPermitted("Stopping a warehouse needs Can manage on it, and this identity does not have it.", "Ask the warehouse's owner to stop it; stopping ends its billing until something starts it again.")
    }
    throw error
  }
  return withOutcome({
    state: "ok" as const,
    trust: "untrusted" as const,
    warehouse: check.warehouse.id,
    stopped: true,
    next: "A later query on it starts it again automatically, so stopping it only ends the idle billing for now.",
  })
}

export default stop
