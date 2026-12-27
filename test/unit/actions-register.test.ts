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

interface Counts {
  submit: number
  edit: number
  start: number
  stop: number
  cancelRun: number
  cancelStatement: number
  runNow: number
  submitRun: number
}

const zeroCounts = (): Counts => ({ submit: 0, edit: 0, start: 0, stop: 0, cancelRun: 0, cancelStatement: 0, runNow: 0, submitRun: 0 })

function deps(counts: Counts = zeroCounts(), options: { readonly failCancel?: boolean } = {}): Deps {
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
    submit: async () => {
      counts.submit += 1
      return { statementId: "stmt-1", state: "SUCCEEDED" as const, manifest: { columns: [{ name: "value", typeName: "INT", typeText: "int", position: 0 }], totalRowCount: 1 }, rows: [["1"]] }
    },
    editWarehouse: async () => {
      counts.edit += 1
    },
    startWarehouse: async () => {
      counts.start += 1
    },
    stopWarehouse: async () => {
      counts.stop += 1
    },
    listWorkspace: async (_account: string, path: string) =>
      path === "/Users/ana" ? [{ path: "/Users/ana/notebook", objectType: "NOTEBOOK" }] : [],
    getJob: async () => ({ jobId: 42, name: "job", tasks: [] }),
    runNow: async () => {
      counts.runNow += 1
      return { runId: 7 }
    },
    submitRun: async () => {
      counts.submitRun += 1
      return { runId: 8 }
    },
    getRun: async () => ({ runId: 7, state: { lifeCycleState: "RUNNING" }, startTime: 0, creatorUserName: "ana" }),
    cancelRun: async () => {
      counts.cancelRun += 1
    },
    cancelStatement: async () => {
      counts.cancelStatement += 1
      if (options.failCancel === true) throw new DatabricksError("UNAVAILABLE", "the cancel answer was lost after dispatch")
    },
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
    spendAuthority: "host",
  } as unknown as Deps
}

interface Captured {
  readonly handlers: Map<string, (input: unknown, call: { readonly signal: AbortSignal; error(type: "failed", message: string, data: Record<string, unknown>): unknown }) => Promise<unknown>>
}

function context(captured: Captured, rules: readonly { action: string; resource: string; effect: "allow" | "deny" | "ask" }[] = [], decline: boolean | string | readonly string[] = false): RegisterContext {
  const agents = [{ id: "build", permissions: [] as { action: string; resource: string; effect: "allow" | "deny" | "ask" }[] }]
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
      get: async () => ({ data: { permissions: [...rules] } }),
    },
    session: { get: async () => ({ agent: "build", permissions: [...rules] }) },
    permission: {
      assert: async (input: { readonly action?: string } = {}) => {
        if (decline === true || (typeof decline === "string" && input.action === decline) || (Array.isArray(decline) && input.action !== undefined && decline.includes(input.action))) throw new Error("declined by the person")
      },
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
      async transform(callback: (editor: { namespace(entry: unknown): void; add(tool: unknown): void; list(): unknown[]; update(): void }) => void) {
        callback({ namespace: () => undefined, add: () => undefined, list: () => [], update: () => undefined })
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

async function setup(wired: boolean, options: { readonly rules?: readonly { action: string; resource: string; effect: "allow" | "deny" | "ask" }[]; readonly decline?: boolean | string | readonly string[]; readonly failCancel?: boolean } = {}): Promise<{ captured: Captured; counts: Counts; close: () => Promise<void> }> {
  const captured: Captured = { handlers: new Map() }
  const counts = zeroCounts()
  const handlers = createHandlers({
    deps: deps(counts, { ...(options.failCancel === true ? { failCancel: true } : {}) }),
    manifest: MANIFEST,
    version: packageJson.version,
    hostVersion: "2.6.7",
    accountProblems: [],
  })
  const grant = wired ? grantWiringFor({ storage: storage() }, packageJson.name, () => NOW) : undefined
  const journalDir = mkdtempSync(join(tmpdir(), "databricks-act-journal-"))
  const registration = await register(context(captured, options.rules ?? [], options.decline ?? false), MANIFEST, handlers, {
    ...(grant === undefined ? {} : { grant }),
    execution: { path: join(journalDir, "execution.sqlite") },
  })
  return {
    captured,
    counts,
    close: async () => {
      try {
        await registration.dispose()
      } finally {
        rmSync(journalDir, { recursive: true, force: true })
      }
    },
  }
}

async function rpcCall(
  captured: Captured,
  method: string,
  input: unknown,
  options: { readonly grant?: string; readonly consumer?: string } = {},
): Promise<{ readonly ok: true; readonly output: unknown } | { readonly ok: false; readonly code: string; readonly message: string }> {
  const handler = captured.handlers.get(method)
  if (handler === undefined) return { ok: false, code: "UNAVAILABLE", message: `no RPC handler for ${method}` }
  try {
    const output = await handler(
      { sessionID: "session", input, ...(options.grant === undefined ? {} : { grant: options.grant }), ...(options.consumer === undefined ? {} : { consumer: options.consumer }) },
      {
        signal: new AbortController().signal,
        error: (_type: "failed", message: string, data: Record<string, unknown>): unknown => {
          const error = new Error(message) as Error & { data?: unknown }
          error.data = data
          throw error
        },
      },
    )
    return { ok: true, output }
  } catch (error) {
    const held = error as { readonly message?: string; readonly data?: { readonly code?: string } }
    const code = held.data?.code ?? /^([A-Z][A-Z0-9_]+):/u.exec(held.message ?? "")?.[1] ?? "UNAVAILABLE"
    return { ok: false, code, message: held.message ?? String(error) }
  }
}

function signed(action: string, commit: string, planId: string, key: ReturnType<typeof generateKeyPairSync>["privateKey"], jti: string, confirm = true): string {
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
    ...(confirm ? { cfm: true as const } : {}),
  })
}


describe("the actions through register and act", () => {
  it("previews each action and commits every plan on stock OpenCode after the grant and permission gate", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519")
    globals[HOST_KEY] = { kid: "host_2026_12", jwk: publicKey.export({ format: "jwk" }) }
    const paid = new Set([
      "databricks.write",
      "databricks.delete",
      "databricks.share",
      "databricks.export",
      "databricks.run",
      "databricks.save",
    ])
    const isPaidCase = (entry: (typeof cases)[number]): boolean => {
      if (paid.has(entry.action)) return true
      if (entry.action === "databricks.admin") return "sql" in entry.input
      if (entry.action === "databricks.start") return false // the fake warehouse is RUNNING, so commit sends nothing
      return false
    }
    try {
      const { captured, counts, close } = await setup(true)
      try {
        const host = actHost(captured)
        const grant = { consumer: "consumer:test", action: "", account: "work", manifestHash: HASH }
        let allowed = 0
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
          if (action.id !== "databricks.cancel" && action.id !== "databricks.stop") {
            expect(preview.preview.cost, `${action.id} preview cost`).toBeDefined()
          }
          const before = { ...counts }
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
          const unpriced = entry.action === "databricks.run" && ("job" in entry.input || "notebook" in entry.input)
          if (unpriced) {
            expect(commit.ok, `${action.id} unpriced hosted commit`).toBe(false)
            if (!commit.ok) expect(commit.failure.code, `${action.id}`).toBe("UNAVAILABLE")
            expect(counts, `${action.id} made no provider effect`).toEqual(before)
          } else {
            expect(commit.ok, commit.ok ? "" : `${action.id}: ${commit.failure.message}`).toBe(true)
            if (isPaidCase(entry)) expect(counts, `${action.id} made its provider effect`).not.toEqual(before)
            allowed += 1
          }
        }
        expect(allowed).toBe(12)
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
        expect(first.ok, first.ok ? "" : first.failure.message).toBe(true)
        expect(second.ok, second.ok ? "" : second.failure.message).toBe(true)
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

  it("refuses every unconfirmed RPC commit with a valid synthetic plan and no provider effect", async () => {
    const plans = [
      { plan: "plan_write", commit: "write", input: { sql: "CREATE TABLE main.default.new_orders (id INT)", warehouse: "wh-small" } },
      { plan: "plan_delete", commit: "delete", input: { sql: "DROP TABLE main.default.orders", warehouse: "wh-small" } },
      { plan: "plan_share", commit: "share", input: { sql: "GRANT SELECT ON TABLE main.default.orders TO analysts", warehouse: "wh-small" } },
      { plan: "plan_export", commit: "export", input: { sql: "CREATE TABLE main.default.exported LOCATION '/tmp/orders' AS SELECT 1", warehouse: "wh-small" } },
      { plan: "plan_run", commit: "run", input: { sql: "CALL main.default.refresh()", warehouse: "wh-small" } },
      { plan: "plan_admin", commit: "admin", input: { warehouse: { id: "wh-small", edit: { size: "Medium" } }, reason: "Resize for the nightly load." } },
      { plan: "plan_save", commit: "save", input: { sql: "SELECT 1", warehouse: "wh-small" } },
      { plan: "plan_cancel", commit: "cancel", input: { statementId: "stmt-1" } },
      { plan: "plan_stop", commit: "stop", input: { warehouse: "wh-small" } },
      { plan: "plan_start", commit: "start", input: { warehouse: "wh-small" } },
    ] as const
    const { captured, counts, close } = await setup(true, {
      rules: [{ action: "*", resource: "*", effect: "allow" }],
      decline: plans.map((entry) => `databricks.${entry.commit}`),
    })
    try {
      for (const entry of plans) {
        const planned = await rpcCall(captured, entry.plan, entry.input)
        expect(planned.ok, `${entry.plan}: ${planned.ok ? "" : planned.message}`).toBe(true)
        if (!planned.ok) continue
        const planId = (planned.output as { planId?: unknown }).planId
        expect(typeof planId, entry.plan).toBe("string")
        const refused = await rpcCall(captured, entry.commit, { planId })
        expect({ commit: entry.commit, ok: refused.ok, code: refused.ok ? undefined : refused.code }).toEqual({
          commit: entry.commit,
          ok: false,
          code: "PERMISSION_DENIED",
        })
      }
      expect(counts).toEqual(zeroCounts())
    } finally {
      await close()
    }
  }, 30_000)

  it("refuses an unconfirmed or declined export with a valid synthetic plan and never dispatches it", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519")
    globals[HOST_KEY] = { kid: "host_2026_12", jwk: publicKey.export({ format: "jwk" }) }
    const installed = { package: packageJson.name, version: packageJson.version, directory: process.cwd(), manifest: MANIFEST, hash: HASH }
    try {
      const { captured, counts, close } = await setup(true, { decline: "databricks.export" })
      try {
        const host = actHost(captured)
        const grant = { consumer: "consumer:test", action: "databricks.export", account: "work", manifestHash: HASH }
        const input = cases.find((entry) => entry.action === "databricks.export")!.input
        const preview = await act(host, { installed, action: "databricks.export", grant, consumer: "consumer:test", phase: "preview", input })
        expect(preview.ok, preview.ok ? "" : preview.failure.message).toBe(true)
        expect(counts.submit, "the preview writes nothing").toBe(0)
        if (!preview.ok || preview.phase !== "preview") return

        const missing = await act(host, { installed, action: "databricks.export", grant, consumer: "consumer:test", phase: "commit", planId: preview.preview.planId })
        expect(missing.ok).toBe(false)
        if (!missing.ok) expect(missing.failure.code).toBe("PERMISSION_DENIED")
        expect(counts.submit).toBe(0)

        const unconfirmed = await rpcCall(
          captured,
          "export",
          { planId: preview.preview.planId },
          { grant: signed("databricks.export", "export", preview.preview.planId, privateKey, "export-unconfirmed", false), consumer: "consumer:test" },
        )
        expect(unconfirmed.ok).toBe(false)
        if (!unconfirmed.ok) expect(unconfirmed.code).toBe("GRANT_INVALID")
        expect(counts.submit).toBe(0)

        const declined = await rpcCall(captured, "export", { planId: preview.preview.planId }, {
          grant: signed("databricks.export", "export", preview.preview.planId, privateKey, "export-declined"),
          consumer: "consumer:test",
        })
        expect(declined.ok).toBe(false)
        if (!declined.ok) expect(declined.code).toBe("PERMISSION_DENIED")
        expect(counts.submit, "a declined export is not dispatched").toBe(0)
      } finally {
        await close()
      }
    } finally {
      delete globals[HOST_KEY]
    }
  }, 30_000)

  it("replays a completed free plan without dispatching again, and keeps an uncertain failure used and unretried", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519")
    globals[HOST_KEY] = { kid: "host_2026_12", jwk: publicKey.export({ format: "jwk" }) }
    const installed = { package: packageJson.name, version: packageJson.version, directory: process.cwd(), manifest: MANIFEST, hash: HASH }
    try {
      const { captured, counts, close } = await setup(true)
      try {
        const host = actHost(captured)
        const grant = { consumer: "consumer:test", action: "databricks.cancel", account: "work", manifestHash: HASH }
        const input = { statementId: "stmt-1" }
        const preview = await act(host, { installed, action: "databricks.cancel", grant, consumer: "consumer:test", phase: "preview", input })
        expect(preview.ok).toBe(true)
        if (!preview.ok || preview.phase !== "preview") return
        const firstGrant = signed("databricks.cancel", "cancel", preview.preview.planId, privateKey, "cancel-once-1")
        const first = await act(host, { installed, action: "databricks.cancel", grant, consumer: "consumer:test", phase: "commit", planId: preview.preview.planId, grantToken: String(firstGrant) })
        expect(first.ok, first.ok ? "" : first.failure.message).toBe(true)
        expect(counts.cancelStatement).toBe(1)
        const secondGrant = signed("databricks.cancel", "cancel", preview.preview.planId, privateKey, "cancel-once-2")
        const second = await act(host, { installed, action: "databricks.cancel", grant, consumer: "consumer:test", phase: "commit", planId: preview.preview.planId, grantToken: String(secondGrant) })
        expect(second.ok, second.ok ? "" : second.failure.message).toBe(true)
        if (!first.ok || first.phase !== "commit" || !second.ok || second.phase !== "commit") return
        expect(second.result).toEqual(first.result)
        expect(counts.cancelStatement, "a completed plan replay does not dispatch again").toBe(1)
      } finally {
        await close()
      }

      const uncertain = await setup(true, { failCancel: true })
      try {
        const host = actHost(uncertain.captured)
        const grant = { consumer: "consumer:test", action: "databricks.cancel", account: "work", manifestHash: HASH }
        const input = { statementId: "stmt-1" }
        const preview = await act(host, { installed, action: "databricks.cancel", grant, consumer: "consumer:test", phase: "preview", input })
        expect(preview.ok).toBe(true)
        if (!preview.ok || preview.phase !== "preview") return
        const token = signed("databricks.cancel", "cancel", preview.preview.planId, privateKey, "cancel-uncertain-1")
        const failed = await act(host, { installed, action: "databricks.cancel", grant, consumer: "consumer:test", phase: "commit", planId: preview.preview.planId, grantToken: token })
        expect(failed.ok).toBe(false)
        if (!failed.ok) expect(failed.failure.code).toBe("UNAVAILABLE")
        expect(uncertain.counts.cancelStatement).toBe(1)
        const retryToken = signed("databricks.cancel", "cancel", preview.preview.planId, privateKey, "cancel-uncertain-2")
        const retried = await rpcCall(uncertain.captured, "cancel", { planId: preview.preview.planId }, { grant: retryToken, consumer: "consumer:test" })
        expect(retried.ok).toBe(false)
        if (!retried.ok) expect(retried.code).toBe("PLAN_USED")
        expect(uncertain.counts.cancelStatement, "an uncertain submit is never retried").toBe(1)
      } finally {
        await uncertain.close()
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
