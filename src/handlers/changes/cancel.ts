/**
 * `databricks_cancel` (design §4, §9): commit a `plan_cancel`, cancelling a statement or a job run **that this identity
 * started**. Free control-plane calls: `POST /api/2.0/sql/statements/{id}/cancel` (scope `sql`, [6]) and
 * `POST /api/2.2/jobs/runs/cancel` with `{ run_id }` (scope `jobs`, [29],
 * https://docs.databricks.com/api/jobs/v2/cancel-run.md).
 *
 * **Whose statement it is decides it.** The design gives this tool one object: "a statement or job run that this account
 * started", and this tool never ends another identity's work. Databricks would allow a manager to cancel a colleague's
 * statement with Can manage, so the check cannot be left to the server: a statement is cancelled only when Query
 * History's record for it names this identity (`executed_as_user_id ?? user_id`, one call with
 * `filter_by.statement_ids`, [24]), and a run only when `runs/get` names this identity as its creator. A record that
 * names someone else, or nobody this call can name, is refused `STOP_NOT_PERMITTED`, the same code `stop` uses for
 * "never end other people's work".
 *
 * The check runs twice: once in `plan_cancel`, so the preview shows whose work it is and whether it is still running,
 * and again at the commit, so an object that finished or changed hands since the preview answers `PLAN_CHANGED`.
 */
import { DatabricksError } from "../../domain/errors.js"
import type { Deps } from "../deps.js"
import type { Handler } from "../types.js"
import { planChanged, storedControl, unchanged, withOutcome } from "./control.js"
import { accountOf, requireFeature } from "./context.js"

/** The refusal for an object this identity did not start (or cannot be shown to have started). */
const notYours = (what: string): DatabricksError =>
  new DatabricksError("STOP_NOT_PERMITTED", `${what} is not this identity's, or its owner cannot be named from what Databricks returned.`, "Only a statement or run this identity started can be cancelled here; ask the warehouse owner or the run's owner to stop it.")

/** One object a cancel plan acts on, after the ownership and state checks. */
export interface CancelTarget {
  readonly kind: "statement" | "run"
  readonly id: string
  /** The state Databricks reports now: a statement's history status, or a run's lifecycle state. */
  readonly state: string
  /** Whether the object has already finished, so there is nothing to cancel. */
  readonly terminal: boolean
  /** The identity that started it, as a number for a statement and a name for a run. */
  readonly owner: number | string
}

/** A statement status, and whether it has already finished. */
const statementTerminal = (status: string): boolean => status === "FINISHED" || status === "FAILED" || status === "CANCELED"

/** A run's lifecycle state, and whether it has already finished. */
const runTerminal = (state: string): boolean => state === "TERMINATED" || state === "SKIPPED" || state === "INTERNAL_ERROR"

/**
 * Who owns the named statement or run, and whether it is still running. Sends nothing that changes anything: one Query
 * History read for a statement, one `runs/get` for a run. A plan and its commit both call it.
 */
export async function checkCancel(deps: Deps, account: string, input: { readonly statementId?: string; readonly runId?: number }, signal: AbortSignal): Promise<CancelTarget> {
  if ((input.statementId === undefined) === (input.runId === undefined)) {
    throw new DatabricksError("INPUT_INVALID", "A cancel plan takes exactly one of statementId and runId.", "Pass the statementId of a statement, or the runId of a job run.")
  }
  const epoch = deps.auth.identityEpoch?.(account)
  const me = await deps.databricks.me(account, signal)
  await deps.auth.recordIdentity?.(account, { host: deps.auth.account(account).host, userId: me.id, userName: me.userName }, epoch)
  const mine = Number(me.id)
  if (input.statementId !== undefined) {
    const statementId = input.statementId
    let owner: number | undefined
    let status = "UNKNOWN"
    try {
      const page = await deps.databricks.history(account, { statementIds: [statementId], maxResults: 1 }, signal)
      const record = page.items.find((item) => item.queryId === statementId) ?? page.items[0]
      owner = record?.executedAsUserId ?? record?.userId
      status = record?.status ?? "UNKNOWN"
    } catch (error) {
      if (error instanceof DatabricksError && (error.code === "PERMISSION_DENIED" || error.code === "AUTH_SCOPE_MISSING" || error.code === "UNAVAILABLE" || error.code === "RATE_LIMITED")) throw notYours(`The statement ${statementId.slice(0, 120)}`)
      throw error
    }
    if (!Number.isSafeInteger(mine) || owner === undefined || owner !== mine) throw notYours(`The statement ${statementId.slice(0, 120)}`)
    return { kind: "statement", id: statementId, state: status, terminal: statementTerminal(status), owner: mine }
  }
  requireFeature(deps, account, "jobs", "Cancelling a job run")
  const runId = input.runId!
  const run = await deps.databricks.getRun(account, runId, signal)
  if (run.creatorUserName === undefined || run.creatorUserName !== me.userName) throw notYours(`The run ${runId}`)
  const state = run.state.lifeCycleState.toUpperCase()
  return { kind: "run", id: String(runId), state, terminal: runTerminal(state), owner: run.creatorUserName }
}

/** `databricks_cancel`: commit a `plan_cancel`; the register has checked the plan and its single use. */
const cancel: Handler<"cancel"> = async (_input, call, deps) => {
  const plan = storedControl<{ readonly kind: "statement" | "run"; readonly id: string }>(call, "cancel")
  const account = accountOf({ account: plan.account }, deps)
  const target = await checkCancel(
    deps,
    account,
    plan.payload.kind === "statement" ? { statementId: plan.payload.id } : { runId: Number(plan.payload.id) },
    call.signal,
  )
  unchanged(plan, "kind", target.kind)
  unchanged(plan, "id", target.id)
  unchanged(plan, "owner", String(target.owner))
  if (target.terminal) throw planChanged(`The ${target.kind} ${target.id.slice(0, 120)} is ${target.state.toLowerCase()} now, so there is nothing to cancel.`, "Plan the cancel again; a finished statement or run is not cancelled.")

  if (target.kind === "statement") {
    await deps.databricks.cancelStatement(account, target.id, call.signal)
    return withOutcome({ state: "ok" as const, trust: "untrusted" as const, cancelled: `statement ${target.id.slice(0, 120)}`, next: "Check it with databricks_statement; a cancelled statement's results may still be readable." })
  }
  await deps.databricks.cancelRun(account, Number(target.id), call.signal)
  // Databricks documents that the run "is canceled asynchronously, so it may still be running when this request
  // completes" (https://docs.databricks.com/api/jobs/v2/cancel-run.md), so the answer says so rather than claiming it.
  return withOutcome({ state: "ok" as const, trust: "untrusted" as const, cancelled: `run ${target.id}`, next: `Databricks cancels a run asynchronously: databricks_jobs({ runId: ${target.id} }) shows when it stops.` })
}

export default cancel
