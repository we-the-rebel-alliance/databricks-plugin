/**
 * What the eight read tools share: the account a call runs for, the statement one read sends, and the answer's shape.
 *
 * A read's statement is built in exactly one place, `submitRead`, from `PreparedReadEx.sent` — `analyzeRead(sql).sent`,
 * the wrapper around the caller's text with every allowlisted built-in qualified. The one exception the design allows
 * is `databricks_explain`, which prefixes `EXPLAIN` to that same wrapped text and nothing else (design §5.1 step 6,
 * §5.5).
 *
 * The submit's fields are the design's §5.1 step 6: `row_limit` and `byte_limit` (the server enforces both [6]),
 * `INLINE` + `JSON_ARRAY`, `wait_timeout` of at most 50 s with `on_wait_timeout: CANCEL` at or below 50 (so Databricks
 * itself cancels the read, laptop or no laptop) and `CONTINUE` only when the call asked for more, and the
 * `query_tags` that make a statement findable in Query History [24].
 */
import type { PreparedRead, StatementParameter, StatementRequest, StatementAnswer } from "../../ports.js"
import type { PreparedReadEx } from "../../provider/guards/read.js"
import { summaryUserId } from "../../auth/host.js"
import { DatabricksError, WARNINGS } from "../../domain/errors.js"
import type { Deps } from "../deps.js"
import type { Call } from "../types.js"
import type { MethodName } from "../../methods.js"
import { dbuPerHour, kindOf, usdPerHourMicros } from "../../provider/guards/warehouse.js"
import { reserveStatement, settleStatement } from "../../provider/guards/budget.js"
import { usdOfMicros } from "../../provider/cost.js"
import { sessionToken } from "../../provider/guards/path.js"
import type { Warning } from "../../provider/guards/dependencies.js"

/** The account a call runs for: its explicit `account` input, or the sole configured or active account. */
export function accountOf(input: { readonly account?: string }, deps: Deps): string {
  if (input.account !== undefined && input.account !== "") return input.account
  const names = Object.keys(deps.options.accounts ?? {})
  if (names.length === 1) return names[0]!
  if (names.length > 1) {
    throw new DatabricksError(
      "INPUT_INVALID",
      `${names.length} Databricks accounts are configured and the call names none.`,
      `Pass account, one of: ${names.join(", ")}.`,
    )
  }
  const known = deps.auth?.accounts?.() ?? []
  if (known.length === 1 && known[0]) return known[0].alias
  if (known.length > 1) {
    throw new DatabricksError(
      "INPUT_INVALID",
      `${known.length} Databricks accounts are available and the call names none.`,
      `Pass account, one of: ${known.map((entry) => entry.alias).join(", ")}.`,
    )
  }
  throw new DatabricksError(
    "AUTH_REQUIRED",
    "No Databricks account is configured for this call.",
    "Configure an account under options.accounts, or pass account explicitly.",
  )
}

/** One parameter as the contract allows it (a named `:marker`), before it becomes a Statement Execution parameter. */
export interface ParamLike {
  readonly name: string
  readonly value: string | number | boolean | null
  readonly type?: string
}

/**
 * The SQL type of a parameter when the caller did not name one: JSON has no integers, so an `INT` or a `BIGINT` column
 * compared with `42` needs the type to be said [6]. A caller's own `type` always wins.
 */
export function typeOf(value: string | number | boolean | null): string | undefined {
  if (value === null) return undefined
  if (typeof value === "boolean") return "BOOLEAN"
  if (typeof value === "number") return Number.isSafeInteger(value) ? "BIGINT" : "DOUBLE"
  return "STRING"
}

export function toStatementParameters(params: readonly ParamLike[] | undefined): StatementParameter[] | undefined {
  if (!params?.length) return undefined
  return params.map((param) => {
    const type = param.type ?? typeOf(param.value)
    return { name: param.name, value: param.value === null ? null : String(param.value), ...(type ? { type } : {}) }
  })
}

/** The `oc_*` query tags (design §5.1 step 6): audit in Query History, and the recovery match after an ambiguous submit. */
export function queryTags(tool: string, call: Call, extra: Readonly<Record<string, string>> = {}): Record<string, string> {
  return { oc_plugin: "databricks", oc_tool: tool, oc_session: sessionToken(call.sessionID), oc_call: call.id, ...extra }
}

/** Refuse a wait beyond the configured maxRunSeconds, so the option stays a hard ceiling. */
export function waitWithinLimit(deps: Deps, wait: number): number {
  if (wait > deps.options.maxRunSeconds) {
    throw new DatabricksError(
      "INPUT_INVALID",
      `wait ${wait} is above the configured maxRunSeconds ${deps.options.maxRunSeconds}.`,
      "Pass wait at or below maxRunSeconds, or raise maxRunSeconds.",
    )
  }
  return wait
}

/** A statement id, safe for the plugin's own words: identifiers only, 128 characters at most (design §5.8). */
export function statementRef(statementId: string): string {
  const safe = statementId.replace(/[^A-Za-z0-9_-]/gu, "").slice(0, 128)
  return safe ? `databricks_statement({ statementId: ${JSON.stringify(safe)}, wait: 30 })` : "databricks_statement({ statementId, wait: 30 })"
}

/** A wait in seconds as the API takes it: 0, or 5 to 50 [6]. */
export function waitTimeoutOf(wait: number): number {
  if (wait <= 0) return 0
  return Math.min(50, Math.max(5, wait))
}

export interface SubmitInput {
  readonly account: string
  readonly tool: MethodName
  readonly call: Call
  readonly prepared: PreparedReadEx
  /** Defaults to `prepared.sent`; only `databricks_explain` passes an `EXPLAIN` of it. */
  readonly statement?: string
  readonly parameters?: readonly StatementParameter[]
  readonly rowLimit?: number
  readonly byteLimit?: number
  readonly wait: number
  readonly catalog?: string
  readonly schema?: string
  readonly tags?: Readonly<Record<string, string>>
}

export interface SubmittedRead {
  readonly answer: StatementAnswer
  readonly durationMs: number
  readonly usageWarning?: Warning
}

/** A statement's finite duration bound from its wait and warehouse timeout, or undefined when unbounded. */
export function statementMaxDurationMs(wait: number, warehouse: { readonly statementTimeoutSeconds?: number }): number | undefined {
  if (wait <= 50) return Math.max(waitTimeoutOf(wait), 5) * 1000
  const timeout = warehouse.statementTimeoutSeconds
  return typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0 ? timeout * 1000 : undefined
}

/** Submits one prepared read after the contract's forced confirmation; reserves the local bound before dispatch when known or budgeted. Never retried (design §9). */
export async function submitRead(deps: Deps, input: SubmitInput): Promise<SubmittedRead> {
  const startedAt = deps.clock.now()
  const request: StatementRequest = {
    account: input.account,
    operation: "sql.statements.query",
    statement: input.statement ?? input.prepared.sent,
    warehouseId: input.prepared.warehouseId,
    ...(input.catalog ? { catalog: input.catalog } : {}),
    ...(input.schema ? { schema: input.schema } : {}),
    ...(input.parameters?.length ? { parameters: input.parameters } : {}),
    ...(input.rowLimit === undefined ? {} : { rowLimit: input.rowLimit }),
    byteLimit: input.byteLimit ?? 1024 * 1024,
    disposition: "INLINE",
    format: "JSON_ARRAY",
    waitTimeout: waitTimeoutOf(input.wait),
    onWaitTimeout: input.wait <= 50 ? "CANCEL" : "CONTINUE",
    queryTags: queryTags(input.tool, input.call, input.tags),
  }
  const maxDurationMs = statementMaxDurationMs(input.wait, input.prepared.warehouse)
  const accountMeta = deps.auth.account(input.account)
  const userId = summaryUserId(deps.auth, input.account, accountMeta.host, accountMeta.role?.groupId, accountMeta.mode)
  const reservation = await reserveStatement(deps.ledger, deps.clock, deps.options, {
    account: input.account,
    host: accountMeta.host,
    ...(userId !== undefined ? { userId } : {}),
    sessionId: input.call.sessionID,
    warehouse: input.prepared.warehouse,
    maxDurationMs,
  })
  const answer = await deps.databricks.submit(request, input.call.signal)
  const durationMs = Math.max(0, deps.clock.now() - startedAt)
  if (answer.ambiguous) {
    // Design §9: the submit may have reached the server. It is uncertain, its reservation is kept and it is never retried.
    throw new DatabricksError("UNAVAILABLE", "The submit got no answer, so the statement is uncertain and may have run.", "Do not retry automatically. Reconcile its actual usage in system.billing.usage against the kept local reservation; databricks_history({}) shows the statement.")
  }
  let usageWarning: Warning | undefined
  if (reservation && (answer.state === "SUCCEEDED" || answer.state === "FAILED" || answer.state === "CANCELED")) {
    const settled = await settleStatement(deps.ledger, deps.clock, deps.options, reservation, { statementId: answer.statementId, durationMs })
    usageWarning = settled.warning
  }
  return { answer, durationMs, ...(usageWarning ? { usageWarning } : {}) }
}

/** The refusal a terminal answer carries, or undefined when there is a result to shape. */
export function failureOf(answer: StatementAnswer, wait: number): DatabricksError | undefined {
  const provider = { ...(answer.error ?? {}), trust: "untrusted" as const }
  if (answer.state === "FAILED") {
    return new DatabricksError("STATEMENT_FAILED", "The warehouse ran the statement and it failed.", undefined, answer.error ? provider : undefined)
  }
  if (answer.state === "CANCELED") {
    return new DatabricksError("RUN_TIMEOUT", `Databricks cancelled the read at its wait of ${waitTimeoutOf(wait)} seconds${wait > 50 ? "" : " (on_wait_timeout: CANCEL)"}.`, "Narrow the query, or pass a longer wait; above 50 seconds the limit is the plugin's, not the server's.")
  }
  if (answer.state === "CLOSED") {
    return new DatabricksError("RESULTS_EXPIRED", "The statement was closed and its results are no longer available.", "Run it again; the result cache may serve an identical query.")
  }
  return undefined
}

/** The result's `warehouse`, with the configured estimate rates in whole USD microdollars. */
export function warehouseUse(prepared: Pick<PreparedRead, "warehouse">, deps: Deps): {
  id: string
  name: string
  kind: string
  dbuPerHour?: number
  usdPerHourMicros?: number
  usdPerHour?: number
} {
  const warehouse = prepared.warehouse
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

/** A warning for a cost figure: every price here is an unverified configured-rate estimate (design §6.1). */
export const estimateWarning: Warning = { code: "ESTIMATE_ONLY", message: WARNINGS.ESTIMATE_ONLY }
