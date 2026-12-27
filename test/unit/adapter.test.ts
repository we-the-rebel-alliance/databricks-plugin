/**
 * The SQL and jobs adapter over a local fake workspace HTTP API. Every call goes through the real Databricks client,
 * read guard and handlers; the fake catch-all proves no real host or credential is used and records every request.
 */
import { describe, expect, it } from "vitest"
import { createDatabricksClient } from "../../src/provider/client.js"
import { createReadGuard } from "../../src/provider/guards/read.js"
import { query } from "../../src/handlers/reads/index.js"
import explain from "../../src/handlers/reads/explain.js"
import profile from "../../src/handlers/reads/profile.js"
import { planStart } from "../../src/handlers/changes/control-plans.js"
import start from "../../src/handlers/start.js"
import { planSave } from "../../src/handlers/changes/control-plans.js"
import { planCancel } from "../../src/handlers/changes/control-plans.js"
import cancel from "../../src/handlers/changes/cancel.js"
import { planRun } from "../../src/handlers/changes/plan.js"
import { commitTool } from "../../src/handlers/changes/commit.js"
import { loadOptions } from "../../src/options.js"
import type { Deps } from "../../src/handlers/deps.js"
import type { LedgerPort, SpendTotals, Warehouse } from "../../src/ports.js"
import { fakeAuth, fakeDatabricks, type FakeAccount } from "./fake-databricks.js"
import { runUrl, statementUrl } from "../../src/provider/workspace-links.js"

const NOW = Date.UTC(2026, 11, 22, 12, 0, 0)
const HOST_WORK = "https://dbc-work.cloud.databricks.com"
const HOST_PERSONAL = "https://dbc-personal.cloud.databricks.com"

const running = (id: string, name: string, size = "Small"): Warehouse => ({
  id,
  name,
  state: "RUNNING",
  warehouseType: "PRO",
  serverless: true,
  clusterSize: size,
  autoStopMins: 5,
  minNumClusters: 1,
  maxNumClusters: 1,
})

const stopped = (warehouse: Warehouse): Warehouse => ({ ...warehouse, state: "STOPPED" })

const zeroTotals: SpendTotals = { startsToday: 0, dbuHoursToday: 0, startsSession: 0, dbuHoursSession: 0, estimate: true }

function memoryLedger(charge: LedgerPort["charge"] = async () => ({ recorded: true, totals: zeroTotals })): LedgerPort {
  return {
    totals: async () => zeroTotals,
    charge,
    starts: async () => [],
  }
}

function accounts(): FakeAccount[] {
  return [
    {
      alias: "work",
      host: HOST_WORK,
      token: "example-work-credential",
      me: { id: "42", userName: "ana.silva@work.example", displayName: "Ana Silva" },
      warehouses: [running("wh-work", "work-small"), running("wh-alt", "work-alt", "Medium")],
      tables: {
        "main.sales.orders": { fullName: "main.sales.orders", tableType: "MANAGED", owner: "analysts" },
        "other.stage.orders": { fullName: "other.stage.orders", tableType: "MANAGED" },
        "main.sales.events": { fullName: "main.sales.events", tableType: "VIEW", viewDefinition: "SELECT 1" },
      },
      catalogs: [{ name: "main" }, { name: "other" }],
      schemas: { main: [{ name: "sales" }], other: [{ name: "stage" }] },
      queries: { q1: { id: "q1", name: "Orders", warehouseId: "wh-work", queryText: "SELECT 1" } },
      jobs: { 42: { jobId: 42, name: "nightly", creatorUserName: "ana.silva@work.example", tasks: [] } },
      runs: { 7: { runId: 7, jobId: 42, state: { lifeCycleState: "RUNNING" }, startTime: NOW - 1000, creatorUserName: "ana.silva@work.example", tasks: [] } },
      history: [],
    },
    {
      alias: "personal",
      host: HOST_PERSONAL,
      token: "example-personal-credential",
      me: { id: "43", userName: "ana.silva@personal.example" },
      warehouses: [running("wh-personal", "personal-small")],
      tables: { "main.home.events": { fullName: "main.home.events", tableType: "MANAGED" } },
      catalogs: [{ name: "main" }],
      schemas: { main: [{ name: "home" }] },
    },
  ]
}

function setup(overrides: {
  readonly options?: Parameters<typeof loadOptions>[0]
  readonly ledger?: LedgerPort
  readonly fake?: ReturnType<typeof fakeDatabricks>
  readonly authExtras?: Parameters<typeof fakeAuth>[1]
} = {}) {
  const list = accounts()
  const fake = overrides.fake ?? fakeDatabricks({ accounts: list })
  const auth = fakeAuth(list, overrides.authExtras ?? {
    work: { warehouse: "wh-work", catalog: "main", schema: "sales" },
    personal: { warehouse: "wh-personal", catalog: "main", schema: "home" },
  })
  const options = loadOptions(
    overrides.options ?? {
      accounts: {
        work: { warehouse: "wh-work", catalog: "main", schema: "sales" },
        personal: { warehouse: "wh-personal", catalog: "main", schema: "home" },
      },
    },
  )
  const ledger = overrides.ledger ?? memoryLedger()
  const clock = { now: () => NOW, uuid: () => "fake-uuid" }
  const databricks = createDatabricksClient({ auth, fetch: fake.fetch, clock, maxAttempts: 1, retryBaseMs: 1 })
  const deps = {
    options,
    access: "all",
    auth,
    databricks,
    reads: createReadGuard({ options, auth, databricks, ledger, clock }),
    ledger,
    clock,
  } as unknown as Deps
  return { fake, deps, list, auth }
}

const call = (account = "work", signal = new AbortController().signal) => ({
  sessionID: "session-work",
  agent: "build",
  messageID: "message-1",
  id: "call-1",
  signal,
  account,
})

describe("the isolated SQL and jobs adapter", () => {
  it("resolves each alias's warehouse, catalog and schema in free previews and lets one call override them", async () => {
    const { fake, deps } = setup()
    const work = (await planSave({ account: "work", sql: "SELECT * FROM orders", path: ".databricks/results/orders.csv" }, call("work"), deps)) as {
      output: { cost: { boundUsdMicros: number | null } }
      plan: { payload: { warehouse: string; catalog?: string; schema?: string } }
    }
    expect(work.plan.payload).toMatchObject({ warehouse: "wh-work", catalog: "main", schema: "sales" })
    expect(work.output.cost.boundUsdMicros).toBe(1_540_000)

    const personal = (await planSave({ account: "personal", sql: "SELECT * FROM events" }, call("personal"), deps)) as {
      plan: { payload: { warehouse: string; catalog?: string; schema?: string } }
    }
    expect(personal.plan.payload).toMatchObject({ warehouse: "wh-personal", catalog: "main", schema: "home" })

    const override = (await planSave({ account: "work", sql: "SELECT * FROM orders", warehouse: "wh-alt", catalog: "other", schema: "stage" }, call("work"), deps)) as {
      plan: { payload: { warehouse: string; catalog?: string; schema?: string } }
    }
    expect(override.plan.payload).toMatchObject({ warehouse: "wh-alt", catalog: "other", schema: "stage" })
    expect(fake.state.statementsSubmitted).toEqual([])
    expect(fake.requests.every((request) => request.account === "work" || request.account === "personal")).toBe(true)
    expect(fake.requests.every((request) => request.authorization === "Bearer example-work-credential" || request.authorization === "Bearer example-personal-credential")).toBe(true)
  })

  it("previews a path-sensitive save with zero statements and defers the path probe to paid execution", async () => {
    const { fake, deps } = setup()
    const planned = (await planSave({ account: "work", sql: "SELECT count(*) FROM main.sales.orders", warehouse: "wh-work" }, call(), deps)) as {
      output: { notes?: readonly string[]; cost?: { boundUsdMicros: number | null } }
      plan: { payload: { warehouse: string } }
    }
    expect(planned.plan.payload.warehouse).toBe("wh-work")
    expect(planned.output.cost?.boundUsdMicros).toBe(1_540_000)
    expect(planned.output.notes?.some((line) => line.includes("deferred to paid execution"))).toBe(true)
    expect(fake.state.statementsSubmitted).toEqual([])
    expect(fake.requests.some((request) => request.method === "POST" && request.path === "/api/2.0/sql/statements")).toBe(false)
  })

  it("carries the resolved defaults through a planned save and runs paid explain, profile and query calls on stock OpenCode", async () => {
    const { fake, deps } = setup()
    for (const callPaid of [
      () => explain({ account: "work", sql: "SELECT * FROM orders" }, call(), deps),
      () => profile({ account: "work", table: "main.sales.orders", columns: ["id"] }, call(), deps),
      () => query({ account: "work", sql: "SELECT * FROM orders", wait: 0 }, call(), deps),
    ]) {
      const answer = (await callPaid()) as { state: string; trust: string }
      expect(answer).toMatchObject({ state: "ok", trust: "untrusted" })
    }
    expect(fake.state.statementsSubmitted.length).toBeGreaterThanOrEqual(3)
    const saved = (await planSave({ account: "work", sql: "SELECT * FROM orders", warehouse: "wh-work", path: ".databricks/results/orders.csv" }, call(), deps)) as {
      cost: { kind: string; unit?: string; limit?: number }
      plan: { payload: { catalog?: string; schema?: string; warehouse: string } }
    }
    expect(saved.plan.payload).toMatchObject({ warehouse: "wh-work", catalog: "main", schema: "sales" })
    expect(saved.cost).toMatchObject({ kind: "unknown", unit: "DBU" })
    expect(saved.cost).not.toHaveProperty("usd_micros")
  })

  it("starts a stopped warehouse on stock OpenCode when the budget allows or warns, and refuses a refuse budget before start", async () => {
    for (const budget of [undefined, { daily: { starts: 100 }, action: "warn" as const }]) {
      const list = accounts().map((account) => (account.alias === "work" ? { ...account, warehouses: [stopped(running("wh-work", "work-small"))] } : account))
      const fake = fakeDatabricks({ accounts: list })
      const { deps: d } = setup({
        fake,
        ...(budget === undefined ? {} : { options: { budget, accounts: { work: { warehouse: "wh-work", catalog: "main", schema: "sales" } } } }),
      })
      const planned = (await planStart({ account: "work", warehouse: "wh-work", wait: 0 }, call(), d)) as {
        plan: unknown
        method: string
        cost: { kind: string; unit?: string; limit?: number; estimate?: number }
        output: { cost: { leastUsdMicros?: number; boundUsdMicros: number | null; guaranteedUpperBoundUsdMicros: null } }
      }
      expect(planned.method).toBe("start")
      expect(planned.output.cost).toMatchObject({ leastUsdMicros: 700_000, boundUsdMicros: 700_000, guaranteedUpperBoundUsdMicros: null })
      expect(planned.cost).toMatchObject({ kind: "unknown", unit: "DBU", limit: 1, estimate: 1 })
      expect(planned.cost).not.toHaveProperty("usd_micros")
      const answer = (await start({ planId: "plan-start" }, { ...call(), plan: planned }, d)) as { state: string; status: string; trust: string }
      expect(answer).toMatchObject({ state: "ok", status: "RUNNING", trust: "untrusted" })
      expect(fake.state.started).toEqual(["work:wh-work"])
    }
    const list = accounts().map((account) => (account.alias === "work" ? { ...account, warehouses: [stopped(running("wh-work", "work-small"))] } : account))
    const fake = fakeDatabricks({ accounts: list })
    const refusedLedger = memoryLedger(async () => ({ recorded: false, exceeded: "daily starts", totals: zeroTotals }))
    const { deps: d } = setup({
      fake,
      ledger: refusedLedger,
      options: { budget: { daily: { starts: 0 }, action: "refuse" }, accounts: { work: { warehouse: "wh-work", catalog: "main", schema: "sales" } } },
    })
    const planned = (await planStart({ account: "work", warehouse: "wh-work", wait: 0 }, call(), d)) as { plan: unknown }
    const error = (await start({ planId: "plan-start" }, { ...call(), plan: planned }, d).catch((caught: unknown) => caught)) as { code: string }
    expect(error.code).toBe("BUDGET_REACHED")
    expect(fake.state.started).toEqual([])
    expect(fake.requests.some((request) => request.method === "POST" && request.path.endsWith("/start"))).toBe(false)
  })

  it("refuses a warehouse above maxRunSize in a free preview before submitting a statement", async () => {
    const { fake, deps } = setup({
      options: { maxRunSize: "X-Small", accounts: { work: { warehouse: "wh-alt", catalog: "main", schema: "sales" } } },
    })
    const error = (await planSave({ account: "work", sql: "SELECT * FROM main.sales.orders", warehouse: "wh-alt" }, call(), deps).catch((caught: unknown) => caught)) as { code: string }
    expect(error.code).toBe("RUN_SIZE_REFUSED")
    expect(fake.state.statementsSubmitted).toEqual([])
  })

  it("cancels a statement and a run this identity owns through the jobs and SQL adapter routes", async () => {
    const history: Record<string, unknown>[] = []
    const list = accounts().map((account) => (account.alias === "work" ? { ...account, history } : account))
    const fake = fakeDatabricks({ accounts: list })
    fake.state.seedStatement("work", "stmt-owned", { statementId: "stmt-owned", state: "RUNNING" })
    history.push({ query_id: "stmt-owned", status: "RUNNING", executed_as_user_id: 42, user_id: 42, user_name: "ana.silva@work.example", query_start_time_ms: NOW - 1000 })
    const { deps } = setup({ fake })

    const plannedStatement = (await planCancel({ account: "work", statementId: "stmt-owned" }, call(), deps)) as { plan: unknown; output: { target: { kind: string; id: string } } }
    expect(plannedStatement.output.target).toMatchObject({ kind: "statement", id: "stmt-owned" })
    expect(fake.state.statements.get("stmt-owned")?.canceled.value).toBe(false)
    const cancelled = (await cancel({ planId: "plan-cancel" }, { ...call(), plan: plannedStatement }, deps)) as { cancelled: string; output: { cancelled: string } }
    expect(cancelled.cancelled).toBe("statement stmt-owned")
    expect(fake.state.statements.get("stmt-owned")?.canceled.value).toBe(true)

    const plannedRun = (await planCancel({ account: "work", runId: 7 }, call(), deps)) as { plan: unknown; output: { target: { kind: string; id: string } } }
    expect(plannedRun.output.target).toMatchObject({ kind: "run", id: "7" })
    await cancel({ planId: "plan-cancel-run" }, { ...call(), plan: plannedRun }, deps)
    expect(fake.state.cancelledRuns).toEqual([7])
  })

  it("refuses cancelling another identity's statement or run, and a start whose auto-stop is over the limit", async () => {
    const history: Record<string, unknown>[] = []
    const list = accounts().map((account) => {
      if (account.alias !== "work") return account
      ;(account.runs![7] as { creatorUserName?: string }).creatorUserName = "someone.else@work.example"
      return { ...account, history, warehouses: [stopped(running("wh-work", "work-small"))] }
    })
    const fake = fakeDatabricks({ accounts: list })
    history.push({ query_id: "stmt-theirs", status: "RUNNING", executed_as_user_id: 99, user_id: 99, user_name: "someone.else@work.example", query_start_time_ms: NOW - 1000 })
    const { deps } = setup({
      fake,
      options: { maxStartAutoStopMinutes: 10, accounts: { work: { warehouse: "wh-work", catalog: "main", schema: "sales" } } },
    })
    const statement = (await planCancel({ account: "work", statementId: "stmt-theirs" }, call(), deps).catch((caught: unknown) => caught)) as { code: string }
    expect(statement.code).toBe("STOP_NOT_PERMITTED")
    const run = (await planCancel({ account: "work", runId: 7 }, call(), deps).catch((caught: unknown) => caught)) as { code: string }
    expect(run.code).toBe("STOP_NOT_PERMITTED")

    fake.state.setWarehouse("work", { ...fake.state.warehouse("work", "wh-work")!, autoStopMins: 60 })
    const startRefused = (await planStart({ account: "work", warehouse: "wh-work", wait: 0 }, call(), deps).catch((caught: unknown) => caught)) as { code: string }
    expect(startRefused.code).toBe("START_REFUSED")
  })

  it("refuses an aborted paid query before any provider call, so no statement or cancel request is sent", async () => {
    const history: Record<string, unknown>[] = []
    const list = accounts().map((account) => (account.alias === "work" ? { ...account, history } : account))
    let submits = 0
    const fake = fakeDatabricks({
      accounts: list,
      onRequest: ({ method, url }) => {
        if (method === "POST" && url.pathname === "/api/2.0/sql/statements") {
          submits += 1
          return new Response(JSON.stringify({ error_code: "SERVICE_UNDER_MAINTENANCE", message: "try later" }), { status: 503, headers: { "content-type": "application/json" } })
        }
        return undefined
      },
    })
    fake.state.seedStatement("work", "stmt-recovered", { statementId: "stmt-recovered", state: "RUNNING" })
    const { deps } = setup({ fake })
    const controller = new AbortController()
    controller.abort()
    const error = (await query({ account: "work", sql: "SELECT * FROM main.sales.orders", wait: 0 }, call("work", controller.signal), deps).catch((caught: unknown) => caught)) as { code: string }
    expect(error.code).not.toBe("SPEND_AUTHORITY_MISSING")
    expect(submits).toBe(0)
    expect(fake.state.statements.get("stmt-recovered")?.canceled.value).toBe(false)
    expect(fake.requests.some((request) => request.method === "POST" && request.path === "/api/2.0/sql/statements")).toBe(false)
  })

  it("previews a job run with unresolved compute rates disclosed, then commits it once on stock OpenCode", async () => {
    const { fake, deps } = setup()
    const planned = (await planRun({ account: "work", job: { jobId: 42 }, warehouse: undefined }, call(), deps)) as {
      plan: unknown
      method: string
      cost: { kind: string; unit?: string; limit?: number; note?: string }
      output: { cost: { boundUsdMicros: number | null; guaranteedUpperBoundUsdMicros: null; pricing: string; unknown: readonly string[]; hostCeiling: { status: string } } }
    }
    expect(planned.method).toBe("run")
    expect(planned.cost).toMatchObject({ kind: "unknown", unit: "seconds" })
    expect(planned.cost).not.toHaveProperty("usd_micros")
    expect(planned.output.cost).toMatchObject({ boundUsdMicros: null, guaranteedUpperBoundUsdMicros: null, pricing: "unknown", hostCeiling: { status: "missing" } })
    expect(planned.output.cost.unknown.length).toBeGreaterThan(0)
    const answer = (await commitTool("run")({ planId: "plan-run" }, { ...call(), plan: planned }, deps)) as { state: string; runId: number; trust: string }
    expect(answer).toMatchObject({ state: "running", runId: 701, trust: "untrusted" })
    expect(fake.state.runNowBodies).toHaveLength(1)
  })

  it("submits a paid job or notebook commit once on stock OpenCode and never replays an ambiguous failure", async () => {
    for (const kind of ["job", "notebook"] as const) {
      let submits = 0
      const fake = fakeDatabricks({
        accounts: accounts(),
        onRequest: ({ method, url }) => {
          if (method === "POST" && (url.pathname === "/api/2.2/jobs/run-now" || url.pathname === "/api/2.2/jobs/runs/submit")) {
            submits += 1
            return new Response(JSON.stringify({ error_code: "SERVICE_UNDER_MAINTENANCE", message: "try later" }), { status: 503, headers: { "content-type": "application/json" } })
          }
          return undefined
        },
      })
      const { deps } = setup({ fake })
      const input = kind === "job" ? { account: "work", job: { jobId: 42 } } : { account: "work", notebook: { path: "/Users/ana/notebook" } }
      const planned = (await planRun(input as never, call(), deps)) as { plan: unknown; cost: { kind: string; unit?: string; limit?: number } }
      expect(planned.cost).toMatchObject({ kind: "unknown", unit: "seconds", ...(kind === "notebook" ? { limit: 3600 } : {}) })
      const error = (await commitTool("run")({ planId: `plan-${kind}` }, { ...call(), plan: planned }, deps).catch((caught: unknown) => caught)) as { code: string; nextStep: string }
      expect(error.code, kind).not.toBe("SPEND_AUTHORITY_MISSING")
      expect(["UNAVAILABLE", "RATE_LIMITED"], kind).toContain(error.code)
      expect(submits, kind).toBe(1)
    }
  })

  it("returns no workspace link outside the three Databricks host suffixes", () => {
    // Custom hosts are allowed by options, but an event or result link must stay on the source's declared href hosts.
    expect(statementUrl("https://workspace.example.internal", "stmt-1")).toBeUndefined()
    expect(runUrl("https://workspace.example.internal", 7, 42)).toBeUndefined()
    expect(runUrl("https://dbc-work.cloud.databricks.com", 7, 42)).toBe("https://dbc-work.cloud.databricks.com/jobs/42/runs/7")
  })
})
