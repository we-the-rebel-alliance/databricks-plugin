/**
 * Spend preflight and settlement: local reservations are bounded estimates, paid dispatch refuses without host spend
 * authority, and fees settle only from independently verified measured usage. Missing, contradictory or over-bound
 * usage keeps the reservation and marks the outcome uncertain.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { loadOptions } from "../../src/options.js"
import { createLedger } from "../../src/provider/ledger.js"
import { reserveStatement, settleStatement, statementBoundDbuHours } from "../../src/provider/guards/budget.js"
import { maxStartUsdMicros, minStartUsdMicros } from "../../src/provider/guards/warehouse.js"
import { reconcileBillingUsage } from "../../src/provider/reconcile.js"
import { query } from "../../src/handlers/reads/index.js"
import { planStart } from "../../src/handlers/changes/control-plans.js"
import start from "../../src/handlers/start.js"
import { createDatabricksClient, toWarehouse } from "../../src/provider/client.js"
import { createReadGuard } from "../../src/provider/guards/read.js"
import type { Deps } from "../../src/handlers/deps.js"
import type { Warehouse } from "../../src/ports.js"
import { fakeAuth, fakeDatabricks } from "./fake-databricks.js"

const NOW = Date.UTC(2026, 11, 22, 12, 0, 0)
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function ledger(now = NOW) {
  const dir = mkdtempSync(join(tmpdir(), "databricks-ledger-"))
  dirs.push(dir)
  return createLedger({ path: join(dir, "spend.jsonl"), now: () => new Date(now) })
}

const warehouse: Warehouse = {
  id: "wh-small",
  name: "small",
  state: "RUNNING",
  warehouseType: "PRO",
  serverless: true,
  clusterSize: "Small",
  autoStopMins: 5,
  minNumClusters: 1,
  maxNumClusters: 1,
}

const clock = { now: () => NOW, uuid: () => "reservation-id" }
const call = { sessionID: "s", agent: "a", messageID: "m", id: "c", signal: new AbortController().signal, account: "work" }

function queryDeps(options: Parameters<typeof loadOptions>[0], target: Warehouse = warehouse): { deps: Deps; submits: unknown[]; requests: unknown[] } {
  const account = {
    alias: "work",
    host: "https://dbc-work.cloud.databricks.com",
    token: "example-work-credential",
    me: { id: "42", userName: "ana@work.example" },
    warehouses: [target],
    tables: { "main.default.orders": { fullName: "main.default.orders", tableType: "MANAGED" } },
    catalogs: [{ name: "main" }],
    schemas: { main: [{ name: "default" }] },
    history: [],
  }
  const store = ledger()
  const auth = fakeAuth([account], { work: { warehouse: target.id, catalog: "main", schema: "default" } })
  const loaded = loadOptions(options)
  const fake = fakeDatabricks({ accounts: [account] })
  const fakeClock = { now: () => NOW, uuid: () => "reservation-id" }
  const databricks = createDatabricksClient({ auth, fetch: fake.fetch, clock: fakeClock, maxAttempts: 1, retryBaseMs: 1 })
  const reads = createReadGuard({ options: loaded, auth, databricks, ledger: store, clock: fakeClock })
  const deps = { options: loaded, access: "all", auth, databricks, reads, ledger: store, clock: fakeClock } as unknown as Deps
  return { deps, submits: fake.state.statementsSubmitted, requests: fake.requests }
}

describe("statement cost preflight", () => {
  it("reserves a bounded charge atomically against the refuse cap", async () => {
    const store = ledger()
    const options = loadOptions({ budget: { daily: { dbuHours: 1.5 }, action: "refuse" } })
    const input = { account: "work", sessionId: "s", warehouse, maxDurationMs: 60_000 }
    const results = await Promise.allSettled([
      reserveStatement(store, clock, options, input),
      reserveStatement(store, clock, options, input),
    ])
    const fulfilled = results.filter((result) => result.status === "fulfilled")
    const rejected = results.filter((result) => result.status === "rejected")
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ code: "BUDGET_REACHED" })
    const totals = await store.totals("work", "s")
    expect(totals.dbuHoursToday).toBeCloseTo(1, 6)
  })

  it("runs a billable query on stock OpenCode and refuses before submit when a configured refuse budget is exceeded", async () => {
    const plain = queryDeps({ accounts: { work: {} } })
    const answer = (await query({ account: "work", sql: "SELECT * FROM main.default.orders", warehouse: "wh-small", wait: 10 }, call, plain.deps)) as { state: string; trust: string }
    expect(answer).toMatchObject({ state: "ok", trust: "untrusted" })
    expect(plain.submits).toHaveLength(1)
    expect((await plain.deps.ledger.totals("work", "s")).dbuHoursToday).toBeGreaterThan(0)

    const warned = queryDeps({ budget: { daily: { dbuHours: 0.5 }, action: "warn" }, accounts: { work: {} } })
    const warnAnswer = (await query({ account: "work", sql: "SELECT * FROM main.default.orders", warehouse: "wh-small", wait: 10 }, call, warned.deps)) as { state: string }
    expect(warnAnswer.state).toBe("ok")
    expect(warned.submits).toHaveLength(1)

    const { deps, submits, requests } = queryDeps({ budget: { daily: { dbuHours: 0.5 }, action: "refuse" }, accounts: { work: {} } })
    const error = (await query({ account: "work", sql: "SELECT * FROM main.default.orders", warehouse: "wh-small", wait: 10 }, call, deps).catch((caught: unknown) => caught)) as { code: string; nextStep: string }
    expect(error.code).toBe("BUDGET_REACHED")
    expect(submits).toEqual([])
    expect(requests.some((request) => (request as { method?: string }).method === "POST")).toBe(false)
    expect((await deps.ledger.totals("work", "s")).dbuHoursToday).toBe(0)
  })

  it("bounds statements from hard cluster maximums and refuses unknown or unbounded inputs", () => {
    const bound = statementBoundDbuHours(warehouse, 60_000)
    expect(bound).toBeCloseTo(1, 6)

    for (const target of [
      { ...warehouse, clusterSize: "Mystery" },
      { ...warehouse, autoStopMins: undefined },
      { ...warehouse, autoStopMins: 0 },
      { ...warehouse, maxNumClusters: undefined },
      { ...warehouse, minNumClusters: undefined },
      { ...warehouse, minNumClusters: 5, maxNumClusters: 4 },
    ]) {
      expect(() => statementBoundDbuHours(target as Warehouse, 60_000), JSON.stringify(target)).toThrow()
    }
    expect(() => statementBoundDbuHours(warehouse, Number.NaN)).toThrow()

    const snapshot = { ...warehouse, maxNumClusters: 4, minNumClusters: 1, numClusters: 1 }
    // 12 DBU/hour * 4 hard-max clusters * 5 auto-stop minutes / 60 = 4 DBU-hours, not 1 from the snapshot.
    expect(statementBoundDbuHours(snapshot, 60_000)).toBeCloseTo(4, 6)
    const unknown = queryDeps({ accounts: { work: {} } }, { ...warehouse, clusterSize: "Mystery" })
    expect(unknown.requests).toEqual([])

    const options = loadOptions({})
    for (const autoStop of [0, -1, 0.5, undefined]) {
      const target = { ...warehouse, autoStopMins: autoStop } as Warehouse
      expect(minStartUsdMicros(target, options), `least ${String(autoStop)}`).toBeUndefined()
      expect(maxStartUsdMicros(target, options), `bound ${String(autoStop)}`).toBeUndefined()
    }
  })

  it("settles only from verified measured usage and keeps the reservation on missing or contradictory usage", async () => {
    const store = ledger()
    const options = loadOptions({})
    const reservation = (await reserveStatement(store, clock, options, { account: "settle", sessionId: "s", warehouse, maxDurationMs: 10 * 60_000 }))!
    expect(reservation.reservedDbuHours).toBeCloseTo(2, 6)

    const missing = await settleStatement(store, clock, options, reservation, { statementId: "stmt-1" })
    expect(missing.warning?.code).toBe("SPEND_UNAVAILABLE")
    expect(missing.reconciliation.state).toBe("uncertain")
    expect((await store.totals("settle", "s")).dbuHoursToday).toBeCloseTo(2, 6)

    const contradictory = reconcileBillingUsage(
      [
        { recordId: "r1", usageDate: "2026-12-22", warehouseId: "wh-small", statementId: "stmt-1", usageUnit: "DBU", usageQuantity: 1 },
        { recordId: "r1", usageDate: "2026-12-22", warehouseId: "wh-small", statementId: "stmt-1", usageUnit: "DBU", usageQuantity: 2 },
      ],
      { operation: "statement", account: "settle", warehouseId: "wh-small", reservedDbuHours: 2, startedAtMs: NOW - 60_000, endedAtMs: NOW + 60_000, statementId: "stmt-1" },
    )
    expect(contradictory.state).toBe("uncertain")
    const stillHeld = await settleStatement(store, clock, options, reservation, { statementId: "stmt-1", measured: contradictory })
    expect(stillHeld.warning?.code).toBe("SPEND_UNAVAILABLE")
    expect((await store.totals("settle", "s")).dbuHoursToday).toBeCloseTo(2, 6)

    const measured = reconcileBillingUsage(
      [{ recordId: "r2", usageDate: "2026-12-22", warehouseId: "wh-small", statementId: "stmt-1", usageUnit: "DBU-HOUR", usageQuantity: 1, usdMicros: 700_000 }],
      { operation: "statement", account: "settle", warehouseId: "wh-small", reservedDbuHours: 2, startedAtMs: NOW - 60_000, endedAtMs: NOW + 60_000, statementId: "stmt-1" },
    )
    expect(measured).toMatchObject({ state: "measured", measuredDbuHours: 1, deltaDbuHours: -1, measuredUsdMicros: 700_000, rows: 1 })
    const settled = await settleStatement(store, clock, options, reservation, { statementId: "stmt-1", measured })
    expect(settled.warning).toBeUndefined()
    expect((await store.totals("settle", "s")).dbuHoursToday).toBeCloseTo(1, 6)
    const starts = await store.starts("settle", 0)
    expect(starts).toEqual([])
  })

  it("previews a stop-priced start at its hard maximum cluster bound, refuses a refuse budget, and starts when the budget allows", async () => {
    const stoppedWarehouse: Warehouse = { ...warehouse, state: "STOPPED", maxNumClusters: 4, numClusters: 0 }
    let started = 0
    let reads = 0
    let current = stoppedWarehouse
    const store = ledger()
    const makeDeps = (cap: number) =>
      ({
        options: loadOptions({ budget: { daily: { dbuHours: cap }, action: "refuse" }, accounts: { work: {} } }),
        access: "all",
        auth: {
          account: () => ({ alias: "work", mode: "pat", host: "https://example.cloud.databricks.com", cloud: "aws", features: [], enforcement: "identity" }),
          accounts: () => [],
          token: async () => ({ accessToken: "x", expiresAt: 0, scopes: [], host: "https://example.cloud.databricks.com" }),
        },
        databricks: {
          getWarehouse: async () => {
            reads += 1
            return current
          },
          startWarehouse: async () => {
            started += 1
            current = { ...current, state: "RUNNING" }
          },
        },
        reads: { prepare: async () => Promise.reject(new Error("not used")) },
        ledger: store,
        clock,
      }) as unknown as Deps
    const refused = makeDeps(2)
    const planned = (await planStart({ account: "work", warehouse: "wh-small", wait: 0 }, call, refused)) as {
      output: { cost: { leastUsdMicros?: number; boundUsdMicros: number | null; units: { leastDbuHours?: number; boundDbuHours?: number; maxClusters?: number } } }
    }
    expect(planned.output.cost).toMatchObject({ leastUsdMicros: 700_000, boundUsdMicros: 2_800_000, units: { leastDbuHours: 1, boundDbuHours: 4, maxClusters: 4 } })
    const readsBeforeCommit = reads
    const error = (await start({ planId: "plan-start" }, { ...call, plan: planned }, refused).catch((caught: unknown) => caught)) as { code: string }
    expect(error.code).toBe("BUDGET_REACHED")
    expect(started).toBe(0)
    expect(reads).toBeGreaterThan(readsBeforeCommit)

    current = stoppedWarehouse
    const allowed = makeDeps(5)
    const plannedAgain = await planStart({ account: "work", warehouse: "wh-small", wait: 0 }, call, allowed)
    const allowedCommit = (await start({ planId: "plan-start-2" }, { ...call, plan: plannedAgain }, allowed)) as { state: string; status: string; trust: string }
    expect(allowedCommit).toMatchObject({ state: "ok", status: "RUNNING", trust: "untrusted" })
    expect(started).toBe(1)
    expect((await store.totals("work", "s")).startsToday).toBe(1)
  })

  it("rejects unknown or zero warehouse bounds and reserves from the hard maximum, not the active snapshot", async () => {
    const fromWire = toWarehouse({ id: "wh", name: "w", state: "STOPPED", cluster_size: "Small" })
    expect(fromWire.autoStopMins).toBeUndefined()
    expect(fromWire.minNumClusters).toBeUndefined()
    expect(fromWire.maxNumClusters).toBeUndefined()

    const store = ledger()
    const options = loadOptions({})
    const snapshot = { ...warehouse, maxNumClusters: 4, minNumClusters: 1, numClusters: 1 }
    const reservation = (await reserveStatement(store, clock, options, { account: "work", sessionId: "s", warehouse: snapshot, maxDurationMs: 60_000 }))!
    // 12 DBU/hour * 4 hard-max clusters * 5 auto-stop minutes / 60 = 4 DBU-hours, not 1 from the snapshot.
    expect(reservation.reservedDbuHours).toBeCloseTo(4, 6)
  })

  it("keeps a settlement correction on the reservation's day across midnight and never credits the next day", async () => {
    const dir = mkdtempSync(join(tmpdir(), "databricks-ledger-"))
    dirs.push(dir)
    let current = new Date(2026, 11, 22, 23, 59, 50)
    const store = createLedger({ path: join(dir, "spend.jsonl"), now: () => current })
    const localClock = { now: () => current.getTime(), uuid: () => "midnight-reservation" }
    const options = loadOptions({})
    const reservation = (await reserveStatement(store, localClock, options, {
      account: "midnight",
      sessionId: "s",
      warehouse,
      maxDurationMs: 10 * 60_000,
    }))!
    const reservedAtMs = current.getTime()
    const usageDate = new Date(reservedAtMs).toISOString().slice(0, 10)
    expect(reservation.reservedDbuHours).toBeCloseTo(2, 6)
    current = new Date(2026, 11, 23, 0, 0, 10)
    const measured = reconcileBillingUsage(
      [{ recordId: "mid-1", usageDate, warehouseId: "wh-small", statementId: "stmt-midnight", usageUnit: "DBU", usageQuantity: 1 }],
      { operation: "statement", account: "midnight", warehouseId: "wh-small", reservedDbuHours: reservation.reservedDbuHours, startedAtMs: reservedAtMs, endedAtMs: current.getTime(), statementId: "stmt-midnight" },
    )
    expect(measured.state).toBe("measured")
    await settleStatement(store, localClock, options, reservation, { statementId: "stmt-midnight", measured })
    const nextDay = await store.totals("midnight", "s")
    expect(nextDay.dbuHoursToday).toBe(0)
    current = new Date(2026, 11, 22, 23, 59, 59)
    const reservationDay = await store.totals("midnight", "s")
    expect(reservationDay.dbuHoursToday).toBeCloseTo(1, 6)
  })
})
