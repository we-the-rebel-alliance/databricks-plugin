/**
 * The local spend preflight and reconciliation helpers.
 *
 * The ledger is a local, opt-in budget and reservation record in estimated DBU-hours, never a bill and never host
 * authority. Without a `refuse` DBU-hours budget, unknown bounds do not refuse a statement. With one, a known finite
 * bound is reserved before dispatch and settled from verified measured usage or elapsed execution time when the
 * statement finishes. Missing or contradictory usage without elapsed time keeps the reservation and marks the outcome
 * uncertain, with reconciliation guidance and no retry.
 */
import { statementBoundDbuHours as boundedDbuHours, statementDbuHours, type Size } from "../cost.js"
import { DatabricksError, WARNINGS } from "../../domain/errors.js"
import type { Options } from "../../options.js"
import type { Budget, Clock, LedgerPort, SpendTotals, StatementSettlement, Warehouse } from "../../ports.js"
import { UNMEASURED_GUIDANCE, type BillingReconciliation } from "../reconcile.js"
import type { Warning } from "./dependencies.js"
import { sizeOf } from "./warehouse.js"

/** Per-ledger last statement timestamp keyed by JSON tuple `[account, host, warehouseId]` for idle-cover estimation. */
const lastStatementByLedger = new WeakMap<LedgerPort, Map<string, number>>()

function lastStatementMap(ledger: LedgerPort): Map<string, number> {
  let map = lastStatementByLedger.get(ledger)
  if (!map) {
    map = new Map()
    lastStatementByLedger.set(ledger, map)
  }
  return map
}

/** The budget the person set, if any (design §13: `budget` is the plugin's top-level option, not per account). */
export function budgetOf(options: Options): Budget | undefined {
  return options.budget
}

/** Only a `refuse` budget with a DBU-hours limit may refuse a statement; `warn` and starts-only budgets never do. */
const capsDbuHours = (budget: Budget | undefined): budget is Budget =>
  budget?.action === "refuse" && (budget.daily?.dbuHours !== undefined || budget.session?.dbuHours !== undefined)

const gigabytes = (value: number) => (Number.isFinite(value) ? String(Math.round(value * 1000) / 1000) : "0")

export interface StartCharge {
  readonly account: string
  readonly host?: string
  readonly userId?: string
  readonly sessionId?: string
  readonly warehouseId: string
  readonly dbuHours: number
}

/** The `BUDGET_OVER` warning a `warn` budget earns when a charge pushes past a limit: the charge is recorded, and the call goes on (design §6.2). */
function overWarning(budget: Budget | undefined, exceeded: string | undefined): Warning | undefined {
  if (!exceeded || budget?.action !== "warn") return undefined
  return { code: "BUDGET_OVER", message: `The ${exceeded} budget is exceeded, and the estimated charge was still recorded in the local spend ledger.` }
}

/** Charges a start before it happens; a `refuse` budget that this start would exceed throws and nothing is started. */
export async function chargeStart(ledger: LedgerPort, options: Options, charge: StartCharge): Promise<{ readonly warning?: Warning }> {
  const result = await ledger.charge(
    {
      account: charge.account,
      ...(charge.host ? { host: charge.host } : {}),
      ...(charge.userId ? { userId: charge.userId } : {}),
      ...(charge.sessionId ? { sessionId: charge.sessionId } : {}),
      warehouseId: charge.warehouseId,
      kind: "start",
      dbuHours: charge.dbuHours,
    },
    budgetOf(options),
  )
  const warning = overWarning(budgetOf(options), result.exceeded)
  if (result.recorded) return { ...(warning ? { warning } : {}) }
  const limit = result.exceeded ?? "the budget"
  throw new DatabricksError(
    "BUDGET_REACHED",
    `The ${limit} budget would be exceeded by starting this warehouse: today ${gigabytes(result.totals.dbuHoursToday)} estimated DBU-hours in ${result.totals.startsToday} starts, this session ${gigabytes(result.totals.dbuHoursSession)} in ${result.totals.startsSession}.`,
    "Wait for the reset (local midnight for the daily budget), raise the budget option, or use a warehouse that is already running.",
  )
}

/**
 * A statement's known conditional upper-bound charge before dispatch, or a refusal when the warehouse's size, hard
 * cluster maximum, auto-stop or duration bound is unknown, zero or not finite. The bound uses the hard maximum cluster
 * count, never the active-cluster snapshot.
 */
export function statementBoundDbuHours(warehouse: Warehouse, maxDurationMs: number): number {
  const size = sizeOf(warehouse)
  if (!size) {
    throw new DatabricksError(
      "RUN_SIZE_REFUSED",
      `The warehouse ${warehouse.id} has a size this version's DBU table does not know, so its cost cannot be bounded.`,
      "Use a warehouse whose size is in the DBU table, or raise maxRunSize only for a priced size.",
    )
  }
  const maxClusters = warehouse.maxNumClusters
  const minClusters = warehouse.minNumClusters
  if (maxClusters === undefined || !Number.isFinite(maxClusters) || maxClusters < 1) {
    throw new DatabricksError("RUN_SIZE_REFUSED", `The warehouse ${warehouse.id} has no known hard maximum cluster bound, so its cost cannot be bounded.`, "Use a warehouse whose maximum cluster bound Databricks reports.")
  }
  if (minClusters === undefined || !Number.isFinite(minClusters) || minClusters < 1 || minClusters > maxClusters) {
    throw new DatabricksError("RUN_SIZE_REFUSED", `The warehouse ${warehouse.id} has no valid minimum cluster bound, so its cost cannot be bounded.`, "Use a warehouse whose minimum and maximum cluster bounds Databricks reports.")
  }
  const autoStop = warehouse.autoStopMins
  if (autoStop === undefined || !Number.isFinite(autoStop) || autoStop <= 0) {
    throw new DatabricksError("RUN_SIZE_REFUSED", `The warehouse ${warehouse.id} has an unknown, zero or non-finite auto-stop, so its cost cannot be bounded.`, "Set a finite positive auto-stop in minutes on the warehouse.")
  }
  if (!Number.isFinite(maxDurationMs) || maxDurationMs < 0) {
    throw new DatabricksError("RUN_SIZE_REFUSED", "This statement has no finite duration bound, so its cost cannot be bounded.", "Use a bounded wait or set the warehouse's statement timeout.")
  }
  const bound = boundedDbuHours({ size, maxDurationMs, autoStopMinutes: autoStop, maxClusters })
  if (bound === undefined || !Number.isFinite(bound) || bound <= 0) {
    throw new DatabricksError("RUN_SIZE_REFUSED", "This statement's cost cannot be bounded from the warehouse's price and duration.", "Use a priced warehouse and a bounded wait.")
  }
  return bound
}

export interface StatementReservation {
  readonly reservationId: string
  readonly account: string
  readonly host?: string
  readonly userId?: string
  readonly sessionId?: string
  readonly warehouseId: string
  readonly reservedDbuHours: number
  readonly reservedAt: string
  /** Captured at reservation time so elapsed-time settlement can run without re-reading the warehouse. */
  readonly size?: Size
  readonly autoStopMinutes?: number
  readonly clusters?: number
}

function tryStatementBoundDbuHours(warehouse: Warehouse, maxDurationMs: number | undefined): number | undefined {
  if (maxDurationMs === undefined || !Number.isFinite(maxDurationMs) || maxDurationMs < 0) return undefined
  try {
    return statementBoundDbuHours(warehouse, maxDurationMs)
  } catch {
    return undefined
  }
}

/**
 * Checks whether a `refuse` budget already has no room for a statement bound, without writing to the ledger.
 * Called in previews so anything a budget would refuse is refused before confirmation.
 */
export async function checkStatementBudget(
  ledger: LedgerPort,
  options: Options,
  input: { readonly account: string; readonly sessionId?: string; readonly warehouse: Warehouse; readonly maxDurationMs: number | undefined },
): Promise<void> {
  const budget = budgetOf(options)
  if (!capsDbuHours(budget)) return
  if (input.maxDurationMs === undefined) {
    throw new DatabricksError(
      "RUN_SIZE_REFUSED",
      "This statement returns while it may keep running, and the warehouse has no statement timeout, so its cost cannot be bounded.",
      "Pass wait of 50 seconds or less, or set the warehouse's statement timeout so the plugin can bound and reserve the charge.",
    )
  }
  const bound = statementBoundDbuHours(input.warehouse, input.maxDurationMs)
  if (budget.action !== "refuse") return
  const totals = await ledger.totals(input.account, input.sessionId)
  const dayLimit = budget.daily?.dbuHours
  const sessionLimit = budget.session?.dbuHours
  const exceeded =
    dayLimit !== undefined && totals.dbuHoursToday + bound > dayLimit
      ? "daily DBU-hours"
      : sessionLimit !== undefined && totals.dbuHoursSession + bound > sessionLimit
        ? "session DBU-hours"
        : undefined
  if (exceeded) {
    throw new DatabricksError(
      "BUDGET_REACHED",
      `The ${exceeded} budget would be exceeded by this statement, which is bounded at ${gigabytes(bound)} estimated DBU-hours: today ${gigabytes(totals.dbuHoursToday)} DBU-hours in ${totals.startsToday} starts, this session ${gigabytes(totals.dbuHoursSession)} in ${totals.startsSession}.`,
      "Wait for the reset, raise the budget option, or use a cheaper query or warehouse.",
    )
  }
}

/**
 * Reserves a bounded estimated charge before a statement is sent. Without a `budget` option, an unknown bound never
 * refuses the call (returns `undefined`). With a `budget` option, an unknown bound refuses and the reservation is
 * checked and recorded atomically under the ledger's lock so two concurrent callers cannot both pass a cap.
 */
export async function reserveStatement(
  ledger: LedgerPort,
  clock: Clock,
  options: Options,
  input: { readonly account: string; readonly host?: string; readonly userId?: string; readonly sessionId?: string; readonly warehouse: Warehouse; readonly maxDurationMs: number | undefined },
): Promise<StatementReservation | undefined> {
  const budget = budgetOf(options)
  const reservedDbuHours = capsDbuHours(budget)
    ? (() => {
        if (input.maxDurationMs === undefined) {
          throw new DatabricksError(
            "RUN_SIZE_REFUSED",
            "This statement returns while it may keep running, and the warehouse has no statement timeout, so its cost cannot be bounded.",
            "Pass wait of 50 seconds or less, or set the warehouse's statement timeout so the plugin can bound and reserve the charge.",
          )
        }
        return statementBoundDbuHours(input.warehouse, input.maxDurationMs)
      })()
    : tryStatementBoundDbuHours(input.warehouse, input.maxDurationMs)
  if (reservedDbuHours === undefined) return undefined
  const reservationId = clock.uuid()
  const charge = {
    account: input.account,
    ...(input.host ? { host: input.host } : {}),
    ...(input.userId ? { userId: input.userId } : {}),
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    warehouseId: input.warehouse.id,
    kind: "reservation" as const,
    dbuHours: reservedDbuHours,
    reservationId,
  }
  let reserved: boolean
  let exceeded: string | undefined
  let totals: SpendTotals
  let reservedAt = new Date(clock.now()).toISOString()
  if (ledger.reserve) {
    const result = await ledger.reserve(charge, budget)
    reserved = result.reserved
    exceeded = result.exceeded
    totals = result.totals
    if (result.at !== undefined) reservedAt = result.at
  } else {
    const result = await ledger.charge({ ...charge, kind: "statement" }, budget)
    reserved = result.recorded
    exceeded = result.exceeded
    totals = result.totals
  }
  if (!reserved) {
    const limit = exceeded ?? "the budget"
    throw new DatabricksError(
      "BUDGET_REACHED",
      `The ${limit} budget would be exceeded by this statement, which is bounded at ${gigabytes(reservedDbuHours)} estimated DBU-hours: today ${gigabytes(totals.dbuHoursToday)} DBU-hours in ${totals.startsToday} starts, this session ${gigabytes(totals.dbuHoursSession)} in ${totals.startsSession}.`,
      "Wait for the reset, raise the budget option, or use a cheaper query or warehouse.",
    )
  }
  const size = sizeOf(input.warehouse)
  const autoStopMinutes = input.warehouse.autoStopMins
  const clusters =
    typeof input.warehouse.numClusters === "number" && Number.isFinite(input.warehouse.numClusters) && input.warehouse.numClusters > 0
      ? input.warehouse.numClusters
      : typeof input.warehouse.minNumClusters === "number" && Number.isFinite(input.warehouse.minNumClusters) && input.warehouse.minNumClusters > 0
        ? input.warehouse.minNumClusters
        : 1
  return {
    reservationId,
    account: input.account,
    ...(input.host ? { host: input.host } : {}),
    ...(input.userId ? { userId: input.userId } : {}),
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    warehouseId: input.warehouse.id,
    reservedDbuHours,
    reservedAt,
    ...(size ? { size } : {}),
    ...(autoStopMinutes !== undefined && Number.isFinite(autoStopMinutes) && autoStopMinutes > 0 ? { autoStopMinutes } : {}),
    clusters,
  }
}

export interface StatementSettlementInput {
  readonly statementId?: string
  /** Independently verified measured usage, from reconcileBillingUsage or a future verified host adaptation. */
  readonly measured?: BillingReconciliation
  /** Measured elapsed execution time in milliseconds for a finished statement; settles the reservation locally. */
  readonly durationMs?: number
}

/**
 * Settles a reservation from verified measured usage when supplied, or from measured elapsed execution time when a
 * finished statement reports `durationMs` (releasing the rest of the reservation). When neither is supplied, or usage
 * is uncertain/contradictory, the reservation stays in place with the SPEND_UNAVAILABLE warning.
 */
export async function settleStatement(
  ledger: LedgerPort,
  clock: Clock,
  options: Options,
  reservation: StatementReservation,
  input: StatementSettlementInput,
): Promise<{ readonly warning?: Warning; readonly reconciliation: BillingReconciliation }> {
  const measured = input.measured
  if (measured !== undefined && measured.state === "measured" && typeof measured.measuredDbuHours === "number" && Number.isFinite(measured.measuredDbuHours) && measured.measuredDbuHours >= 0) {
    if (ledger.settle) {
      const settlement: StatementSettlement = {
        account: reservation.account,
        ...(reservation.host ? { host: reservation.host } : {}),
        ...(reservation.userId ? { userId: reservation.userId } : {}),
        ...(reservation.sessionId ? { sessionId: reservation.sessionId } : {}),
        warehouseId: reservation.warehouseId,
        reservationId: reservation.reservationId,
        reservedDbuHours: reservation.reservedDbuHours,
        dbuHours: measured.measuredDbuHours,
        reservedAt: reservation.reservedAt,
        ...(input.statementId ? { statementId: input.statementId } : {}),
      }
      const result = await ledger.settle(settlement, budgetOf(options))
      const warning = overWarning(budgetOf(options), result.exceeded)
      return { ...(warning ? { warning } : {}), reconciliation: measured }
    }
    // Without a settlement writer the reservation must stay in place rather than be replaced by an estimate.
  }
  if (
    measured === undefined &&
    input.durationMs !== undefined &&
    Number.isFinite(input.durationMs) &&
    input.durationMs >= 0 &&
    reservation.size !== undefined &&
    reservation.autoStopMinutes !== undefined &&
    reservation.autoStopMinutes > 0
  ) {
    const key = JSON.stringify([reservation.account, reservation.host ?? "", reservation.warehouseId])
    const last = lastStatementMap(ledger)
    const now = clock.now()
    const previous = last.get(key)
    last.set(key, now)
    const dbuHours = statementDbuHours({
      size: reservation.size,
      durationMs: input.durationMs,
      autoStopMinutes: reservation.autoStopMinutes,
      ...(previous === undefined ? {} : { sincePreviousMs: Math.max(0, now - previous) }),
      ...(reservation.clusters === undefined ? {} : { clusters: reservation.clusters }),
    })
    let warning: Warning | undefined
    if (ledger.settle) {
      const settlement: StatementSettlement = {
        account: reservation.account,
        ...(reservation.host ? { host: reservation.host } : {}),
        ...(reservation.userId ? { userId: reservation.userId } : {}),
        ...(reservation.sessionId ? { sessionId: reservation.sessionId } : {}),
        warehouseId: reservation.warehouseId,
        reservationId: reservation.reservationId,
        reservedDbuHours: reservation.reservedDbuHours,
        dbuHours,
        reservedAt: reservation.reservedAt,
        ...(input.statementId ? { statementId: input.statementId } : {}),
      }
      const result = await ledger.settle(settlement, budgetOf(options))
      warning = overWarning(budgetOf(options), result.exceeded)
    }
    return {
      ...(warning ? { warning } : {}),
      reconciliation: {
        state: "uncertain",
        operation: "statement",
        reservedDbuHours: reservation.reservedDbuHours,
        rows: 0,
        reason: "Settled locally using elapsed execution time; billed usage from system.billing.usage is not yet verified.",
        guidance: UNMEASURED_GUIDANCE,
      },
    }
  }
  const reconciliation: BillingReconciliation =
    measured !== undefined && measured.state === "uncertain"
      ? measured
      : {
          state: "uncertain",
          operation: "statement",
          reservedDbuHours: reservation.reservedDbuHours,
          rows: 0,
          reason: measured === undefined ? "No independently verified measured usage was supplied after dispatch." : "Measured usage lacked a finite non-negative DBU quantity.",
          guidance: UNMEASURED_GUIDANCE,
        }
  await ledger.charge(
    {
      account: reservation.account,
      ...(reservation.host ? { host: reservation.host } : {}),
      ...(reservation.userId ? { userId: reservation.userId } : {}),
      ...(reservation.sessionId ? { sessionId: reservation.sessionId } : {}),
      warehouseId: reservation.warehouseId,
      kind: "uncertain",
      dbuHours: 0,
      reservationId: reservation.reservationId,
      ...(input.statementId ? { statementId: input.statementId } : {}),
    },
    undefined,
  )
  return {
    warning: { code: "SPEND_UNAVAILABLE", message: WARNINGS.SPEND_UNAVAILABLE },
    reconciliation,
  }
}
