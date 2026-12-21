/**
 * The actions through the real register and act path: one registration per test, the real handler table and the real
 * grant verifier. A commit that answers no output, or an output the action's schema refuses, fails here.
 */
import { generateKeyPairSync } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { act, type ActHost } from "@we-the-rebel-alliance/plugin-contract/act"
import { signGrant, verifyGrant } from "@we-the-rebel-alliance/plugin-contract/grant"
import { manifestHash, type Manifest } from "@we-the-rebel-alliance/plugin-contract/manifest"
import { register, type RegisterContext } from "@we-the-rebel-alliance/plugin-contract/register"
import packageJson from "../../package.json" with { type: "json" }
import { DatabricksError } from "../../src/domain/errors.js"
import { createHandlers } from "../../src/handlers/index.js"
import type { Deps } from "../../src/handlers/deps.js"
import { createGrantStore, grantWiringFor, type GrantStorage } from "../../src/grant.js"
import { loadOptions } from "../../src/options.js"
import type { Warehouse } from "../../src/ports.js"

const MANIFEST = packageJson.capabilities as unknown as Manifest
const HASH = manifestHash(MANIFEST)
const RESULTS_DIR = mkdtempSync(join(tmpdir(), "databricks-act-"))
process.on("exit", () => rmSync(RESULTS_DIR, { recursive: true, force: true }))
const NOW = 1_800_000_000
const HOST_KEY = Symbol.for("metal.action-key")
const globals = globalThis as Record<PropertyKey, unknown>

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

function storage(): GrantStorage {
  const values = new Map<string, unknown>()
  return {
    async get(key) {
      return values.get(key)
    },
    async set(key, value) {
      values.set(key, value)
    },
  }
}

function deps(): Deps {
  const databricks = {
    getWarehouse: async () => warehouse,
    getTable: async (_account: string, name: string) => {
      if (name === "main.default.orders") return { fullName: name, tableType: "MANAGED", columns: [] }
      throw new DatabricksError("NOT_FOUND", "no table")
    },
    getFunction: async (_account: string, name: string) => ({ fullName: name, routineBody: "SQL", isTableFunction: false }),
    listTables: async () => ({ items: [] }),
    listSchemas: async () => ({ items: [] }),
    listCatalogs: async () => ({ items: [] }),
    listVolumes: async () => ({ items: [] }),
    listModels: async () => [],
    listTagAssignments: async () => [],
    effectivePermissions: async () => [],
    history: async (_account: string, filter: { readonly statementIds?: readonly string[] }) =>
      filter.statementIds?.length ? { items: [{ queryId: "stmt-1", status: "RUNNING", executedAsUserId: 1 }] } : { items: [] },
    submit: async () => ({ statementId: "stmt-1", state: "SUCCEEDED", manifest: { columns: [{ name: "value", typeName: "INT", typeText: "int", position: 0 }], totalRowCount: 1 }, rows: [["1"]] }),
    editWarehouse: async () => undefined,
    startWarehouse: async () => undefined,
    stopWarehouse: async () => undefined,
    listWorkspace: async (_account: string, path: string) =>
      path === "/Users/ana" ? [{ path: "/Users/ana/notebook", objectType: "NOTEBOOK" }] : [],
    getJob: async () => ({ jobId: 42, name: "job", tasks: [] }),
    runNow: async () => ({ runId: 7 }),
    submitRun: async () => ({ runId: 8 }),
    getRun: async () => ({ runId: 7, state: { lifeCycleState: "RUNNING" }, startTime: 0, creatorUserName: "ana" }),
    cancelRun: async () => undefined,
    cancelStatement: async () => undefined,
    currentMetastoreAssignment: async () => ({ defaultCatalogName: "main" }),
    me: async () => ({ id: "1", userName: "ana" }),
  }
  return {
    options: loadOptions({ access: "all", accounts: { work: {} }, resultsDir: RESULTS_DIR }),
    access: "all",
    auth: {
      account: () => ({ alias: "work", mode: "pat", host: "https://example.cloud.databricks.com", cloud: "aws", features: ["jobs", "workspace", "files"], enforcement: "identity" }),
      accounts: () => [],
      token: async () => ({ accessToken: "x", expiresAt: 0, scopes: [], host: "https://example.cloud.databricks.com" }),
    },
    databricks,
    reads: {
      prepare: async (request: { warehouse?: string }) => ({
        sent: "SELECT 1",
        warehouseId: request.warehouse ?? warehouse.id,
        warehouse,
        tables: [],
        enforcement: "identity" as const,
        warnings: [],
      }),
    },
    ledger: {
      totals: async () => ({ startsToday: 0, dbuHoursToday: 0, startsSession: 0, dbuHoursSession: 0, estimate: true }),
      charge: async () => ({ recorded: true, totals: { startsToday: 0, dbuHoursToday: 0, startsSession: 0, dbuHoursSession: 0, estimate: true } }),
      starts: async () => [],
    },
    clock: { now: () => 1_000_000, uuid: () => "id" },
  } as unknown as Deps
}

interface Captured {
  readonly handlers: Map<string, (input: unknown, call: { readonly signal: AbortSignal; error(type: "failed", message: string, data: Record<string, unknown>): unknown }) => Promise<unknown>>
}

function context(captured: Captured): RegisterContext {
  const agents = [{ id: "build", permissions: [] }]
  return {
    options: { access: "all", accounts: { work: {} } },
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
      assert: async () => undefined,
      hook: async () => ({ dispose: async () => undefined }),
      list: async () => [],
      reply: async () => undefined,
    },
    rpc: {
      async register(
        _definition: unknown,
        handlers: Readonly<Record<string, (input: unknown, call: { readonly signal: AbortSignal; error(type: "failed", message: string, data: Record<string, unknown>): unknown }) => Promise<unknown>>>,
      ) {
        for (const [name, handler] of Object.entries(handlers)) captured.handlers.set(name, handler)
        return { events: { emit: async () => undefined }, dispose: async () => undefined }
      },
    },
    tool: {
      async transform(callback: (editor: { namespace(entry: unknown): void; add(tool: unknown): void }) => void) {
        callback({ namespace: () => undefined, add: () => undefined })
        return { dispose: async () => undefined }
      },
    },
  } as unknown as RegisterContext
}

function actHost(captured: Captured): ActHost {
  return {
    async openSession() {
      return { sessionID: "session", async close() {} }
    },
    async status() {
      return { accounts: [{ alias: "work", state: "ready" }] }
    },
    async call(request) {
      const handler = captured.handlers.get(request.method)
      if (handler === undefined) throw new Error(`no RPC handler for ${request.method}`)
      const rpc = {
        signal: new AbortController().signal,
        error: (_type: "failed", message: string, data: Record<string, unknown>): unknown => {
          const error = new Error(message) as Error & { data?: unknown }
          error.data = data
          throw error
        },
      }
      return handler(
        {
          sessionID: request.sessionID,
          input: request.input,
          ...(request.grant === undefined ? {} : { grant: request.grant }),
          ...(request.consumer === undefined ? {} : { consumer: request.consumer }),
        },
        rpc,
      )
    },
  }
}

const cases = [
  { action: "databricks.write", input: { sql: "CREATE TABLE main.default.new_orders (id INT)", warehouse: "wh-small" } },
  { action: "databricks.delete", input: { sql: "DROP TABLE main.default.orders", warehouse: "wh-small" } },
  { action: "databricks.share", input: { sql: "GRANT SELECT ON TABLE main.default.orders TO analysts", warehouse: "wh-small" } },
  { action: "databricks.export", input: { sql: "CREATE TABLE main.default.exported LOCATION '/tmp/orders' AS SELECT 1", warehouse: "wh-small" } },
  { action: "databricks.run", input: { sql: "CALL main.default.refresh()", warehouse: "wh-small" } },
  { action: "databricks.run", input: { job: { jobId: 42 } } },
  { action: "databricks.run", input: { notebook: { path: "/Users/ana/notebook" } } },
  { action: "databricks.admin", input: { sql: "ALTER TABLE main.default.orders SET LOCATION '/tmp/orders'", warehouse: "wh-small", reason: "Move the orders table to its new location." } },
  { action: "databricks.admin", input: { warehouse: { id: "wh-small", edit: { size: "Medium" } }, reason: "Resize for the nightly load." } },
  { action: "databricks.save", input: { sql: "SELECT 1", warehouse: "wh-small", path: join(RESULTS_DIR, "orders.csv"), overwrite: true } },
  { action: "databricks.cancel", input: { statementId: "stmt-1" } },
  { action: "databricks.cancel", input: { runId: 7 } },
  { action: "databricks.stop", input: { warehouse: "wh-small" } },
  { action: "databricks.start", input: { warehouse: "wh-small" } },
]

async function setup(wired: boolean): Promise<{ captured: Captured; close: () => Promise<void> }> {
  const captured: Captured = { handlers: new Map() }
  const handlers = createHandlers({ deps: deps(), manifest: MANIFEST, version: packageJson.version, hostVersion: "2.6.4", accountProblems: [] })
  const grant = wired ? grantWiringFor({ storage: storage() }, packageJson.name, () => NOW) : undefined
  const registration = await register(context(captured), MANIFEST, handlers, grant === undefined ? undefined : { grant })
  return { captured, close: () => registration.dispose() }
}

function signed(action: string, commit: string, planId: string, key: ReturnType<typeof generateKeyPairSync>["privateKey"], jti: string): string {
  return signGrant({
    key,
    kid: "host_2026_12",
    audience: packageJson.name,
    consumer: "consumer:test",
    capability: `databricks.${commit}`,
    account: "work",
    scope: {},
    act: action,
    input: { planId },
    manifest: HASH,
    iat: NOW - 5,
    exp: NOW + 55,
    jti,
    cfm: true,
  })
}


describe("the actions through register and act", () => {
  it("previews and commits each action with a host-signed grant", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519")
    globals[HOST_KEY] = { kid: "host_2026_12", jwk: publicKey.export({ format: "jwk" }) }
    try {
      const { captured, close } = await setup(true)
      try {
        const host = actHost(captured)
        const grant = { consumer: "consumer:test", action: "", account: "work", manifestHash: HASH }
        for (const [index, entry] of cases.entries()) {
          const action = MANIFEST.actions.find((item) => item.id === entry.action)
          expect(action, entry.action).toBeDefined()
          if (action === undefined) continue
          const preview = await act(host, {
            installed: { package: packageJson.name, version: packageJson.version, directory: process.cwd(), manifest: MANIFEST, hash: HASH },
            action: action.id,
            grant: { ...grant, action: action.id },
            consumer: "consumer:test",
            phase: "preview",
            input: entry.input,
          })
          expect(preview.ok, preview.ok ? "" : preview.failure.message).toBe(true)
          if (!preview.ok || preview.phase !== "preview") continue
          const token = signed(action.id, action.commit, preview.preview.planId, privateKey, `fixture-${action.id}-${index}`)
          const commit = await act(host, {
            installed: { package: packageJson.name, version: packageJson.version, directory: process.cwd(), manifest: MANIFEST, hash: HASH },
            action: action.id,
            grant: { ...grant, action: action.id },
            consumer: "consumer:test",
            phase: "commit",
            planId: preview.preview.planId,
            grantToken: token,
          })
          expect(commit.ok, commit.ok ? "" : commit.failure.message).toBe(true)
        }
      } finally {
        await close()
      }
    } finally {
      delete globals[HOST_KEY]
    }
  }, 30_000)

  it("refuses a commit when the register has no grant wiring", async () => {
    const { captured, close } = await setup(false)
    try {
      const host = actHost(captured)
      const preview = await act(host, {
        installed: { package: packageJson.name, version: packageJson.version, directory: process.cwd(), manifest: MANIFEST, hash: HASH },
        action: "databricks.write",
        grant: { consumer: "consumer:test", action: "databricks.write", account: "work", manifestHash: HASH },
        consumer: "consumer:test",
        phase: "preview",
        input: cases[0]!.input,
      })
      expect(preview.ok).toBe(true)
      if (!preview.ok || preview.phase !== "preview") return
      const commit = await act(host, {
        installed: { package: packageJson.name, version: packageJson.version, directory: process.cwd(), manifest: MANIFEST, hash: HASH },
        action: "databricks.write",
        grant: { consumer: "consumer:test", action: "databricks.write", account: "work", manifestHash: HASH },
        consumer: "consumer:test",
        phase: "commit",
        planId: preview.preview.planId,
        grantToken: "fixture",
      })
      expect(commit.ok).toBe(false)
      if (!commit.ok) expect(commit.failure.code).toBe("GRANT_INVALID")
    } finally {
      await close()
    }
  }, 30_000)

  it("refuses a grant signed for another plan", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519")
    globals[HOST_KEY] = { kid: "host_2026_12", jwk: publicKey.export({ format: "jwk" }) }
    try {
      const { captured, close } = await setup(true)
      try {
        const host = actHost(captured)
        const installed = { package: packageJson.name, version: packageJson.version, directory: process.cwd(), manifest: MANIFEST, hash: HASH }
        const grant = { consumer: "consumer:test", action: "databricks.write", account: "work", manifestHash: HASH }
        const first = await act(host, { installed, action: "databricks.write", grant, consumer: "consumer:test", phase: "preview", input: cases[0]!.input })
        const second = await act(host, { installed, action: "databricks.write", grant, consumer: "consumer:test", phase: "preview", input: cases[0]!.input })
        expect(first.ok).toBe(true)
        expect(second.ok).toBe(true)
        if (!first.ok || !second.ok || first.phase !== "preview" || second.phase !== "preview") return
        const token = signed("databricks.write", "write", first.preview.planId, privateKey, "fixture-digest")
        const commit = await act(host, { installed, action: "databricks.write", grant, consumer: "consumer:test", phase: "commit", planId: second.preview.planId, grantToken: token })
        expect(commit.ok).toBe(false)
        if (!commit.ok) expect(commit.failure.code).toBe("GRANT_INVALID")
      } finally {
        await close()
      }
    } finally {
      delete globals[HOST_KEY]
    }
  }, 30_000)

  it("records a grant's jti once, so a replay is refused", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519")
    const store = storage()
    const token = signed("databricks.write", "write", "plan_fixture_1", privateKey, "fixture-replay")
    const request = {
      grant: token,
      input: { planId: "plan_fixture_1" },
      act: "databricks.write",
      actions: { "databricks.write": "required" as const },
      keys: { keys: { host_2026_12: publicKey.export({ type: "spki", format: "pem" }) } },
      audience: packageJson.name,
      consumer: "consumer:test",
      capability: "databricks.write",
      account: "work",
      manifest: HASH,
      now: NOW,
      store: createGrantStore(store),
    }
    const first = await verifyGrant(request)
    expect(first.ok, JSON.stringify(first)).toBe(true)
    const second = await verifyGrant(request)
    expect(second.ok, JSON.stringify(second)).toBe(false)
    if (!second.ok) expect(second.code).toBe("GRANT_REPLAYED")
  })
})
