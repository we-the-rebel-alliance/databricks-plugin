/**
 * Reconciliation of independently reported billing usage against the local estimate ledger.
 *
 * `system.billing.usage` is the provider's authority for DBU quantities, and an independently reported USD amount is
 * the authority for billed currency. A reservation is only settled to measured usage when the rows identify the
 * operation, agree on one unit and stay inside the operation's window. Missing, ambiguous or contradictory rows leave
 * the reservation in place and mark the outcome uncertain. Nothing here reads a provider or writes a ledger.
 */
export const UNMEASURED_GUIDANCE =
  "Do not retry automatically. The reservation is kept and the outcome is uncertain. Reconcile the provider's measured usage in system.billing.usage before starting another paid operation."

export type BillingOperation = "statement" | "start"

/** One independently reported billing usage row. Values are untrusted until validated here. */
export interface BillingUsageRow {
  readonly recordId?: unknown
  readonly account?: unknown
  readonly usageDate?: unknown
  readonly warehouseId?: unknown
  readonly statementId?: unknown
  readonly planId?: unknown
  readonly usageUnit?: unknown
  readonly usageQuantity?: unknown
  readonly usdMicros?: unknown
  readonly tags?: unknown
}

export interface BillingReconciliationRequest {
  readonly operation: BillingOperation
  readonly account: string
  readonly warehouseId: string
  readonly reservedDbuHours: number
  readonly startedAtMs: number
  readonly endedAtMs?: number
  /** For a statement: the statement id or plan tag that attributes hourly billing rows to this operation. */
  readonly statementId?: string
  readonly planId?: string
  readonly tags?: Readonly<Record<string, string>>
}

export interface BillingReconciliation {
  readonly state: "measured" | "uncertain"
  readonly operation: BillingOperation
  readonly reservedDbuHours: number
  readonly measuredDbuHours?: number
  readonly deltaDbuHours?: number
  readonly measuredUsdMicros?: number
  readonly rows: number
  readonly reason?: string
  readonly guidance: string
}

const UNIT = /^(?:DBU|DBU[-_ ]HOUR)$/i
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/u
const plain = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)
const text = (value: unknown): string | undefined => (typeof value === "string" && value.length > 0 && value.length <= 200 ? value : undefined)

function validDate(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const match = DATE.exec(value)
  if (match === null) return undefined
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const date = new Date(Date.UTC(year, month - 1, day))
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return undefined
  return value
}

const utcDate = (ms: number): string | undefined => {
  if (!Number.isFinite(ms)) return undefined
  const date = new Date(ms)
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : undefined
}

const tagsMatch = (wanted: Readonly<Record<string, string>>, held: unknown): boolean => {
  if (!plain(held)) return false
  for (const [key, value] of Object.entries(wanted)) {
    if (held[key] !== value) return false
  }
  return true
}

const uncertainty = (request: BillingReconciliationRequest, reason: string, rows = 0): BillingReconciliation => ({
  state: "uncertain",
  operation: request.operation,
  reservedDbuHours: request.reservedDbuHours,
  rows,
  reason,
  guidance: UNMEASURED_GUIDANCE,
})

/**
 * Reconciles validated billing rows for one statement or one warehouse start. The result is `measured` only when at
 * least one row matches, every matched row agrees on the unit, no record is duplicated or contradictory, and statement
 * rows are attributable to that statement. Otherwise it is `uncertain` and carries no measured quantity.
 */
export function reconcileBillingUsage(rows: readonly BillingUsageRow[], request: BillingReconciliationRequest): BillingReconciliation {
  if (!Number.isFinite(request.reservedDbuHours) || request.reservedDbuHours < 0) return uncertainty(request, "The local reservation has no finite non-negative DBU-hour estimate to reconcile.")
  const from = utcDate(request.startedAtMs)
  const to = utcDate(request.endedAtMs ?? request.startedAtMs)
  if (from === undefined || to === undefined || from > to) return uncertainty(request, "The operation has no valid UTC date window for reconciling billing rows.")
  const wantedTags = request.tags ?? {}
  if (request.operation === "statement" && request.statementId === undefined && request.planId === undefined && Object.keys(wantedTags).length === 0) {
    return uncertainty(request, "A statement reconciliation needs a statement id, plan id or exact tags to attribute hourly billing rows.")
  }

  const seen = new Set<string>()
  const matched: { unit: string; quantity: number; usd?: number }[] = []
  for (const row of rows) {
    if (!plain(row)) return uncertainty(request, "A billing usage row is not an object.")
    const recordId = text(row.recordId)
    if (recordId === undefined) return uncertainty(request, "A billing usage row has no usable record identifier.")
    if (seen.has(recordId)) return uncertainty(request, "Billing usage rows repeat one record identifier, so they are contradictory or double counted.")
    seen.add(recordId)
    if (row.account !== undefined && row.account !== request.account) continue
    if (row.warehouseId !== request.warehouseId) continue
    const usageDate = validDate(row.usageDate)
    if (usageDate === undefined) return uncertainty(request, "A billing usage row has an invalid usage date.")
    if (usageDate < from || usageDate > to) continue
    if (request.operation === "statement") {
      const attributed =
        (request.statementId !== undefined && row.statementId === request.statementId) ||
        (request.planId !== undefined && row.planId === request.planId) ||
        (Object.keys(wantedTags).length > 0 && tagsMatch(wantedTags, row.tags))
      if (!attributed) continue
      if (row.statementId !== undefined && request.statementId !== undefined && row.statementId !== request.statementId) {
        return uncertainty(request, "Billing usage rows attribute the operation to another statement.")
      }
      if (row.planId !== undefined && request.planId !== undefined && row.planId !== request.planId) {
        return uncertainty(request, "Billing usage rows attribute the operation to another plan.")
      }
      if (Object.keys(wantedTags).length > 0 && row.tags !== undefined && !tagsMatch(wantedTags, row.tags)) {
        return uncertainty(request, "Billing usage rows carry contradictory tags for this operation.")
      }
    }
    const unit = typeof row.usageUnit === "string" ? row.usageUnit.trim().toUpperCase().replace(/[\s_]+/gu, "-") : undefined
    if (unit === undefined || !UNIT.test(unit)) return uncertainty(request, "A matching billing usage row has an unknown usage unit.")
    const quantity = row.usageQuantity
    if (typeof quantity !== "number" || !Number.isFinite(quantity) || quantity < 0) return uncertainty(request, "A matching billing usage row has an invalid usage quantity.")
    let usd: number | undefined
    if (row.usdMicros !== undefined) {
      if (typeof row.usdMicros !== "number" || !Number.isSafeInteger(row.usdMicros) || row.usdMicros < 0) {
        return uncertainty(request, "A matching billing usage row has an invalid billed USD microdollar amount.")
      }
      usd = row.usdMicros
    }
    matched.push({ unit: unit === "DBU-HOUR" ? "DBU-HOUR" : "DBU", quantity, ...(usd === undefined ? {} : { usd }) })
  }
  if (matched.length === 0) return uncertainty(request, "No measured billing usage row matched this operation and its date window.")
  const units = new Set(matched.map((row) => row.unit))
  if (units.size !== 1) return uncertainty(request, "Matching billing usage rows disagree on the usage unit, so the quantity is contradictory.", matched.length)
  const measuredDbuHours = matched.reduce((sum, row) => sum + row.quantity, 0)
  if (!Number.isFinite(measuredDbuHours) || measuredDbuHours < 0) return uncertainty(request, "The measured DBU quantity is not finite.", matched.length)
  const allUsd = matched.every((row) => row.usd !== undefined)
  const measuredUsdMicros = allUsd ? matched.reduce((sum, row) => sum + (row.usd ?? 0), 0) : undefined
  if (measuredUsdMicros !== undefined && !Number.isSafeInteger(measuredUsdMicros)) return uncertainty(request, "The measured billed USD microdollar total is outside the safe range.", matched.length)
  return {
    state: "measured",
    operation: request.operation,
    reservedDbuHours: request.reservedDbuHours,
    measuredDbuHours,
    deltaDbuHours: measuredDbuHours - request.reservedDbuHours,
    ...(measuredUsdMicros === undefined ? {} : { measuredUsdMicros }),
    rows: matched.length,
    guidance: "Measured usage was reconciled against the local reservation. No automatic retry is performed.",
  }
}
