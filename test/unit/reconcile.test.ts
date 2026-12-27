/**
 * Actual billed events: independently reported billing rows reconcile against a local estimate reservation only when
 * they identify the operation, agree on the unit and stay inside the window. Starting a warehouse and statement DBU-hour
 * estimates use the same rules. Missing or contradictory rows stay uncertain and advise no retry.
 */
import { describe, expect, it } from "vitest"
import { reconcileBillingUsage } from "../../src/provider/reconcile.js"

const NOW = Date.UTC(2026, 11, 22, 12, 0, 0)
const start = NOW - 5 * 60_000
const end = NOW + 60_000

describe("billing reconciliation from actual billed events", () => {
  it("reconciles measured DBU-hours and billed USD microdollars against the estimate reservation", () => {
    const result = reconcileBillingUsage(
      [
        { recordId: "b-1", account: "work", usageDate: "2026-12-22", warehouseId: "wh-small", statementId: "stmt-1", usageUnit: "DBU", usageQuantity: 0.25, usdMicros: 175_000 },
        { recordId: "b-2", account: "work", usageDate: "2026-12-22", warehouseId: "wh-small", statementId: "stmt-1", usageUnit: "DBU", usageQuantity: 0.5, usdMicros: 350_000 },
        { recordId: "other-wh", account: "work", usageDate: "2026-12-22", warehouseId: "wh-other", statementId: "stmt-1", usageUnit: "DBU", usageQuantity: 99 },
        { recordId: "other-stmt", account: "work", usageDate: "2026-12-22", warehouseId: "wh-small", statementId: "stmt-2", usageUnit: "DBU", usageQuantity: 99 },
        { recordId: "old", account: "work", usageDate: "2026-12-21", warehouseId: "wh-small", statementId: "stmt-1", usageUnit: "DBU", usageQuantity: 99 },
      ],
      { operation: "statement", account: "work", warehouseId: "wh-small", reservedDbuHours: 2, startedAtMs: start, endedAtMs: end, statementId: "stmt-1" },
    )
    expect(result).toMatchObject({
      state: "measured",
      operation: "statement",
      reservedDbuHours: 2,
      measuredDbuHours: 0.75,
      deltaDbuHours: -1.25,
      measuredUsdMicros: 525_000,
      rows: 2,
    })
    expect(result.guidance).toContain("No automatic retry")
  })

  it("reconciles a starting warehouse and can report DBU without a complete USD amount", () => {
    const result = reconcileBillingUsage(
      [
        { recordId: "s-1", account: "work", usageDate: "2026-12-22", warehouseId: "wh-small", usageUnit: "DBU", usageQuantity: 1.5 },
        { recordId: "s-2", account: "work", usageDate: "2026-12-22", warehouseId: "wh-small", usageUnit: "DBU", usageQuantity: 0.5, usdMicros: 400_000 },
      ],
      { operation: "start", account: "work", warehouseId: "wh-small", reservedDbuHours: 1, startedAtMs: start, endedAtMs: end },
    )
    expect(result).toMatchObject({ state: "measured", operation: "start", measuredDbuHours: 2, deltaDbuHours: 1, rows: 2 })
    expect(result.measuredUsdMicros).toBeUndefined()
  })

  it("treats missing rows or missing attribution as uncertain and keeps reconciliation guidance", () => {
    const missing = reconcileBillingUsage([], { operation: "start", account: "work", warehouseId: "wh-small", reservedDbuHours: 1, startedAtMs: start, endedAtMs: end })
    expect(missing).toMatchObject({ state: "uncertain", operation: "start", reservedDbuHours: 1, rows: 0 })
    expect(missing.measuredDbuHours).toBeUndefined()
    expect(missing.reason).toContain("No measured billing usage row")
    expect(missing.guidance).toContain("Do not retry automatically")
    expect(missing.guidance).toContain("system.billing.usage")

    const unattributed = reconcileBillingUsage(
      [{ recordId: "r1", account: "work", usageDate: "2026-12-22", warehouseId: "wh-small", usageUnit: "DBU", usageQuantity: 1 }],
      { operation: "statement", account: "work", warehouseId: "wh-small", reservedDbuHours: 1, startedAtMs: start, endedAtMs: end, statementId: "stmt-1" },
    )
    expect(unattributed.state).toBe("uncertain")

    const noKey = reconcileBillingUsage(
      [{ recordId: "r1", account: "work", usageDate: "2026-12-22", warehouseId: "wh-small", usageUnit: "DBU", usageQuantity: 1 }],
      { operation: "statement", account: "work", warehouseId: "wh-small", reservedDbuHours: 1, startedAtMs: start, endedAtMs: end },
    )
    expect(noKey.state).toBe("uncertain")
    expect(noKey.reason).toContain("statement id")
  })

  it("treats duplicate, contradictory and invalid rows as uncertain rather than double counting", () => {
    const base = { operation: "statement" as const, account: "work", warehouseId: "wh-small", reservedDbuHours: 1, startedAtMs: start, endedAtMs: end, statementId: "stmt-1" }
    const row = { recordId: "r1", account: "work", usageDate: "2026-12-22", warehouseId: "wh-small", statementId: "stmt-1", usageUnit: "DBU", usageQuantity: 1 }
    const cases: { readonly name: string; readonly rows: readonly Record<string, unknown>[]; readonly why: string }[] = [
      { name: "duplicate record", rows: [row, { ...row, usageQuantity: 2 }], why: "repeat one record" },
      { name: "mixed units", rows: [row, { ...row, recordId: "r2", usageUnit: "MB" }], why: "unknown usage unit" },
      { name: "unknown unit", rows: [{ ...row, usageUnit: "requests" }], why: "unknown usage unit" },
      { name: "negative quantity", rows: [{ ...row, usageQuantity: -1 }], why: "invalid usage quantity" },
      { name: "nan quantity", rows: [{ ...row, usageQuantity: Number.NaN }], why: "invalid usage quantity" },
      { name: "bad date", rows: [{ ...row, usageDate: "2026-02-31" }], why: "invalid usage date" },
      { name: "bad usd", rows: [{ ...row, usdMicros: 1.5 }], why: "invalid billed USD" },
      { name: "other statement", rows: [{ ...row, statementId: "stmt-2" }], why: "No measured billing usage row" },
    ]
    for (const entry of cases) {
      const result = reconcileBillingUsage(entry.rows, base)
      expect(result.state, entry.name).toBe("uncertain")
      expect(result.reason, entry.name).toContain(entry.why)
      expect(result.measuredDbuHours, entry.name).toBeUndefined()
    }
  })
})
