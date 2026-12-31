/**
 * Current-tree qualification on the embedded OpenCode 2.6.7 host and the contract register/RPC door. The verified
 * v0.0.10 archive has its own separate suite in historical-release.test.ts.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { createHost, type HostRun } from "@we-the-rebel-alliance/plugin-contract/kit"
import { register, type RegisterContext } from "@we-the-rebel-alliance/plugin-contract/register"
import { createHandlers } from "../../src/handlers/index.js"
import type { Deps } from "../../src/handlers/deps.js"
import { manifest, version } from "../../src/manifest.js"
import { loadOptions } from "../../src/options.js"
import { createDatabricksClient } from "../../src/provider/client.js"
import { createReadGuard } from "../../src/provider/guards/read.js"
import { createLedger } from "../../src/provider/ledger.js"
import { fakeAuth, type FakeAccount } from "./fake-databricks.js"
import { defineHostQualificationSuite, EXPECTED_EFFECT, EXPECTED_SUBMISSIONS, inputFor, PLAN_CASES } from "./qualification-suite.js"
import {
  createSyntheticBackend,
  type createSyntheticDatabricksFixture,
  PERSONAL_CREDENTIAL,
  PERSONAL_HOST,
  type SyntheticBackend,
  WORK_CREDENTIAL,
  WORK_HOST,
} from "./synthetic-databricks.js"

const ROOT = fileURLToPath(new URL("../..", import.meta.url))
async function openCurrentHost(entry: string, fixture: ReturnType<typeof createSyntheticDatabricksFixture>["fixture"]): Promise<HostRun> {
  return createHost({
    directory: ROOT,
    entry,
    version: "2.6.7",
    pluginId: "databricks",
    fixture,
    manifest,
    timeoutMs: 120_000,
  })
}

defineHostQualificationSuite("current release qualification on embedded OpenCode 2.6.7", {
  openHost: (fixture) => openCurrentHost("test/fixtures/host-entry.mjs", fixture),
  openTightHost: (fixture) => openCurrentHost("test/fixtures/host-tight-entry.mjs", fixture),
})

const registerAccount = (alias: "work" | "personal"): FakeAccount => ({
  alias,
  host: alias === "work" ? WORK_HOST : PERSONAL_HOST,
  token: alias === "work" ? WORK_CREDENTIAL : PERSONAL_CREDENTIAL,
  scopes: ["sql", "unity-catalog", "query-history", "jobs", "workspace", "files"],
  me: alias === "work" ? { id: "101", userName: "ana@work.example", displayName: "Ana Work" } : { id: "202", userName: "ana@personal.example", displayName: "Ana Personal" },
  warehouses: [],
  tables: {},
  catalogs: [{ name: "main" }],
  schemas: { main: [{ name: "default" }] },
  jobs: {},
  runs: {},
  history: [],
})

async function withRegisterBackend(
  backend: SyntheticBackend,
  fn: (context: {
    call: (method: string, input: unknown) => Promise<{ ok: true; output: unknown } | { ok: false; code: string; message: string }>
    restart: () => Promise<{
      ok: boolean
      call: (method: string, input: unknown) => Promise<{ ok: true; output: unknown } | { ok: false; code: string; message: string }>
    }>
    removeAccount: (alias: string) => void
    restoreAccounts: () => void
    advanceMs: (ms: number) => void
  }) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "databricks-register-"))
  const previousCwd = process.cwd()
  process.chdir(dir)
  const journalPath = join(dir, "execution.sqlite")
  let nowMs = Date.now()
  let uuid = 0
  const auth = fakeAuth([registerAccount("work"), registerAccount("personal")], {
    work: { warehouse: "wh-work", catalog: "main", schema: "default" },
    personal: { warehouse: "wh-personal", catalog: "main", schema: "default" },
  })
  const options = loadOptions({
    access: "all",
    accounts: {
      work: { host: WORK_HOST, mode: "pat", tokenEnv: "DATABRICKS_SYNTHETIC_WORK_AUTH", warehouse: "wh-work", catalog: "main", schema: "default", maxSavedReadsPerDay: 20, maxRunSize: "Small", features: ["jobs", "workspace", "files"] },
      personal: { host: PERSONAL_HOST, mode: "pat", tokenEnv: "DATABRICKS_SYNTHETIC_PERSONAL_AUTH", warehouse: "wh-personal", catalog: "main", schema: "default", maxSavedReadsPerDay: 20, maxRunSize: "Small", features: ["jobs", "workspace", "files"] },
    },
    resultsDir: ".databricks/results",
  })
  process.env.DATABRICKS_SYNTHETIC_WORK_AUTH = WORK_CREDENTIAL
  process.env.DATABRICKS_SYNTHETIC_PERSONAL_AUTH = PERSONAL_CREDENTIAL
  const clock = { now: () => nowMs, uuid: () => `id-${++uuid}` }
  const ledger = createLedger({ path: join(dir, "spend.jsonl"), now: () => new Date(nowMs) })
  let aliases: ("work" | "personal")[] = ["work", "personal"]
  const rules = [{ action: "*", resource: "*", effect: "allow" as const }]
  const agents = [{ id: "build", permissions: [] as { action: string; resource: string; effect: "allow" | "allow" | "ask" | "deny" }[] }]
  let handlers = new Map<string, (input: unknown, call: { readonly signal: AbortSignal; error(type: "failed", message: string, data: Record<string, unknown>): unknown }) => Promise<unknown>>()
  let registration: Awaited<ReturnType<typeof register>> | undefined

  const context = (): RegisterContext =>
    ({
      options,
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
        assert: async () => undefined,
        hook: async () => ({ dispose: async () => undefined }),
        list: async () => [],
        reply: async () => undefined,
      },
      rpc: {
        async register(
          _definition: unknown,
          table: Readonly<Record<string, (input: unknown, call: { readonly signal: AbortSignal; error(type: "failed", message: string, data: Record<string, unknown>): unknown }) => Promise<unknown>>>,
        ) {
          handlers = new Map()
          for (const [name, handler] of Object.entries(table)) handlers.set(name, handler)
          return { events: { emit: async () => undefined }, dispose: async () => undefined }
        },
      },
      tool: {
        async transform() {
          return { dispose: async () => undefined }
        },
      },
    }) as unknown as RegisterContext

  const start = async (): Promise<void> => {
    const databricks = createDatabricksClient({
      auth,
      fetch: (input, init) => backend.fetchAsResponse(input, init),
      clock,
      maxAttempts: 3,
      retryBaseMs: 1,
      sleep: async () => undefined,
    })
    const reads = createReadGuard({ options, auth, databricks, ledger, clock })
    const deps = { options, access: options.access, auth, databricks, reads, ledger, clock } as unknown as Deps
    const table = createHandlers({ deps, manifest, version, hostVersion: "2.6.7", accountProblems: [] })
    registration = await register(context(), manifest, table, {
      execution: { path: journalPath, now: () => nowMs },
      getAccounts: () => aliases.map((alias) => ({ alias, profile: {} })),
    })
  }

  const invoke = async (method: string, input: unknown): Promise<{ ok: true; output: unknown } | { ok: false; code: string; message: string }> => {
    backend.setCurrentMethod(method)
    try {
      const handler = handlers.get(method)
      if (handler === undefined) return { ok: false, code: "UNAVAILABLE", message: `no RPC handler for ${method}` }
      const output = await handler(
        { sessionID: "session", input },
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
    } finally {
      backend.setCurrentMethod(undefined)
    }
  }

  await start()
  try {
    await fn({
      call: invoke,
      restart: async () => {
        await registration?.dispose()
        registration = undefined
        await start()
        return { ok: true, call: invoke }
      },
      removeAccount: (alias) => {
        aliases = aliases.filter((entry) => entry !== alias)
      },
      restoreAccounts: () => {
        aliases = ["work", "personal"]
      },
      advanceMs: (ms) => {
        nowMs += ms
      },
    })
  } finally {
    await registration?.dispose().catch(() => undefined)
    delete process.env.DATABRICKS_SYNTHETIC_WORK_AUTH
    delete process.env.DATABRICKS_SYNTHETIC_PERSONAL_AUTH
    process.chdir(previousCwd)
    rmSync(dir, { recursive: true, force: true })
  }
}

describe("register restart, expiry and missing-authority qualification", () => {
  it("keeps durable plans for both aliases bound across a fresh registration", async () => {
    const backend = createSyntheticBackend()
    await withRegisterBackend(backend, async ({ call, restart }) => {
      const workPlan = await call("plan_write", { account: "work", warehouse: "wh-work", catalog: "work_catalog", schema: "sales", sql: "CREATE TABLE new_table (id INT)" })
      const personalPlan = await call("plan_write", { account: "personal", warehouse: "wh-personal", catalog: "personal_catalog", schema: "default", sql: "CREATE TABLE personal_only (id INT)" })
      expect(workPlan.ok, workPlan.ok ? "" : workPlan.message).toBe(true)
      expect(personalPlan.ok, personalPlan.ok ? "" : personalPlan.message).toBe(true)
      if (!workPlan.ok || !personalPlan.ok) return
      const workId = (workPlan.output as { planId: string }).planId
      const personalId = (personalPlan.output as { planId: string }).planId
      const beforeRestart = backend.requests.length
      const next = await restart()
      const workCommit = await next.call("write", { planId: workId })
      const personalCommit = await next.call("write", { planId: personalId })
      expect(workCommit.ok, workCommit.ok ? "" : workCommit.message).toBe(true)
      expect(personalCommit.ok, personalCommit.ok ? "" : personalCommit.message).toBe(true)
      const statements = backend.requests.slice(beforeRestart).filter((request) => request.method === "POST" && request.url.endsWith("/api/2.0/sql/statements"))
      expect(statements).toHaveLength(2)
      const workStatement = statements.find((request) => request.account === "work")
      const personalStatement = statements.find((request) => request.account === "personal")
      expect(workStatement?.url.startsWith(WORK_HOST)).toBe(true)
      expect(personalStatement?.url.startsWith(PERSONAL_HOST)).toBe(true)
      expect(workStatement?.body, "restarted work statement binding").toMatchObject({ warehouse_id: "wh-work", catalog: "work_catalog", schema: "sales" })
      expect(personalStatement?.body, "restarted personal statement binding").toMatchObject({ warehouse_id: "wh-personal", catalog: "personal_catalog", schema: "default" })
      expect(backend.state.workspaces.work.tables["work_catalog.sales.new_table"]).toMatchObject({ full_name: "work_catalog.sales.new_table" })
      expect(backend.state.workspaces.personal.tables["personal_catalog.default.personal_only"]).toMatchObject({ full_name: "personal_catalog.default.personal_only" })
      expect(backend.state.workspaces.work.audit).toHaveLength(1)
      expect(backend.state.workspaces.personal.audit).toHaveLength(1)
    })
  }, 120_000)

  it("refuses a plan whose account is missing or whose authority expired without touching another workspace", async () => {
    const backend = createSyntheticBackend()
    await withRegisterBackend(backend, async ({ call, removeAccount, restoreAccounts, advanceMs }) => {
      const first = await call("plan_write", inputFor("plan_write", "work"))
      expect(first.ok, first.ok ? "" : first.message).toBe(true)
      if (!first.ok) return
      const firstId = (first.output as { planId: string }).planId
      removeAccount("work")
      const beforeMissing = {
        requests: backend.requests.length,
        audit: backend.state.workspaces.work.audit.length,
        state: JSON.stringify(backend.state),
      }
      const missing = await call("write", { planId: firstId })
      expect(missing.ok, "missing account refused").toBe(false)
      if (!missing.ok) expect(missing.code, "missing account code").toBe("ACCOUNT_UNKNOWN")
      expect(backend.requests.length, "missing authority made no request").toBe(beforeMissing.requests)
      expect(backend.state.workspaces.work.audit.length).toBe(beforeMissing.audit)
      expect(JSON.stringify(backend.state)).toBe(beforeMissing.state)
      expect(backend.requests.some((request) => request.account === "personal")).toBe(false)

      restoreAccounts()
      advanceMs(16 * 60_000)
      const beforeExpired = {
        requests: backend.requests.length,
        audit: backend.state.workspaces.work.audit.length,
        state: JSON.stringify(backend.state),
      }
      const expired = await call("write", { planId: firstId })
      expect(expired.ok, "expired authority refused").toBe(false)
      if (!expired.ok) expect(["PLAN_INVALID", "PLAN_USED"], "expired authority code").toContain(expired.code)
      expect(backend.requests.length, "expired authority made no request").toBe(beforeExpired.requests)
      expect(backend.state.workspaces.work.audit.length).toBe(beforeExpired.audit)
      expect(JSON.stringify(backend.state)).toBe(beforeExpired.state)
      expect(backend.requests.some((request) => request.account === "personal")).toBe(false)
    })
  }, 120_000)

  it("drops a first success, retries and restarts single-transition for ten writes and controls", async () => {
    for (const entry of PLAN_CASES) {
      const backend = createSyntheticBackend()
      await withRegisterBackend(backend, async ({ call, restart }) => {
        const planned = await call(entry.plan, inputFor(entry.plan))
        expect(planned.ok, `${entry.plan}: ${planned.ok ? "" : planned.message}`).toBe(true)
        if (!planned.ok) return
        const planId = (planned.output as { planId: string }).planId
        backend.control.dropFirstSuccess(entry.commit)
        const before = {
          requests: backend.requests.length,
          effects: backend.effects.length,
          audit: backend.state.workspaces.work.audit.length,
          transitions: backend.state.workspaces.work.transitions.length,
        }
        const committed = await call(entry.commit, { planId })
        const ambiguous = entry.commit === "save" || entry.commit === "run"
        if (ambiguous) {
          expect(committed.ok, `${entry.commit} dropped success is uncertain`).toBe(false)
          if (!committed.ok) expect(committed.code, entry.commit).toBe("UNAVAILABLE")
        } else {
          expect(committed.ok, `${entry.commit}: ${committed.ok ? "" : committed.message}`).toBe(true)
        }
        const submissions = EXPECTED_SUBMISSIONS[entry.commit]
        expect(backend.effects.length - before.effects, `${entry.commit} accepted submissions counted`).toBe(submissions)
        expect(backend.state.workspaces.work.audit.length - before.audit, `${entry.commit} audited submissions counted`).toBe(submissions)
        expect(backend.state.workspaces.work.transitions.length - before.transitions, `${entry.commit} one transition`).toBe(1)
        expect(backend.requests.length).toBeGreaterThan(before.requests)
        for (const effect of backend.effects.slice(before.effects)) {
          expect(effect.account).toBe("work")
          expect(effect.operation).toBe(EXPECTED_EFFECT[entry.commit].operation)
          if (entry.commit === "save") {
            expect(String(effect.target), "save effect derives from the submitted SQL").toContain("SELECT 1")
          } else {
            expect(effect.target).toBe(EXPECTED_EFFECT[entry.commit].target)
          }
        }
        const afterFirst = {
          requests: backend.requests.length,
          effects: backend.effects.length,
          audit: backend.state.workspaces.work.audit.length,
          transitions: backend.state.workspaces.work.transitions.length,
          state: JSON.stringify(backend.state),
        }
        const next = await restart()
        const retried = await next.call(entry.commit, { planId })
        if (ambiguous) {
          expect(retried.ok, `${entry.commit} retry after restart refused`).toBe(false)
          if (!retried.ok) expect(retried.code, entry.commit).toBe("PLAN_USED")
        } else {
          expect(retried.ok, `${entry.commit} replay after restart: ${retried.ok ? "" : retried.message}`).toBe(true)
          if (retried.ok && committed.ok) expect(retried.output, `${entry.commit} restarted replay returns first result`).toEqual(committed.output)
        }
        expect(backend.requests.length, `${entry.commit} replay made no request`).toBe(afterFirst.requests)
        expect(backend.effects.length, `${entry.commit} replay made no effect`).toBe(afterFirst.effects)
        expect(backend.state.workspaces.work.audit.length, `${entry.commit} replay made no submission`).toBe(afterFirst.audit)
        expect(backend.state.workspaces.work.transitions.length, `${entry.commit} replay made no transition`).toBe(afterFirst.transitions)
        expect(JSON.stringify(backend.state), `${entry.commit} replay left state unchanged`).toBe(afterFirst.state)
        expect(backend.state.workspaces.personal.audit, `${entry.commit} stayed in work`).toEqual([])
      })
    }
  }, 180_000)

  it("counts two identical accepted SQL submissions instead of deduplicating by state change", async () => {
    const backend = createSyntheticBackend()
    await withRegisterBackend(backend, async ({ call }) => {
      const first = await call("plan_share", { account: "work", warehouse: "wh-work", sql: "GRANT SELECT ON TABLE main.default.orders TO analysts" })
      expect(first.ok, first.ok ? "" : first.message).toBe(true)
      if (!first.ok) return
      const firstCommit = await call("share", { planId: (first.output as { planId: string }).planId })
      expect(firstCommit.ok, firstCommit.ok ? "" : firstCommit.message).toBe(true)
      expect(backend.state.workspaces.work.audit).toHaveLength(1)
      expect(backend.state.workspaces.work.transitions).toHaveLength(1)
      const second = await call("plan_share", { account: "work", warehouse: "wh-work", sql: "GRANT SELECT ON TABLE main.default.orders TO analysts" })
      expect(second.ok, second.ok ? "" : second.message).toBe(true)
      if (!second.ok) return
      const secondCommit = await call("share", { planId: (second.output as { planId: string }).planId })
      expect(secondCommit.ok, secondCommit.ok ? "" : secondCommit.message).toBe(true)
      expect(backend.state.workspaces.work.audit, "both accepted submissions are counted").toHaveLength(2)
      expect(backend.effects, "both accepted submissions record effects").toHaveLength(2)
      expect(backend.state.workspaces.work.transitions, "the identical state transition happened once").toHaveLength(1)
      expect(backend.state.workspaces.work.grants["main.default.orders"]?.analysts).toEqual({ privilege: "SELECT" })
    })
  }, 120_000)
})
