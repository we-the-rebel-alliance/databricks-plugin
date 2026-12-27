/**
 * What the four control plans share: `plan_save`, `plan_cancel`, `plan_stop` and `plan_start` each preview one action on
 * an object this account already owns, and each commit takes only `{ planId }`.
 *
 * A control plan writes nothing and sends no change. It reads what the action depends on (the warehouse, Query History,
 * the run, the read path and the file path) and answers the preview a person sees plus the private plan the commit reads.
 * The register mints the `planId`, stores the answer for 15 minutes and lets it commit once.
 *
 * A commit re-reads what the preview showed before it acts: an object that moved since the preview answers
 * `PLAN_CHANGED`, and a plan made for another account answers `PLAN_CALLER_MISMATCH`.
 */
import { DatabricksError } from "../../domain/errors.js"
import type { Control } from "../../methods.js"
import type { Call } from "../types.js"

/** The private half of a control plan: what its commit acts on and what it re-checks. */
export interface StoredControl<P> {
  readonly kind: Control
  readonly account: string
  readonly payload: P
  /** What the commit compares: the object's shape at plan time. */
  readonly fingerprint: Readonly<Record<string, string | number | boolean | null>>
}

/** A control plan's answer: its commit method, the preview fields, and the private plan the commit reads. */
export interface ControlAnswer {
  readonly method: string
  readonly output: Readonly<Record<string, unknown>> & { readonly state: "planned"; readonly trust: "untrusted" }
  readonly changes: readonly string[]
  readonly cost?: unknown
  readonly trust: "untrusted"
  readonly plan: StoredControl<unknown>
}

export interface ControlPlanInput<P> {
  readonly kind: Control
  readonly method: string
  readonly account: string
  readonly payload: P
  readonly preview: Readonly<Record<string, unknown>>
  readonly changes: readonly string[]
  readonly fingerprint: StoredControl<P>["fingerprint"]
  readonly cost?: unknown
}

/** The contract's limits on a confirmation's `changes`: at most 20 lines, each 500 characters at most. */
export const MAX_CHANGE_CHARS = 500
const MAX_CHANGES = 20

/** One line, shortened to the contract's 500-character limit: a long path or warehouse name cannot break a preview. */
const clampChange = (line: string): string => (line.length <= MAX_CHANGE_CHARS ? line : `${line.slice(0, MAX_CHANGE_CHARS - 3)}...`)

/**
 * A preview's `changes`, inside the contract's limits (§8): each line is at most 500 characters, and a preview with more
 * than 20 notes keeps the first 19 and folds the rest into the twentieth, so no note is silently dropped.
 */
export function capChanges(lines: readonly string[]): string[] {
  if (lines.length <= MAX_CHANGES) return lines.map(clampChange)
  const kept = lines.slice(0, MAX_CHANGES - 1).map(clampChange)
  const omitted = lines.length - kept.length
  kept.push(clampChange(`${lines[MAX_CHANGES - 1] ?? ""} (${omitted} more note${omitted === 1 ? "" : "s"} omitted)`))
  return kept
}

/** One control plan's answer, in the shape §8 asks for and without a `planId`: the register mints it. */
export function controlPlan<P>(input: ControlPlanInput<P>): ControlAnswer {
  return {
    method: input.method,
    output: { state: "planned", trust: "untrusted", ...input.preview },
    changes: capChanges(input.changes),
    ...(input.cost === undefined ? {} : { cost: input.cost }),
    trust: "untrusted",
    plan: { kind: input.kind, account: input.account, payload: input.payload, fingerprint: input.fingerprint },
  }
}

/** The plan a commit was given, refused when it names another control or another account. */
export function storedControl<P>(call: Call, kind: Control): StoredControl<P> {
  const answer = call.plan as { readonly plan?: StoredControl<P> } | undefined
  const plan = answer?.plan
  if (plan === undefined || typeof plan !== "object" || plan.kind !== kind) {
    throw new DatabricksError("CATEGORY_MISMATCH", `This is not a ${kind} plan.`, `Plan it with databricks_plan_${kind}, then commit the planId it answers.`)
  }
  if (plan.account !== call.account) {
    throw new DatabricksError(
      "PLAN_CALLER_MISMATCH",
      `The ${kind} plan belongs to the account "${plan.account}", and this call runs as "${call.account}".`,
      "Plan it again for the account you commit with; one plan never crosses accounts.",
    )
  }
  return plan
}

/** The refusal for an object that moved between the preview and the commit. */
export const planChanged = (detail: string, next: string): DatabricksError => new DatabricksError("PLAN_CHANGED", detail, next)

/**
 * A control commit's answer carries the same outcome under `output`, which is what an action's declared output checks
 * and what `act` reads. The top-level fields stay, so a tool caller reads them without unwrapping.
 */
export function withOutcome<T extends object>(outcome: T): T & { readonly output: T } {
  return { ...outcome, output: outcome }
}

/** One field of a fingerprint, compared with what the commit reads now. */
export function unchanged<P>(plan: StoredControl<P>, field: string, now: string | number | boolean | null): void {
  const before = plan.fingerprint[field]
  if (before === now) return
  throw planChanged(
    `The ${plan.kind} plan was made when ${field} was ${String(before)}, and it is ${String(now)} now.`,
    `Plan the ${plan.kind} again and show the new preview before committing it.`,
  )
}
