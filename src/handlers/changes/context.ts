/**
 * What the change tools share (design §5.5, §6.2): the account and feature a call needs, the warehouse a plan previews
 * and a commit re-checks, and the one submit a committed statement makes.
 *
 * **Free previews send no statement.** A plan reads the warehouse, targets and dependency metadata with free GET calls
 * and never `EXPLAIN`s or probes anything. Paid dispatch runs after the contract's forced confirmation and keeps the
 * local reservation and measured-usage settlement; it is never reached from a preview.
 *
 * **The warehouse, as a plan promises.** A plan reads the warehouse once and previews what committing would do:
 *
 * - `RUNNING` (or `STARTING`): the preview names the running warehouse and the statement cost bound.
 * - `STOPPED` or any other state: `WAREHOUSE_STOPPED`; a start is its own planned action (`databricks.start`), so a
 *   change plan never hides a warehouse start.
 *
 * A commit re-reads the warehouse and compares its state, size, cluster bounds and auto-stop with the plan; a warehouse
 * that moved answers `PLAN_CHANGED`. No change commit starts a warehouse; a paid change reserves its local charge before
 * dispatch.
 */
import { summaryUserId } from "../../auth/host.js"
import { DatabricksError } from "../../domain/errors.js"
import { reserveStatement, settleStatement } from "../../provider/guards/budget.js"
import type { Warning } from "../../provider/guards/dependencies.js"
import { describe, dbuPerHour, kindOf, stateClass, usdPerHourMicros } from "../../provider/guards/warehouse.js"
import { usdOfMicros } from "../../provider/cost.js"
import type { StatementAnswer, StatementRequest, Warehouse } from "../../ports.js"
import type { Deps } from "../deps.js"
import type { Feature } from "../../methods.js"
import type { Call } from "../types.js"
import { queryTags, statementMaxDurationMs, statementRef, type ParamLike, typeOf, waitTimeoutOf } from "../reads/context.js"

export { accountOf, warehouseUse } from "../reads/context.js"

/** How long between two `warehouses.get` calls while a commit waits for a warehouse to start. */
export const START_POLL_MS = 1000

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * The API family a tool needs (design §3.3). With fine-grained scopes the sign-in carries exactly the families it asked
 * for, so a missing one is `AUTH_SCOPE_MISSING` **before** any call: the server would refuse it anyway, and the message
 * can name the option that fixes it.
 */
export function requireFeature(deps: Deps, account: string, feature: Feature, what: string): void {
  const identity = deps.auth.account(account)
  if (identity.features.includes(feature)) return
  throw new DatabricksError(
    "AUTH_SCOPE_MISSING",
    `${what} needs the ${feature} API family, and this account's sign-in does not carry it.`,
    `Add "${feature}" to accounts.${account}.features and sign in again, or ask the admin to allow the ${feature} scope on the app connection.`,
  )
}

/**
 * What a plan promised, kept in `Plan.fingerprint.policy` as JSON so the commit can compare it (design §5.5's "Commit
 * re-checks the warehouse policy and the targets", and the review of #7's LOW 4: a fingerprint that holds names only
 * misses a target that changed type, or a warehouse that was resized after the preview showed its price).
 */
export interface PlanPolicy {
  readonly kind: "sql" | "job" | "notebook" | "warehouse"
  /** The warehouse the plan previewed, with the shape the preview's price was based on. */
  readonly warehouse?: {
    readonly id: string
    readonly size: string
    readonly minClusters?: number
    readonly maxClusters?: number
    readonly autoStopMinutes?: number
  }
  /** Each target with its kind, type and CASCADE contents, so a retyped target or a changed drop set is a change. */
  readonly targets?: readonly { readonly name: string; readonly kind: string; readonly type?: string; readonly children?: readonly { readonly name: string; readonly kind: string }[] }[]
  /** A job plan's job and, once `getJob` lands, a hash of the settings the preview listed. */
  readonly job?: { readonly jobId: number; readonly settings?: string }
  /** A notebook plan's path. */
  readonly notebook?: { readonly path: string }
}

export const encodePolicy = (policy: PlanPolicy): string => JSON.stringify(policy)

/** A plan's policy, or undefined for a plan written before this field held JSON. */
export function decodePolicy(text: string | undefined): PlanPolicy | undefined {
  if (!text) return undefined
  try {
    const parsed = JSON.parse(text) as PlanPolicy
    return typeof parsed === "object" && parsed !== null && typeof parsed.kind === "string" ? parsed : undefined
  } catch {
    return undefined
  }
}

export interface PlannedWarehouse {
  readonly warehouse: Warehouse
  readonly warnings: readonly Warning[]
}

/**
 * The plan's read of the warehouse (design §5.5 step 4, §6.2). Sends nothing and starts nothing: a stopped warehouse
 * refuses the plan, with the start method as its next step, so the start's ask is never hidden in a change.
 */
export async function planWarehouse(deps: Deps, input: { readonly account: string; readonly warehouseId: string; readonly signal: AbortSignal }): Promise<PlannedWarehouse> {
  const warehouse = await deps.databricks.getWarehouse(input.account, input.warehouseId, input.signal)
  const state = stateClass(warehouse.state)
  if (state === "ready" || state === "starting") return { warehouse, warnings: [] }
  throw new DatabricksError("WAREHOUSE_STOPPED", `The warehouse ${describe(warehouse, deps.options)} is stopped, and a plan writes nothing.`, `Plan a start with databricks_plan_start({ warehouse: ${JSON.stringify(warehouse.id)} }) and commit it with databricks_start, then plan the change.`)
}

/** The one line a preview uses for the warehouse. */
export function warehouseNote(warehouse: Warehouse, deps: Deps): string {
  if (warehouse.state === "STARTING") return `The warehouse ${describe(warehouse, deps.options)} is starting; committing this plan waits for it to be running.`
  return `Runs on ${describe(warehouse, deps.options)}; the warehouse is already running.`
}

/** The preview's `warehouse`, in the contract's shape with estimated rates in whole USD microdollars. A plan starts nothing. */
export function warehouseUseOf(warehouse: Warehouse, deps: Deps): {
  id: string
  name: string
  kind: string
  dbuPerHour?: number
  usdPerHourMicros?: number
  usdPerHour?: number
} {
  const dbu = dbuPerHour(warehouse)
  const hourly = usdPerHourMicros(warehouse, deps.options)
  return {
    id: warehouse.id,
    name: warehouse.name,
    kind: kindOf(warehouse),
    ...(dbu === undefined ? {} : { dbuPerHour: dbu }),
    ...(hourly === undefined ? {} : { usdPerHourMicros: hourly, usdPerHour: usdOfMicros(hourly) }),
  }
}

async function waitForRunning(deps: Deps, account: string, warehouse: Warehouse, wait: number, signal: AbortSignal): Promise<Warehouse | undefined> {
  const seconds = Math.max(0, wait)
  let current = warehouse
  for (let elapsed = 0; elapsed < seconds; elapsed++) {
    if (signal.aborted) throw new DatabricksError("CANCELLED")
    await sleep(START_POLL_MS)
    current = await deps.databricks.getWarehouse(account, warehouse.id, signal)
    if (current.state === "RUNNING") return current
    if (current.state !== "STARTING") return undefined
  }
  return current.state === "RUNNING" ? current : undefined
}

const planChanged = (detail: string, next = "Plan the change again, and show the new preview before committing it."): DatabricksError =>
  new DatabricksError("PLAN_CHANGED", detail, next)

export interface EnsuredChangeWarehouse {
  readonly warehouse: Warehouse
  readonly warnings: readonly Warning[]
}

/**
 * The commit's re-check of the warehouse policy (design §5.5, §6.2). It never starts a warehouse; a warehouse that
 * moved since the preview answers PLAN_CHANGED.
 */
export async function ensureChangeWarehouse(
  deps: Deps,
  input: {
    readonly account: string
    readonly warehouseId: string
    /** The warehouse's shape at plan time: a resize since the preview is PLAN_CHANGED. */
    readonly planned?: { readonly size: string; readonly minClusters?: number; readonly maxClusters?: number; readonly autoStopMinutes?: number }
    readonly wait: number
    readonly sessionID: string
    readonly messageID?: string
    readonly callID?: string
    readonly signal: AbortSignal
  },
): Promise<EnsuredChangeWarehouse> {
  const warehouse = await deps.databricks.getWarehouse(input.account, input.warehouseId, input.signal)
  if (input.planned) {
    const now = { size: warehouse.clusterSize, minClusters: warehouse.minNumClusters, maxClusters: warehouse.maxNumClusters, autoStopMinutes: warehouse.autoStopMins }
    const changed = (Object.keys(now) as (keyof typeof now)[]).filter((key) => now[key] !== input.planned![key])
    if (changed.length) {
      throw planChanged(`The warehouse ${describe(warehouse, deps.options)} changed since the plan was made: ${changed.map((key) => `${key} was ${String(input.planned![key])} and is ${String(now[key])}`).join("; ")}.`)
    }
  }
  const state = stateClass(warehouse.state)
  if (state === "ready") return { warehouse, warnings: [] }
  if (state === "starting") {
    const running = await waitForRunning(deps, input.account, warehouse, input.wait, input.signal)
    if (!running) throw planChanged(`The warehouse ${describe(warehouse, deps.options)} is still starting and did not reach RUNNING within ${input.wait} seconds.`)
    return { warehouse: running, warnings: [] }
  }
  // This plugin never starts a warehouse inside a change: a start is its own method, so its ask is not hidden in a
  // plan the person approved for another reason. A stopped warehouse refuses here, before anything is sent.
  throw planChanged(`The warehouse ${describe(warehouse, deps.options)} is ${warehouse.state.toLowerCase()} now, and this plan needs it running.`, `Plan a start with databricks_plan_start({ warehouse: ${JSON.stringify(warehouse.id)} }) and commit it with databricks_start, then commit the plan again.`)
}

/** A parameter as the commit sends it: the plan stores the caller's own values. */
export function commitParameters(params: readonly { name: string; value: unknown; type?: string }[] | undefined): readonly { name: string; value: string | null; type?: string }[] | undefined {
  if (!params?.length) return undefined
  return params.map((param) => {
    const value = param.value as ParamLike["value"]
    const type = param.type ?? typeOf(value)
    return { name: param.name, value: value === null ? null : String(value), ...(type ? { type } : {}) }
  })
}

export interface SubmittedChange {
  readonly answer: StatementAnswer
  readonly durationMs: number
  readonly usageWarning?: Warning
}

/**
 * The one submit a commit makes (design §5.5): the plan's exact text, with `oc_plan=<planId>` alongside the `oc_*` tags
 * of every statement, the warehouse's own wait and `on_wait_timeout: CANCEL` at or below 50 seconds so Databricks itself
 * stops a change nobody is watching. Never retried: the Statement API has no idempotency key (design §9).
 */
export async function submitChange(
  deps: Deps,
  input: {
    readonly account: string
    readonly planId: string
    readonly call: Call
    readonly statement: string
    readonly warehouse: Warehouse
    readonly tool: string
    readonly parameters?: readonly { name: string; value: string | null; type?: string }[]
    readonly catalog?: string
    readonly schema?: string
    readonly wait: number
  },
): Promise<SubmittedChange> {
  const startedAt = deps.clock.now()
  const request: StatementRequest = {
    account: input.account,
    operation: "sql.statements.change",
    statement: input.statement,
    warehouseId: input.warehouse.id,
    ...(input.catalog ? { catalog: input.catalog } : {}),
    ...(input.schema ? { schema: input.schema } : {}),
    ...(input.parameters?.length ? { parameters: input.parameters } : {}),
    byteLimit: 1024 * 1024,
    disposition: "INLINE",
    format: "JSON_ARRAY",
    waitTimeout: waitTimeoutOf(input.wait),
    onWaitTimeout: input.wait <= 50 ? "CANCEL" : "CONTINUE",
    queryTags: queryTags(input.tool, input.call, { oc_plan: input.planId }),
  }
  const maxDurationMs = statementMaxDurationMs(input.wait, input.warehouse)
  const accountMeta = deps.auth.account(input.account)
  const userId = summaryUserId(deps.auth, input.account, accountMeta.host, accountMeta.role?.groupId, accountMeta.mode)
  const reservation = await reserveStatement(deps.ledger, deps.clock, deps.options, {
    account: input.account,
    host: accountMeta.host,
    ...(userId !== undefined ? { userId } : {}),
    sessionId: input.call.sessionID,
    warehouse: input.warehouse,
    maxDurationMs,
  })
  const answer = await deps.databricks.submit(request, input.call.signal)
  const durationMs = Math.max(0, deps.clock.now() - startedAt)
  if (answer.ambiguous && !answer.statementId) {
    throw new DatabricksError("UNAVAILABLE", "The submit got no answer, so the change is uncertain and may have run.", `Do not retry automatically. Reconcile actual usage in system.billing.usage against the kept local reservation; databricks_history({}) shows the statement and Query History records the oc_plan tag ${input.planId}.`)
  }
  // B's client joins a statement it found by this call's own `oc_call` tag after a submit that got no answer (design §9).
  // That is the statement this commit sent, not an unknown one, so its state and id are reported rather than thrown
  // away; nothing is retried.
  let usageWarning: Warning | undefined
  if (reservation && (answer.state === "SUCCEEDED" || answer.state === "FAILED" || answer.state === "CANCELED")) {
    const settled = await settleStatement(deps.ledger, deps.clock, deps.options, reservation, { statementId: answer.statementId, durationMs })
    usageWarning = settled.warning
  }
  return { answer, durationMs, ...(usageWarning ? { usageWarning } : {}) }
}

/** The refusal a committed statement's terminal answer carries, or undefined when it succeeded. */
export function changeFailure(answer: StatementAnswer): DatabricksError | undefined {
  if (answer.state === "SUCCEEDED") return undefined
  const provider = answer.error ? { ...answer.error, trust: "untrusted" as const } : undefined
  if (answer.state === "FAILED") return new DatabricksError("STATEMENT_FAILED", "Databricks ran the change and it failed.", "Fix it as providerError says; the statement ran, so nothing is retried.", provider)
  if (answer.state === "CANCELED") return new DatabricksError("RUN_TIMEOUT", "Databricks cancelled the change at its wait (on_wait_timeout: CANCEL).", "The statement ran or was cancelled, so its measured usage is uncertain and its reservation is kept. Reconcile system.billing.usage and do not retry automatically: databricks_history({}) shows whether any effect happened.")
  if (answer.state === "CLOSED") return new DatabricksError("RESULTS_EXPIRED", "The statement was closed, so its result is gone.", "The change itself may have run, so its measured usage is uncertain and its reservation is kept. Reconcile system.billing.usage; databricks_history({}) shows its record.")
  if (answer.state === "PENDING" || answer.state === "RUNNING") {
    return new DatabricksError("UNAVAILABLE", "The change was accepted and is still running after its wait, so its outcome and usage are uncertain.", `Read it with ${statementRef(answer.statementId)} and reconcile system.billing.usage; nothing is retried.`)
  }
  return undefined
}

/** The next step a committed statement leaves: its id, for `databricks_statement`. */
export const statementNext = (statementId: string) => statementRef(statementId)
