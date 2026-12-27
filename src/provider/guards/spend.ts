/**
 * Spend disclosure for plans: a finite conditional estimate in whole USD microdollars when a hosted authority needs
 * one, and an honest unknown-price cost in vendor units on stock OpenCode. The configured per-DBU rate has no verified
 * source or date. On stock OpenCode the unknown-price shape is `{ kind: "unknown", unit, limit?, estimate?, note? }`
 * and is never a zero USD amount; the contract's register renders it in each forced confirmation.
 */
import type { Options } from "../../options.js"
import type { Warehouse } from "../../ports.js"
import { HOST_CEILING_REQUIREMENT, PRICE_GAP, dbuCostMicros, statementBoundDbuHours } from "../cost.js"
import { dbuPerHour, maxStartDbuHours, maxStartUsdMicros, minStartDbuHours, minStartUsdMicros, sizeOf, usdPerDbuMicros, usdPerHourMicros } from "./warehouse.js"

export interface PriceDisclosure {
  readonly status: "estimated" | "unknown"
  readonly source: null
  readonly date: null
  readonly gap: string
  readonly usdPerDbuMicros?: number
}

export interface PreviewUnits {
  readonly dbuPerHour?: number
  readonly boundDbuHours?: number
  readonly leastDbuHours?: number
  readonly minClusters?: number
  readonly maxClusters?: number
  readonly autoStopMinutes?: number
  readonly maxDurationMs?: number
  readonly usdPerDbuMicros?: number
  readonly usdPerHourMicros?: number
}

export interface PreviewCost {
  readonly kind: "statement" | "start" | "job" | "notebook" | "save" | "warehouse-edit"
  readonly pricing: "estimated" | "unknown"
  readonly price: PriceDisclosure
  readonly units: PreviewUnits
  /** Estimate at the configured rate for the bounded units, never a billed amount. */
  readonly estimateUsdMicros: number | null
  /** Finite conditional upper bound in whole USD microdollars, or null when inputs are unknown. */
  readonly boundUsdMicros: number | null
  /** Least estimated start cost in whole USD microdollars, when a start can be bounded. */
  readonly leastUsdMicros?: number
  /** No guaranteed upper bound can be established without verified price provenance and host enforcement. */
  readonly guaranteedUpperBoundUsdMicros: null
  readonly boundGuaranteed: false
  readonly unknown: readonly string[]
  readonly requiredHostCeilingUsdMicros: number | null
  readonly hostCeiling: { readonly status: "missing"; readonly requirement: string }
  readonly hourlyBeforeUsdMicros?: number | null
  readonly hourlyAfterUsdMicros?: number | null
  readonly note: string
}

const hostCeiling = { status: "missing", requirement: HOST_CEILING_REQUIREMENT } as const

function priceOf(rate: number | undefined): PriceDisclosure {
  return rate === undefined
    ? { status: "unknown", source: null, date: null, gap: PRICE_GAP }
    : { status: "estimated", source: null, date: null, gap: PRICE_GAP, usdPerDbuMicros: rate }
}

function unitsOf(warehouse: Warehouse, options: Options): PreviewUnits {
  const dbu = dbuPerHour(warehouse)
  const rate = usdPerDbuMicros(warehouse, options)
  const hourly = usdPerHourMicros(warehouse, options)
  return {
    ...(dbu === undefined ? {} : { dbuPerHour: dbu }),
    ...(warehouse.minNumClusters === undefined ? {} : { minClusters: warehouse.minNumClusters }),
    ...(warehouse.maxNumClusters === undefined ? {} : { maxClusters: warehouse.maxNumClusters }),
    ...(warehouse.autoStopMins === undefined ? {} : { autoStopMinutes: warehouse.autoStopMins }),
    ...(rate === undefined ? {} : { usdPerDbuMicros: rate }),
    ...(hourly === undefined ? {} : { usdPerHourMicros: hourly }),
  }
}

/**
 * The preview cost for one SQL statement or saved read on a resolved warehouse. It never sends or starts anything, and
 * it never claims a zero price: unknown inputs produce null bounds and explicit gaps.
 */
export function statementPreviewCost(
  warehouse: Warehouse,
  options: Options,
  maxDurationMs: number | undefined,
  kind: "statement" | "save" = "statement",
): PreviewCost {
  const size = sizeOf(warehouse)
  const rate = usdPerDbuMicros(warehouse, options)
  const unknown: string[] = []
  if (size === undefined) unknown.push("The warehouse size is not in the DBU table, so its DBU rate and cost bound are unknown.")
  if (rate === undefined) unknown.push("The configured per-DBU rate is not a positive exact USD microdollar rate, so the USD cost is unknown.")
  const maxClusters = warehouse.maxNumClusters
  if (maxClusters === undefined || !Number.isFinite(maxClusters) || maxClusters < 1) unknown.push("The warehouse has no known finite maximum cluster bound, so its cost cannot be bounded.")
  const minClusters = warehouse.minNumClusters
  if (minClusters === undefined || !Number.isFinite(minClusters) || minClusters < 1) unknown.push("The warehouse has no valid minimum cluster bound.")
  const autoStop = warehouse.autoStopMins
  if (autoStop === undefined || !Number.isFinite(autoStop) || autoStop <= 0) unknown.push("The warehouse has no finite positive auto-stop, so its cost cannot be bounded.")
  if (maxDurationMs === undefined || !Number.isFinite(maxDurationMs) || maxDurationMs < 0) unknown.push("This statement has no finite duration bound, so its cost cannot be bounded.")
  unknown.push("Actual duration, DBU usage and billed currency are unknown before execution.")
  unknown.push("The per-DBU rate has no verified source or date.")
  unknown.push("No host-verified current cost ceiling is available.")

  const boundDbuHours =
    size !== undefined && maxClusters !== undefined && maxClusters >= 1 && autoStop !== undefined && autoStop > 0 && maxDurationMs !== undefined
      ? statementBoundDbuHours({ size, maxDurationMs, autoStopMinutes: autoStop, maxClusters })
      : undefined
  const dbu = dbuPerHour(warehouse)
  const billedMs = autoStop !== undefined && maxDurationMs !== undefined && autoStop > 0 && maxDurationMs >= 0 ? Math.max(maxDurationMs, autoStop * 60_000) : undefined
  const boundUsdMicros =
    rate !== undefined && dbu !== undefined && maxClusters !== undefined && maxClusters >= 1 && billedMs !== undefined && Number.isSafeInteger(billedMs)
      ? dbuCostMicros({ rateMicros: rate, dbuPerHour: dbu, clusters: maxClusters, billedMs, round: "ceil" })
      : undefined
  const bound = boundUsdMicros === undefined ? null : boundUsdMicros
  return {
    kind,
    pricing: rate === undefined ? "unknown" : "estimated",
    price: priceOf(rate),
    units: {
      ...unitsOf(warehouse, options),
      ...(boundDbuHours === undefined ? {} : { boundDbuHours }),
      ...(maxDurationMs === undefined ? {} : { maxDurationMs }),
    },
    estimateUsdMicros: bound,
    boundUsdMicros: bound,
    guaranteedUpperBoundUsdMicros: null,
    boundGuaranteed: false,
    unknown,
    requiredHostCeilingUsdMicros: bound,
    hostCeiling,
    note: "The finite bound uses the hard maximum cluster count, auto-stop and duration bound at the configured estimate rate. It is conditional, not a guaranteed bill, and no host ceiling is available to enforce it.",
  }
}

/** The preview cost for starting a warehouse: least estimate, conditional maximum and what remains unknown. */
export function startPreviewCost(warehouse: Warehouse, options: Options): PreviewCost {
  const size = sizeOf(warehouse)
  const rate = usdPerDbuMicros(warehouse, options)
  const unknown: string[] = []
  if (size === undefined) unknown.push("The warehouse size is not in the DBU table, so its DBU rate and cost bound are unknown.")
  if (rate === undefined) unknown.push("The configured per-DBU rate is not a positive exact USD microdollar rate, so the USD cost is unknown.")
  const maxClusters = warehouse.maxNumClusters
  if (maxClusters === undefined || !Number.isFinite(maxClusters) || maxClusters < 1) unknown.push("The warehouse has no known finite maximum cluster bound, so its cost cannot be bounded.")
  const minClusters = warehouse.minNumClusters
  if (minClusters === undefined || !Number.isFinite(minClusters) || minClusters < 1) unknown.push("The warehouse has no valid minimum cluster bound.")
  const autoStop = warehouse.autoStopMins
  if (autoStop === undefined || !Number.isFinite(autoStop) || autoStop <= 0) unknown.push("The warehouse has no finite positive auto-stop, so its cost cannot be bounded.")
  unknown.push("Auto-stop is inactivity based, so other activity can keep the warehouse running beyond the bound; a guaranteed upper bound is unknown.")
  unknown.push("Actual billed DBU-hours and USD are unknown before execution.")
  unknown.push("The per-DBU rate has no verified source or date.")
  unknown.push("No host-verified current cost ceiling is available.")

  const leastDbuHours = minStartDbuHours(warehouse)
  const maxDbuHours = maxStartDbuHours(warehouse)
  const leastMicros = minStartUsdMicros(warehouse, options)
  const maxMicros = maxStartUsdMicros(warehouse, options)
  const bound = maxMicros === undefined ? null : maxMicros
  return {
    kind: "start",
    pricing: rate === undefined ? "unknown" : "estimated",
    price: priceOf(rate),
    units: {
      ...unitsOf(warehouse, options),
      ...(maxDbuHours === undefined ? {} : { boundDbuHours: maxDbuHours }),
      ...(leastDbuHours === undefined ? {} : { leastDbuHours }),
    },
    estimateUsdMicros: bound,
    boundUsdMicros: bound,
    ...(leastMicros === undefined ? {} : { leastUsdMicros: leastMicros }),
    guaranteedUpperBoundUsdMicros: null,
    boundGuaranteed: false,
    unknown,
    requiredHostCeilingUsdMicros: bound,
    hostCeiling,
    note: "Starting bills from acceptance until it auto-stops. The least estimate uses the minimum cluster count; the conditional bound uses the hard maximum cluster count and auto-stop at the configured estimate rate.",
  }
}

/** A preview whose compute or serverless job rate is not established: no numerical price is invented. */
export function unpricedPreviewCost(kind: "job" | "notebook", unknown: readonly string[]): PreviewCost {
  const all = [
    ...unknown,
    "No verified compute or serverless job rate is established for this preview, so a finite USD bound cannot be computed.",
    "No host-verified current cost ceiling is available.",
  ]
  return {
    kind,
    pricing: "unknown",
    price: { status: "unknown", source: null, date: null, gap: "No verified compute or serverless job rate is recorded." },
    units: {},
    estimateUsdMicros: null,
    boundUsdMicros: null,
    guaranteedUpperBoundUsdMicros: null,
    boundGuaranteed: false,
    unknown: all,
    requiredHostCeilingUsdMicros: null,
    hostCeiling,
    note: "The preview names the resolved targets and discloses the missing rate and host ceiling. No price or zero placeholder is invented.",
  }
}

/** The cost disclosure for a warehouse edit: free control plane, with the estimated hourly rate impact. */
export function warehouseEditPreviewCost(before: Warehouse, after: Warehouse, options: Options): PreviewCost {
  const rate = usdPerDbuMicros(before, options)
  const hourlyBefore = usdPerHourMicros(before, options)
  const hourlyAfter = usdPerHourMicros(after, options)
  const unknown: string[] = [
    "The control-plane edit is free by itself; it changes the hourly rate while the warehouse runs.",
    "The warehouse bills while it runs and may never auto-stop, so a guaranteed future cost bound is unknown.",
    "The per-DBU rate has no verified source or date.",
    "No host-verified current cost ceiling is available.",
  ]
  if (hourlyBefore === undefined || hourlyAfter === undefined) unknown.push("An hourly rate is unknown because the size or configured rate cannot be priced.")
  return {
    kind: "warehouse-edit",
    pricing: rate === undefined ? "unknown" : "estimated",
    price: priceOf(rate),
    units: unitsOf(after, options),
    estimateUsdMicros: null,
    boundUsdMicros: null,
    guaranteedUpperBoundUsdMicros: null,
    boundGuaranteed: false,
    unknown,
    requiredHostCeilingUsdMicros: null,
    hostCeiling,
    hourlyBeforeUsdMicros: hourlyBefore ?? null,
    hourlyAfterUsdMicros: hourlyAfter ?? null,
    note: "The edit itself sends no billable statement. Its estimated hourly rate is shown in whole USD microdollars without a verified source or date.",
  }
}

/** Where a plan's cost authority comes from: a hosted provider or stock OpenCode's plugin-local path. */
export type SpendAuthority = "host" | "plugin-local"

/** An unknown-price spend cost in vendor units, as the contract's unhosted path accepts it. */
export interface UnknownSpendCost {
  readonly kind: "unknown"
  readonly unit: string
  readonly limit?: number
  readonly estimate?: number
  readonly note?: string
}

/** A plan cost bound: exact USD micros under a hosted authority, or an unknown vendor-unit cost on stock OpenCode. */
export type PlanCost = UnknownSpendCost | { readonly kind: "bound"; readonly usd_micros: number }

export interface SpendOverrides {
  readonly unit?: string
  readonly limit?: number
  readonly estimate?: number
  readonly note?: string
}

/** One unknown-price cost for a preview, in the unit that fits it, never inventing a USD price or zero. */
export function unknownCostOf(preview: PreviewCost, overrides: SpendOverrides = {}): UnknownSpendCost {
  const bound = preview.units.boundDbuHours
  const least = preview.units.leastDbuHours
  let base: UnknownSpendCost
  if (preview.kind === "job" || preview.kind === "notebook") {
    base = {
      kind: "unknown",
      unit: "seconds",
      ...(overrides.limit === undefined ? {} : { limit: overrides.limit }),
      note: preview.kind === "notebook"
        ? "Serverless job rate and runtime are unknown; the run bills at serverless rates."
        : "Job compute rates and task duration are unknown; the run bills at job compute rates.",
    }
  } else if (preview.kind === "warehouse-edit") {
    base = {
      kind: "unknown",
      unit: "DBU",
      note: "The control-plane edit is free; the warehouse bills while it runs at its hourly rate.",
    }
  } else if (preview.kind === "start") {
    base = {
      kind: "unknown",
      unit: "DBU",
      ...(bound === undefined ? {} : { limit: bound }),
      ...(least === undefined ? {} : { estimate: least }),
      note: "Start bills from acceptance until auto-stop; the per-DBU rate is unverified.",
    }
  } else {
    base = {
      kind: "unknown",
      unit: "DBU",
      ...(bound === undefined ? {} : { limit: bound }),
      note: "A SQL statement bills on the warehouse; the per-DBU rate is unverified.",
    }
  }
  return {
    ...base,
    ...(overrides.unit === undefined ? {} : { unit: overrides.unit }),
    ...(overrides.limit === undefined ? {} : { limit: overrides.limit }),
    ...(overrides.estimate === undefined ? {} : { estimate: overrides.estimate }),
    ...(overrides.note === undefined ? {} : { note: overrides.note }),
  }
}

/**
 * The plan's disclosed cost. A hosted authority gets the exact conditional USD bound it can enforce; stock OpenCode
 * gets the unknown-price vendor-unit shape, never `usd_micros: 0` for charged work.
 */
export function planCostFor(preview: PreviewCost, authority: SpendAuthority = "plugin-local", overrides: SpendOverrides = {}): PlanCost {
  if (authority === "host") {
    if (preview.boundUsdMicros !== null && Number.isSafeInteger(preview.boundUsdMicros) && preview.boundUsdMicros >= 0) {
      return { kind: "bound", usd_micros: preview.boundUsdMicros }
    }
    // The control-plane warehouse edit sends no billable statement, so its exact hosted bound is zero; an unpriced job
    // or notebook has no USD bound and stays an unknown shape the hosted guard refuses.
    if (preview.kind === "warehouse-edit") return { kind: "bound", usd_micros: 0 }
  }
  return unknownCostOf(preview, overrides)
}
