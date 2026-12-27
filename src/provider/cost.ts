/**
 * SQL warehouse cost facts and closed-form bounds. These are estimates only, never a bill: the account's own
 * `system.billing.list_prices` and `system.billing.usage` are the authority, and settlement needs measured usage.
 */

/** SQL Serverless DBU per hour by size (design §6.1 [21]). Pro and classic use the same table, marked an estimate. */
export const DBU_PER_HOUR = {
  "2X-Small": 4,
  "X-Small": 6,
  Small: 12,
  Medium: 24,
  Large: 40,
  "X-Large": 80,
  "2X-Large": 144,
  "3X-Large": 272,
  "4X-Large": 528,
} as const

export type Size = keyof typeof DBU_PER_HOUR
export const SIZES = Object.keys(DBU_PER_HOUR) as Size[]

/**
 * Configured estimate rates per DBU, by warehouse kind. Their provenance is unverified: no source or date is recorded
 * here, so previews disclose that gap and never present these rates as a guaranteed bound or as billed currency.
 */
export const USD_PER_DBU = { serverless: 0.7, pro: 0.55, classic: 0.22 } as const

export const PRICE_GAP = "No verified price source or date is recorded for the configured or default per-DBU rate."
export const HOST_CEILING_REQUIREMENT = "A host-verified finite USD cost bound and current ceiling for this paid operation. OpenCode 2.6.7 supplies no such authority, so the plugin discloses the estimated or unknown cost and asks before running."

export const sizeRank = (size: string) => SIZES.indexOf(size as Size)

/**
 * Exact whole USD microdollars from a non-negative finite decimal, or undefined when it cannot be represented exactly
 * within the safe integer range. This is the only conversion the cost paths use, so no rounded or zero placeholder is
 * ever reported as a price.
 */
export function usdMicrosOf(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined
  if (value === 0) return 0
  const text = String(value)
  const match = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/u.exec(text)
  if (match === null) return undefined
  const whole = match[1]!
  const fraction = match[2] ?? ""
  const exponent = match[3] === undefined ? 0 : Number(match[3])
  if (!Number.isSafeInteger(exponent)) return undefined
  const digits = BigInt(`${whole}${fraction}`)
  const scale = exponent - fraction.length + 6
  let micros: bigint
  if (scale >= 0) {
    if (scale > 400) return undefined
    micros = digits * 10n ** BigInt(scale)
  } else {
    if (-scale > 400) return undefined
    const divisor = 10n ** BigInt(-scale)
    if (digits % divisor !== 0n) return undefined
    micros = digits / divisor
  }
  if (micros > BigInt(Number.MAX_SAFE_INTEGER)) return undefined
  return Number(micros)
}

/** A positive USD rate that converts exactly to whole safe microdollars. */
export function positiveUsdMicrosOf(value: unknown): number | undefined {
  const micros = usdMicrosOf(value)
  return micros !== undefined && micros > 0 ? micros : undefined
}

/** Whole safe microdollars times a non-negative integer multiplier, or undefined when the result is not a safe integer. */
export function microsTimes(micros: number, multiplier: number): number | undefined {
  if (!Number.isSafeInteger(micros) || micros <= 0 || !Number.isSafeInteger(multiplier) || multiplier < 0) return undefined
  const product = micros * multiplier
  return Number.isSafeInteger(product) && product >= 0 ? product : undefined
}

/**
 * Exact whole USD microdollars for DBU consumption at a positive microdollar rate per DBU. The caller passes integer
 * DBU/hour, clusters and milliseconds; the rational result is rounded in the requested direction and refused when it
 * cannot be represented as a safe integer.
 */
export function dbuCostMicros(input: {
  readonly rateMicros: number
  readonly dbuPerHour: number
  readonly clusters: number
  readonly billedMs: number
  readonly round: "ceil" | "floor"
}): number | undefined {
  const { rateMicros, dbuPerHour, clusters, billedMs, round } = input
  if (![rateMicros, dbuPerHour, clusters, billedMs].every((value) => Number.isSafeInteger(value) && value >= 0)) return undefined
  if (rateMicros <= 0 || dbuPerHour <= 0 || clusters < 1 || billedMs <= 0) return undefined
  const numerator = BigInt(rateMicros) * BigInt(dbuPerHour) * BigInt(clusters) * BigInt(billedMs)
  const divisor = 3_600_000n
  const quotient = round === "ceil" ? (numerator + divisor - 1n) / divisor : numerator / divisor
  if (quotient > BigInt(Number.MAX_SAFE_INTEGER) || quotient < 0n) return undefined
  return Number(quotient)
}

/** Whole safe microdollars converted to a decimal USD display value, only for prose. */
export const usdOfMicros = (micros: number): number => micros / 1_000_000

/** The upper-bound start estimate at the hard maximum cluster count. */
export function startBoundDbuHours(input: { size: Size; autoStopMinutes: number; maxClusters: number }): number {
  return (DBU_PER_HOUR[input.size] * input.maxClusters * input.autoStopMinutes) / 60
}

/** A finite statement bound from the warehouse's size, hard maximum clusters, auto-stop and duration bound. */
export function statementBoundDbuHours(input: { size: Size; maxDurationMs: number; autoStopMinutes: number; maxClusters: number }): number | undefined {
  if (!Number.isFinite(input.maxDurationMs) || input.maxDurationMs < 0) return undefined
  if (!Number.isFinite(input.autoStopMinutes) || input.autoStopMinutes <= 0) return undefined
  if (!Number.isFinite(input.maxClusters) || input.maxClusters < 1) return undefined
  const billedMs = Math.max(input.maxDurationMs, input.autoStopMinutes * 60_000)
  const bound = (DBU_PER_HOUR[input.size] * input.maxClusters * billedMs) / 3_600_000
  return Number.isFinite(bound) && bound > 0 ? bound : undefined
}

/**
 * The ledger's estimated charge for one finished statement:
 * `max(duration, min(auto_stop, time since this plugin's previous statement on that warehouse)) × DBU/h × clusters`.
 * An estimate, not a bill.
 */
export function statementDbuHours(input: { size: Size; durationMs: number; autoStopMinutes: number; sincePreviousMs?: number; clusters?: number }): number {
  const autoStopMs = input.autoStopMinutes * 60_000
  const idleCovered = Math.min(autoStopMs, input.sincePreviousMs ?? autoStopMs)
  const billedMs = Math.max(input.durationMs, idleCovered)
  return (DBU_PER_HOUR[input.size] * Math.max(1, input.clusters ?? 1) * billedMs) / 3_600_000
}
