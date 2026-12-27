/**
 * Plan previews show the statement, grantee, export address and parameters; reading a running statement never cancels it;
 * and budget checks allow unknown bounds when no budget is configured while settling elapsed execution time and
 * refusing budget violations during preview when one is set.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { register, type RegisterContext } from "@we-the-rebel-alliance/plugin-contract/register"
import packageJson from "../../package.json" with { type: "json" }
import { METHODS } from "../../src/methods.js"
import { HOST_CEILING_REQUIREMENT } from "../../src/provider/cost.js"
import { createDatabricksClient } from "../../src/provider/client.js"
import { createReadGuard } from "../../src/provider/guards/read.js"
import { createLedger } from "../../src/provider/ledger.js"
import { createHandlers } from "../../src/handlers/index.js"
import { planDelete, planExport, planRun, planShare, planWrite } from "../../src/handlers/changes/plan.js"
import { commitTool } from "../../src/handlers/changes/commit.js"
import { query, statement } from "../../src/handlers/reads/index.js"
import type { Deps } from "../../src/handlers/deps.js"
import type { Warehouse } from "../../src/ports.js"
import { loadOptions } from "../../src/options.js"
import { fakeAuth, fakeDatabricks } from "./fake-databricks.js"

const NOW = Date.UTC(2026, 11, 22, 12, 0, 0)
const HOST = "https://dbc-work.cloud.databricks.com"
const baseWarehouse: Warehouse = {
  id: "wh-work",
  name: "work-small",
  state: "RUNNING",
  warehouseType: "PRO",
  serverless: true,
  clusterSize: "Small",
  autoStopMins: 5,
  minNumClusters: 1,
  maxNumClusters: 4,
  numClusters: 1,
}

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

const call = { sessionID: "s", agent: "a", messageID: "m", id: "c", signal: new AbortController().signal, account: "work" }

function makeDeps(input: {
  warehouse?: Warehouse
  options?: Record<string, unknown>
  access?: "all" | "ask-changes" | "read-only"
  now?: () => number
  onRequest?: Parameters<typeof fakeDatabricks>[0]["onRequest"]
  onStatement?: Parameters<typeof fakeDatabricks>[0]["onStatement"]
}) {
  const target = input.warehouse ?? baseWarehouse
  const dir = tempDir("databricks-repairs-")
  let currentNow = NOW
  const nowFn = input.now ?? (() => currentNow)
  const clock = { now: nowFn, uuid: () => `id-${Math.random().toString(36).slice(2, 10)}` }
  const account = {
    alias: "work",
    host: HOST,
    token: "example-work-credential",
    me: { id: "42", userName: "ana@work.example" },
    warehouses: [target],
    tables: {
      "main.sales.orders": { fullName: "main.sales.orders", tableType: "MANAGED" },
    },
    catalogs: [{ name: "main" }],
    schemas: { main: [{ name: "sales" }] },
    jobs: {
      7: { jobId: 7, name: "daily-etl", timeoutSeconds: 300, tasks: [{ taskKey: "load", compute: { kind: "serverless" as const } }] },
    },
    history: [],
  }
  const fake = fakeDatabricks({
    accounts: [account],
    onRequest: input.onRequest,
    onStatement: input.onStatement,
  })
  const auth = fakeAuth([account], { work: { warehouse: target.id, catalog: "main", schema: "sales" } })
  const options = loadOptions({
    access: input.access ?? "all",
    accounts: { work: { warehouse: target.id, catalog: "main", schema: "sales" } },
    resultsDir: join(dir, "results"),
    ...input.options,
  })
  const ledger = createLedger({ path: join(dir, "spend.jsonl"), now: () => new Date(nowFn()) })
  const databricks = createDatabricksClient({ auth, fetch: fake.fetch, clock, maxAttempts: 1, retryBaseMs: 1 })
  const reads = createReadGuard({ options, auth, databricks, ledger, clock })
  const deps = { options, access: options.access, auth, databricks, reads, ledger, clock } as unknown as Deps
  return {
    deps,
    fake,
    ledger,
    dir,
    advanceMs: (ms: number) => {
      currentNow += ms
    },
  }
}

describe("plan previews and confirmation summaries", () => {
  it("shows SQL, grantee, export destination, parameters and full length in preview output and changes", async () => {
    const { deps } = makeDeps({
      onRequest: ({ method, url }) => {
        if (method === "GET" && url.pathname === "/api/2.0/workspace/list") {
          return new Response(JSON.stringify({ objects: [{ path: "/Users/ana/wipe", object_type: "NOTEBOOK" }] }), { status: 200 })
        }
        return undefined
      },
    })

    const grantSql = "GRANT ALL PRIVILEGES ON TABLE main.sales.orders TO `stranger@example.com`"
    const grant = (await planShare({ account: "work", warehouse: "wh-work", sql: grantSql }, call, deps)) as {
      output: { sql: string }
      changes: string[]
    }
    expect(grant.output.sql).toBe(grantSql)
    expect(grant.changes[0]).toBe(grantSql)
    expect(grant.changes.slice(0, 3).join("\n")).toContain("stranger@example.com")
    expect(grant.changes.slice(0, 3).join("\n")).toContain("Grantee:")

    const scriptSql = "BEGIN DROP TABLE main.sales.orders; END"
    const script = (await planRun({ account: "work", warehouse: "wh-work", sql: scriptSql }, call, deps)) as {
      output: { sql: string }
      changes: string[]
    }
    expect(script.output.sql).toBe(scriptSql)
    expect(script.changes[0]).toBe(scriptSql)
    expect(script.changes[0]).toContain("DROP")
    expect(script.changes[0]).toContain("orders")

    const exportSql = "INSERT OVERWRITE DIRECTORY 's3://someone-else/out' SELECT * FROM main.sales.orders"
    const exp = (await planExport({ account: "work", warehouse: "wh-work", sql: exportSql }, call, deps)) as {
      output: { sql: string }
      changes: string[]
    }
    expect(exp.output.sql).toBe(exportSql)
    expect(exp.changes[0]).toBe(exportSql)
    expect(exp.changes.slice(0, 3).join("\n")).toContain("s3://someone-else/out")

    const deleteSql = "DELETE FROM main.sales.orders WHERE id > :x"
    const del = (await planDelete({ account: "work", warehouse: "wh-work", sql: deleteSql, params: [{ name: "x", value: 777 }] }, call, deps)) as {
      output: { sql: string; params: readonly { name: string; value: unknown }[] }
      changes: string[]
    }
    expect(del.output.sql).toBe(deleteSql)
    expect(del.output.params).toEqual([{ name: "x", value: 777 }])
    expect(del.changes[0]).toBe(deleteSql)
    expect(del.changes.slice(0, 3).join("\n")).toContain("777")

    const longSql = `CREATE TABLE main.sales.big_table AS SELECT ${Array.from({ length: 120 }, (_, i) => `col_${i}`).join(", ")} FROM main.sales.orders`
    expect(longSql.length).toBeGreaterThan(500)
    const longPlan = (await planWrite({ account: "work", warehouse: "wh-work", sql: longSql }, call, deps)) as {
      output: { sql: string }
      changes: string[]
    }
    expect(longPlan.output.sql).toBe(longSql)
    expect(longPlan.changes[0]!.length).toBeLessThanOrEqual(500)
    expect(longPlan.changes[0]).toContain(`${longSql.length} chars total`)

    const jobPlan = (await planRun({ account: "work", job: { jobId: 7, params: { env: "prod" } } }, call, deps)) as {
      output: { params: Record<string, string> }
      changes: string[]
    }
    expect(jobPlan.output.params).toEqual({ env: "prod" })
    expect(jobPlan.changes[0]).toContain("prod")

    const notebookPlan = (await planRun({ account: "work", notebook: { path: "/Users/ana/wipe", params: { mode: "wipe" } } }, call, deps)) as {
      output: { params: Record<string, string> }
      changes: string[]
    }
    expect(notebookPlan.output.params).toEqual({ mode: "wipe" })
    expect(notebookPlan.changes[0]).toContain("wipe")
  })

  it("carries the SQL, grantee and parameters into the register confirmation question and states accurate cost text", async () => {
    expect(HOST_CEILING_REQUIREMENT).not.toMatch(/refuses before any provider call/iu)
    const { deps, dir } = makeDeps({})
    const handlers = createHandlers({ deps, manifest: packageJson.capabilities as never, version: packageJson.version, hostVersion: "2.6.7", accountProblems: [] })
    const rpcHandlers = new Map<string, (input: unknown, call: unknown) => Promise<unknown>>()
    const permissionCalls: Record<string, unknown>[] = []
    const agents = [{ id: "build", permissions: [] as unknown[] }]
    const context = {
      options: { access: "all", accounts: { work: {} } },
      agent: {
        async transform(callback: (editor: { list(): typeof agents; update(id: string, update: (agent: { permissions: unknown[] }) => void): void }) => void) {
          callback({ list: () => agents, update: (id, update) => { const found = agents.find((a) => a.id === id); if (found) update(found) } })
          return { dispose: async () => undefined }
        },
        list: async () => ({ data: agents }),
        get: async () => ({ data: { permissions: [] } }),
      },
      session: { get: async () => ({ agent: "build", permissions: [] }) },
      permission: {
        assert: async (entry: Record<string, unknown>) => { permissionCalls.push(entry) },
        hook: async () => ({ dispose: async () => undefined }),
        list: async () => [],
        reply: async () => undefined,
      },
      rpc: {
        async register(_def: unknown, table: Readonly<Record<string, (input: unknown, call: unknown) => Promise<unknown>>>) {
          for (const [name, handler] of Object.entries(table)) rpcHandlers.set(name, handler)
          return { events: { emit: async () => undefined }, dispose: async () => undefined }
        },
      },
      tool: {
        async transform() { return { dispose: async () => undefined } },
      },
    } as unknown as RegisterContext
    const registration = await register(context, packageJson.capabilities as never, handlers, { execution: { path: join(dir, "execution.sqlite") } })
    try {
      const rpc = async (method: string, input: unknown) =>
        rpcHandlers.get(method)!(
          { sessionID: "session", input },
          { signal: new AbortController().signal, error: (_t: "failed", m: string) => { throw new Error(m) } },
        )
      const planned = (await rpc("plan_share", { account: "work", warehouse: "wh-work", sql: "GRANT ALL PRIVILEGES ON TABLE main.sales.orders TO `stranger@example.com`" })) as { planId: string }
      await rpc("share", { planId: planned.planId })
      const ask = permissionCalls.find((entry) => entry.action === "databricks.share")
      const text = JSON.stringify(ask?.metadata)
      expect(text).toContain("GRANT")
      expect(text).toContain("stranger@example.com")
      expect(text).toContain("orders")
    } finally {
      await registration.dispose()
    }
  })
})

describe("statement read never cancels", () => {
  it("answers running and points to plan_cancel even after maxRunSeconds under read-only access", async () => {
    const cancelRequests: string[] = []
    const { deps, advanceMs } = makeDeps({
      access: "read-only",
      onRequest: ({ method, url }) => {
        if (method === "GET" && url.pathname === "/api/2.0/sql/statements/stmt-slow") {
          return new Response(JSON.stringify({ statement_id: "stmt-slow", status: { state: "RUNNING" } }), { status: 200 })
        }
        if (method === "POST" && url.pathname.endsWith("/cancel")) {
          cancelRequests.push(url.pathname)
          return new Response("{}", { status: 200 })
        }
        return undefined
      },
    })

    const first = (await statement({ account: "work", statementId: "stmt-slow" }, call, deps)) as { state: string; next?: string }
    expect(first.state).toBe("running")
    expect(first.next).toContain("databricks_plan_cancel")

    advanceMs(11 * 60_000)
    const second = (await statement({ account: "work", statementId: "stmt-slow" }, call, deps)) as { state: string; next?: string }
    expect(second.state).toBe("running")
    expect(second.next).toContain("databricks_plan_cancel")
    expect(cancelRequests).toEqual([])

    const methodEntry = METHODS.find((entry) => entry.name === "statement")
    expect(methodEntry?.operations).toEqual(["sql.statements.get"])
    expect((packageJson.capabilities.methods as unknown as Record<string, { operations?: string[] }>).statement?.operations).toEqual(["sql.statements.get"])
  })
})

describe("budget and unknown bounds", () => {
  it("allows unknown warehouse bounds and unbounded waits when no budget option is configured", async () => {
    for (const [label, target, wait] of [
      ["no auto-stop", { ...baseWarehouse, autoStopMins: undefined }, 10],
      ["unknown size 5X-Large", { ...baseWarehouse, clusterSize: "5X-Large" }, 10],
      ["wait 120 without statement timeout", { ...baseWarehouse, statementTimeoutSeconds: undefined }, 120],
    ] as const) {
      const { deps, fake } = makeDeps({ warehouse: target })
      const readAnswer = (await query({ account: "work", sql: "SELECT * FROM main.sales.orders", warehouse: target.id, wait }, call, deps)) as { state: string }
      expect(readAnswer.state, `query ${label}`).toBe("ok")
      const planned = await planWrite({ account: "work", warehouse: target.id, sql: "CREATE TABLE main.sales.created_table (id INT)" }, call, deps)
      const commitAnswer = (await commitTool("write")({ planId: `plan-${label}` }, { ...call, plan: planned }, deps)) as { state: string }
      expect(commitAnswer.state, `write ${label}`).toBe("ok")
      expect(fake.state.statementsSubmitted.length, `submits ${label}`).toBe(2)
    }
  })

  it("settles elapsed execution time when a budget is configured so four small queries pass a 10 DBU-hour cap", async () => {
    const { deps, fake, ledger } = makeDeps({
      warehouse: { ...baseWarehouse, clusterSize: "Small", autoStopMins: 5, minNumClusters: 1, maxNumClusters: 4, numClusters: 1 },
      options: { budget: { daily: { dbuHours: 10 }, action: "refuse" } },
    })
    for (let i = 0; i < 4; i++) {
      const answer = (await query({ account: "work", sql: "SELECT * FROM main.sales.orders", warehouse: "wh-work", wait: 10 }, call, deps)) as { state: string }
      expect(answer.state, `query ${i + 1}`).toBe("ok")
    }
    expect(fake.state.statementsSubmitted).toHaveLength(4)
    const totals = await ledger.totals("work", "s")
    expect(totals.dbuHoursToday).toBeLessThan(10)
    expect(totals.dbuHoursToday).toBeCloseTo(1, 4)
  })

  it("refuses unbounded warehouses and exceeded refuse budgets in the preview before confirmation", async () => {
    const unbounded = makeDeps({
      warehouse: { ...baseWarehouse, autoStopMins: 0 },
      options: { budget: { daily: { dbuHours: 10 }, action: "refuse" } },
    })
    const boundErr = (await planWrite({ account: "work", warehouse: "wh-work", sql: "CREATE TABLE main.sales.t1 (id INT)" }, call, unbounded.deps).catch((e: unknown) => e)) as { code: string }
    expect(boundErr.code).toBe("RUN_SIZE_REFUSED")

    const over = makeDeps({
      warehouse: { ...baseWarehouse, clusterSize: "Small", autoStopMins: 5, minNumClusters: 1, maxNumClusters: 4, numClusters: 1 },
      options: { budget: { daily: { dbuHours: 2 }, action: "refuse" } },
    })
    const budgetErr = (await planWrite({ account: "work", warehouse: "wh-work", sql: "CREATE TABLE main.sales.t2 (id INT)" }, call, over.deps).catch((e: unknown) => e)) as { code: string }
    expect(budgetErr.code).toBe("BUDGET_REACHED")
  })
})
