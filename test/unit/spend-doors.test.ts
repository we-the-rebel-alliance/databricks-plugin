/**
 * The production doors: the real register and handler table over the real Databricks client and a local fake workspace
 * HTTP API. On stock OpenCode paid tool and RPC calls run after the contract's forced confirmation with an unknown-price
 * cost, free metadata and previews still work, and configured limits still refuse before dispatch.
 */
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { register, type RegisterContext } from "@we-the-rebel-alliance/plugin-contract/register"
import packageJson from "../../package.json" with { type: "json" }
import { createDatabricksClient } from "../../src/provider/client.js"
import { createReadGuard } from "../../src/provider/guards/read.js"
import { createLedger } from "../../src/provider/ledger.js"
import { createHandlers } from "../../src/handlers/index.js"
import type { Deps } from "../../src/handlers/deps.js"
import { loadOptions } from "../../src/options.js"
import type { Warehouse } from "../../src/ports.js"
import { fakeAuth, fakeDatabricks } from "./fake-databricks.js"

const NOW = Date.UTC(2026, 11, 22, 12, 0, 0)
const HOST = "https://dbc-work.cloud.databricks.com"
const warehouse: Warehouse = {
  id: "wh-work",
  name: "work-small",
  state: "RUNNING",
  warehouseType: "PRO",
  serverless: true,
  clusterSize: "Small",
  autoStopMins: 5,
  minNumClusters: 1,
  maxNumClusters: 4,
}
const dir = mkdtempSync(join(tmpdir(), "databricks-doors-"))
process.on("exit", () => rmSync(dir, { recursive: true, force: true }))

interface RpcResult {
  readonly ok: boolean
  readonly output?: unknown
  readonly code?: string
  readonly message?: string
}

async function setup(access: "all" | "ask-changes" | "read-only" = "all") {
  const account = {
    alias: "work",
    host: HOST,
    token: "example-work-credential",
    me: { id: "42", userName: "ana@work.example" },
    warehouses: [warehouse],
    tables: {
      "main.sales.orders": { fullName: "main.sales.orders", tableType: "MANAGED" },
      "system.access.table_lineage": { fullName: "system.access.table_lineage", tableType: "MANAGED" },
    },
    catalogs: [{ name: "main" }, { name: "system" }],
    schemas: { main: [{ name: "sales" }], system: [{ name: "access" }] },
    queries: { q1: { id: "q1", name: "Orders", warehouseId: "wh-work", queryText: "SELECT 1" } },
    history: [],
  }
  const fake = fakeDatabricks({ accounts: [account] })
  const auth = fakeAuth([account], { work: { warehouse: "wh-work", catalog: "main", schema: "sales" } })
  const options = loadOptions({ access, maxSavedReadsPerDay: 10, maxRunSize: "Small", accounts: { work: { warehouse: "wh-work", catalog: "main", schema: "sales" } }, resultsDir: join(dir, "results") })
  const clock = { now: () => NOW, uuid: () => "fake-uuid" }
  const ledger = createLedger({ path: join(dir, "spend.jsonl"), now: () => new Date(NOW) })
  const databricks = createDatabricksClient({ auth, fetch: fake.fetch, clock, maxAttempts: 1, retryBaseMs: 1 })
  const deps = {
    options,
    access: options.access,
    auth,
    databricks,
    reads: createReadGuard({ options, auth, databricks, ledger, clock }),
    ledger,
    clock,
  } as unknown as Deps
  const handlers = createHandlers({ deps, manifest: packageJson.capabilities as never, version: packageJson.version, hostVersion: "2.6.7", accountProblems: [] })
  const rpcHandlers = new Map<string, (input: unknown, call: unknown) => Promise<unknown>>()
  const permissionCalls: Record<string, unknown>[] = []
  const tools = new Map<string, { name: string; options: { permission: string }; execute(input: unknown, context: unknown): Promise<{ output: unknown; content: string }> }>()
  const agents = [{ id: "build", permissions: [] as { action: string; resource: string; effect: "allow" | "deny" | "ask" }[] }]
  const context = {
    options: { access, maxSavedReadsPerDay: 10, maxRunSize: "Small", accounts: { work: {} } },
    agent: {
      async transform(callback: (editor: { list(): typeof agents; update(id: string, update: (agent: { permissions: unknown[] }) => void): void }) => void) {
        callback({
          list: () => agents,
          update: (id, update) => {
            const agent = agents.find((entry) => entry.id === id)
            if (agent !== undefined) update(agent as unknown as { permissions: unknown[] })
          },
        })
        return { dispose: async () => undefined }
      },
      list: async () => ({ data: agents }),
      get: async () => ({ data: { permissions: [] } }),
    },
    session: { get: async () => ({ agent: "build", permissions: [] }) },
    permission: {
      assert: async (input: Record<string, unknown>) => {
        permissionCalls.push(input)
      },
      hook: async () => ({ dispose: async () => undefined }),
      list: async () => [],
      reply: async () => undefined,
    },
    rpc: {
      async register(_definition: unknown, table: Readonly<Record<string, (input: unknown, call: unknown) => Promise<unknown>>>) {
        for (const [name, handler] of Object.entries(table)) rpcHandlers.set(name, handler)
        return { events: { emit: async () => undefined }, dispose: async () => undefined }
      },
    },
    tool: {
      async transform(callback: (editor: { namespace(entry: unknown): void; add(tool: unknown): void; list(): unknown[]; update(): void }) => void) {
        callback({ namespace: () => undefined, add: (tool) => tools.set((tool as { options: { permission: string } }).options.permission, tool as never), list: () => [], update: () => undefined })
        return { dispose: async () => undefined }
      },
    },
  } as unknown as RegisterContext
  const registration = await register(context, packageJson.capabilities as never, handlers, { execution: { path: join(dir, "execution.sqlite") } })
  const rpc = async (method: string, input: unknown): Promise<RpcResult> => {
    const handler = rpcHandlers.get(method)
    if (handler === undefined) return { ok: false, code: "UNAVAILABLE", message: `no handler ${method}` }
    try {
      const output = await handler(
        { sessionID: "session", input },
        {
          signal: new AbortController().signal,
          error: (_type: "failed", message: string, data: Record<string, unknown>) => {
            const error = new Error(message) as Error & { data?: unknown }
            error.data = data
            throw error
          },
        },
      )
      return { ok: true, output }
    } catch (error) {
      const held = error as { message?: string; data?: { code?: string } }
      return { ok: false, code: held.data?.code ?? /^([A-Z][A-Z0-9_]+):/u.exec(held.message ?? "")?.[1] ?? "UNAVAILABLE", message: held.message ?? String(error) }
    }
  }
  const tool = async (permission: string, input: Record<string, unknown>): Promise<RpcResult> => {
    const registration = tools.get(permission)
    if (registration === undefined) return { ok: false, code: "UNAVAILABLE", message: `no tool ${permission}` }
    try {
      const result = await registration.execute(input, {
        sessionID: "session",
        agent: "build",
        messageID: "message-1",
        id: "call-1",
        signal: new AbortController().signal,
        progress: async () => undefined,
      })
      return { ok: true, output: result.output }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { ok: false, code: /^([A-Z][A-Z0-9_]+):/u.exec(message)?.[1] ?? "UNAVAILABLE", message }
    }
  }
  return { fake, rpc, tool, permissionCalls, close: () => registration.dispose(), agents }
}

describe("the production doors and the paid gate", () => {
  it("allows paid tool and RPC calls by default on stock OpenCode, records permission metadata, and keeps previews free", async () => {
    const { fake, rpc, tool, permissionCalls, close } = await setup()
    try {
      const q1Hash = createHash("sha256").update("SELECT 1").digest("hex")
      const paidCalls = [
        () => rpc("query", { account: "work", sql: "SELECT * FROM main.sales.orders", wait: 0 }),
        () => rpc("explain", { account: "work", sql: "SELECT * FROM main.sales.orders" }),
        () => rpc("profile", { account: "work", table: "main.sales.orders", columns: ["id"] }),
        () => rpc("table", { account: "work", name: "main.sales.orders", sample: 1 }),
        () => rpc("table", { account: "work", name: "main.sales.orders", lineage: true }),
        () => rpc("saved_read", { account: "work", scope: { queries: [`q1#${q1Hash}`] } }),
        () => tool("databricks.query", { account: "work", sql: "SELECT * FROM main.sales.orders", wait: 0 }),
        () => tool("databricks.saved_read", { account: "work", scope: { queries: [`q1#${q1Hash}`] } }),
      ]
      for (const callPaid of paidCalls) {
        const result = await callPaid()
        expect(result.ok, result.message).toBe(true)
      }
      const submittedAfterPaid = fake.state.statementsSubmitted.length
      expect(submittedAfterPaid, "each paid read ran its statement").toBeGreaterThanOrEqual(6)

      const paidReads = permissionCalls.filter((entry) => entry.action === "databricks.query" && (entry.source as { type?: string } | undefined)?.type === "tool")
      expect(paidReads.length).toBeGreaterThanOrEqual(2)
      for (const paidRead of paidReads) {
        expect(paidRead.metadata).toHaveProperty("input")
        expect(paidRead.metadata).not.toHaveProperty("required")
        expect(JSON.stringify(paidRead.metadata)).toContain("sql")
      }
      expect(paidReads.some((entry) => "save" in entry)).toBe(true)

      const free = await tool("databricks.warehouses", { account: "work" })
      expect(free.ok, free.message).toBe(true)
      expect(free.output).toMatchObject({ state: "ok", trust: "untrusted" })
      const catalog = await rpc("catalog", { account: "work", catalog: "main", schema: "sales" })
      expect(catalog.ok, catalog.message).toBe(true)
      const preview = (await rpc("plan_write", { account: "work", sql: "CREATE TABLE main.sales.new_orders (id INT)", warehouse: "wh-work" })) as RpcResult
      expect(preview.ok, preview.message).toBe(true)
      const planned = preview.output as { planId: string; cost: { kind: string; unit?: string; limit?: number; note?: string; usd_micros?: number }; output: { cost: { boundUsdMicros: number; hostCeiling: { status: string } } } }
      expect(planned.cost).toMatchObject({ kind: "unknown", unit: "DBU" })
      expect(planned.cost.limit).toBeGreaterThan(0)
      expect(planned.cost.note?.length).toBeGreaterThan(0)
      expect(planned.cost).not.toHaveProperty("usd_micros")
      expect(planned.output.cost).toMatchObject({ boundUsdMicros: 2_800_000, hostCeiling: { status: "missing" } })

      const savePreview = await rpc("plan_save", { account: "work", sql: "SELECT count(*) FROM main.sales.orders", warehouse: "wh-work" })
      expect(savePreview.ok, savePreview.message).toBe(true)
      const savePlanned = savePreview.output as { cost: { kind: string; unit?: string; limit?: number } }
      expect(savePlanned.cost).toMatchObject({ kind: "unknown", unit: "DBU" })
      expect(savePlanned.cost).not.toHaveProperty("usd_micros")
      expect(savePlanned.cost.limit).toBeGreaterThan(0)
      expect(fake.state.statementsSubmitted.length, "previews send zero statements").toBe(submittedAfterPaid)

      const beforeCommit = permissionCalls.length
      const committed = await rpc("write", { planId: planned.planId })
      expect(committed.ok, committed.message).toBe(true)
      const commitAsk = permissionCalls.slice(beforeCommit).find((entry) => entry.action === "databricks.write")
      expect(commitAsk?.metadata).not.toHaveProperty("required")
      expect(commitAsk).not.toHaveProperty("save")
      expect(JSON.stringify(commitAsk?.metadata)).toContain("CREATE TABLE main.sales.new_orders")
    } finally {
      await close()
    }
  }, 30_000)

  it("asks fresh with required metadata for every mutating call at ask-changes and leaves reads alone", async () => {
    const { rpc, tool, permissionCalls, close } = await setup("ask-changes")
    try {
      const read = await rpc("query", { account: "work", sql: "SELECT * FROM main.sales.orders", wait: 0 })
      expect(read.ok, read.message).toBe(true)
      const readAsk = permissionCalls.find((entry) => entry.action === "databricks.query")
      expect(readAsk?.metadata).not.toHaveProperty("required")

      const preview = (await rpc("plan_write", { account: "work", sql: "CREATE TABLE main.sales.new_orders (id INT)", warehouse: "wh-work" })) as RpcResult
      expect(preview.ok, preview.message).toBe(true)
      const planned = preview.output as { planId: string }
      const committed = await rpc("write", { planId: planned.planId })
      expect(committed.ok, committed.message).toBe(true)
      const commitAsk = permissionCalls.find((entry) => entry.action === "databricks.write")
      expect(commitAsk).toMatchObject({ metadata: { required: true } })
      expect(commitAsk).not.toHaveProperty("save")

      const startPreview = (await rpc("plan_start", { account: "work", warehouse: "wh-work" })) as RpcResult
      expect(startPreview.ok, startPreview.message).toBe(true)
      const startPlan = startPreview.output as { planId: string }
      const toolStart = await tool("databricks.start", { planId: startPlan.planId })
      expect(toolStart.ok, toolStart.message).toBe(true)
      const startAsk = permissionCalls.find((entry) => entry.action === "databricks.start")
      expect(startAsk).toMatchObject({ metadata: { required: true } })
      expect(startAsk).not.toHaveProperty("save")
    } finally {
      await close()
    }
  }, 30_000)

  it("denies every mutating method at read-only while free reads and previews stay available", async () => {
    const { rpc, close } = await setup("read-only")
    try {
      const read = await rpc("query", { account: "work", sql: "SELECT * FROM main.sales.orders", wait: 0 })
      expect(read.ok, read.message).toBe(true)
      const preview = await rpc("plan_write", { account: "work", sql: "CREATE TABLE main.sales.new_orders (id INT)", warehouse: "wh-work" })
      expect(preview.ok, preview.message).toBe(true)
      const planned = preview.output as { planId: string }
      const denied = await rpc("write", { planId: planned.planId })
      expect(denied).toMatchObject({ ok: false, code: "PERMISSION_DENIED" })
    } finally {
      await close()
    }
  }, 30_000)
})
