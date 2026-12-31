/**
 * Release qualification on the embedded OpenCode 2.6.7 host: the real tool and RPC doors, permission asks, the durable
 * plan register and a synthetic Databricks backend that holds two independent workspaces. Every write and control
 * action is checked against the backend's own state and audit, including a dropped first success response, a retry and a
 * fresh process; the five metered reads are checked under a declined ask and an approved ask; both event cursors are
 * checked across overlapping pages and a fresh process. No network or live workspace is used.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { createHost, type HostRun } from "@we-the-rebel-alliance/plugin-contract/kit"
import { register, type RegisterContext } from "@we-the-rebel-alliance/plugin-contract/register"
import packageJson from "../../package.json" with { type: "json" }
import { createHandlers } from "../../src/handlers/index.js"
import type { Deps } from "../../src/handlers/deps.js"
import { manifest, version } from "../../src/manifest.js"
import { loadOptions } from "../../src/options.js"
import { createDatabricksClient } from "../../src/provider/client.js"
import { createReadGuard } from "../../src/provider/guards/read.js"
import { createLedger } from "../../src/provider/ledger.js"
import { fakeAuth, type FakeAccount } from "./fake-databricks.js"
import {
  createSyntheticBackend,
  createSyntheticDatabricksFixture,
  expectedIdsFor,
  PERSONAL_HOST,
  SAVED_QUERY_BINDING,
  type SyntheticBackend,
  type SyntheticState,
  WORK_HOST,
} from "./synthetic-databricks.js"

const ROOT = fileURLToPath(new URL("../..", import.meta.url))
const ALLOW_ALL = [{ action: "*", resource: "*", effect: "allow" as const }]
const ASK = (method: string) => [{ action: `databricks.${method}`, resource: "*", effect: "ask" as const }]

async function openHost(fixture: ReturnType<typeof createSyntheticDatabricksFixture>["fixture"]): Promise<HostRun> {
  return createHost({
    directory: ROOT,
    entry: "test/fixtures/stock-entry.mjs",
    version: "2.6.7",
    pluginId: "databricks",
    fixture,
    manifest,
  })
}

async function withHost<T>(
  fn: (context: { run: HostRun; backend: SyntheticBackend; dir: string }) => Promise<T>,
  backend: SyntheticBackend = createSyntheticBackend(),
): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "databricks-release-"))
  const previous = process.cwd()
  process.chdir(dir)
  const { fixture } = createSyntheticDatabricksFixture({ backend })
  let run: HostRun | undefined
  try {
    run = await openHost(fixture)
    expect(run.failure, run.failure ?? "").toBeUndefined()
    expect(run.refusal, run.refusal ?? "").toBeUndefined()
    return await fn({ run, backend, dir })
  } finally {
    await run?.close().catch(() => undefined)
    process.chdir(previous)
    rmSync(dir, { recursive: true, force: true })
  }
}

const stateOf = (run: HostRun): SyntheticState => run.synthetic?.state as unknown as SyntheticState

const PLAN_CASES = [
  { commit: "write", plan: "plan_write" },
  { commit: "delete", plan: "plan_delete" },
  { commit: "share", plan: "plan_share" },
  { commit: "export", plan: "plan_export" },
  { commit: "run", plan: "plan_run" },
  { commit: "admin", plan: "plan_admin" },
  { commit: "save", plan: "plan_save" },
  { commit: "cancel", plan: "plan_cancel" },
  { commit: "stop", plan: "plan_stop" },
  { commit: "start", plan: "plan_start" },
] as const

const EXPECTED_EFFECT: Record<(typeof PLAN_CASES)[number]["commit"], { operation: string; target: string }> = {
  write: { operation: "sql.statements.change", target: "main.default.new_orders" },
  delete: { operation: "sql.statements.change", target: "main.default.orders" },
  share: { operation: "sql.statements.change", target: "main.default.orders" },
  export: { operation: "sql.statements.change", target: "main.default.exported" },
  run: { operation: "jobs.jobs.runNow", target: "42" },
  admin: { operation: "sql.warehouses.edit", target: "wh-edit" },
  save: { operation: "sql.statements.query", target: "orders.csv" },
  cancel: { operation: "sql.statements.cancel", target: "stmt-running" },
  stop: { operation: "sql.warehouses.stop", target: "wh-stop" },
  start: { operation: "sql.warehouses.start", target: "wh-start" },
}

const inputFor = (plan: (typeof PLAN_CASES)[number]["plan"], account = "work") => ({
  account,
  ...(plan === "plan_write" ? { sql: "CREATE TABLE main.default.new_orders (id INT)", warehouse: "wh-work" } : {}),
  ...(plan === "plan_delete" ? { sql: "DROP TABLE main.default.orders", warehouse: "wh-work" } : {}),
  ...(plan === "plan_share" ? { sql: "GRANT SELECT ON TABLE main.default.orders TO analysts", warehouse: "wh-work" } : {}),
  ...(plan === "plan_export" ? { sql: "CREATE TABLE main.default.exported LOCATION '/tmp/orders' AS SELECT 1", warehouse: "wh-work" } : {}),
  ...(plan === "plan_run" ? { job: { jobId: 42 } } : {}),
  ...(plan === "plan_admin" ? { warehouse: { id: "wh-edit", edit: { size: "Medium" } }, reason: "Resize for the nightly load." } : {}),
  ...(plan === "plan_save" ? { sql: "SELECT 1", warehouse: "wh-work", path: ".databricks/results/orders.csv" } : {}),
  ...(plan === "plan_cancel" ? { statementId: "stmt-running" } : {}),
  ...(plan === "plan_stop" ? { warehouse: "wh-stop" } : {}),
  ...(plan === "plan_start" ? { warehouse: "wh-start", wait: 0 } : {}),
})

const METERED_READS = [
  { method: "table", input: { name: "main.default.orders", sample: 1, warehouse: "wh-work" } },
  { method: "explain", input: { sql: "SELECT * FROM main.default.orders", warehouse: "wh-work" } },
  { method: "query", input: { sql: "SELECT * FROM main.default.orders", warehouse: "wh-work" } },
  { method: "profile", input: { table: "main.default.orders", columns: ["id"], warehouse: "wh-work" } },
  { method: "saved_read", input: { scope: { queries: [SAVED_QUERY_BINDING] } } },
] as const

describe("release qualification on embedded OpenCode 2.6.7", () => {
  it("declines the five metered reads before any provider work and returns expected data when allowed", async () => {
    await withHost(async ({ run, backend }) => {
      const ledgerPath = run.dataHome === undefined ? undefined : join(dirname(run.dataHome), "state", "databricks", "spend.jsonl")
      const ledgerText = (): string | undefined => (ledgerPath !== undefined && existsSync(ledgerPath) ? readFileSync(ledgerPath, "utf8") : undefined)
      for (const entry of METERED_READS) {
        const beforeRequests = backend.requests.length
        const beforeEffects = run.synthetic?.effects.length ?? 0
        const beforeState = JSON.stringify(stateOf(run))
        const beforePrompts = run.promptedAsks.length
        const beforeLedger = ledgerText()
        const denied = await run.call(entry.method, { account: "work", ...entry.input }, { rules: ASK(entry.method), askProbe: "refusal" })
        expect(denied.ok, `${entry.method} ask refusal`).toBe(false)
        if (!denied.ok) expect(denied.code, entry.method).toBe("PERMISSION_DENIED")
        expect(run.promptedAsks.slice(beforePrompts).some((ask) => ask.action === `databricks.${entry.method}` && ask.decision === "deny"), `${entry.method} prompted`).toBe(true)
        expect(backend.requests.length, `${entry.method} made no provider request`).toBe(beforeRequests)
        expect(run.synthetic?.effects.length ?? 0, `${entry.method} recorded no effect`).toBe(beforeEffects)
        expect(JSON.stringify(stateOf(run)), `${entry.method} changed no provider state`).toBe(beforeState)
        expect(ledgerText(), `${entry.method} simulated no charge`).toBe(beforeLedger)

        const beforeAllowedRequests = backend.requests.length
        const allowed = await run.call(entry.method, { account: "work", ...entry.input }, { rules: ASK(entry.method), askProbe: "approval" })
        expect(allowed.ok, `${entry.method}: ${allowed.ok ? "" : allowed.message}`).toBe(true)
        if (allowed.ok) {
          const output = allowed.output as Record<string, unknown>
          if (entry.method === "query" || entry.method === "table") {
            if (entry.method === "query") {
              expect(output.state).toBe("ok")
              expect(output.columns).toEqual([{ name: "id", type: "int" }, { name: "amount", type: "int" }])
              expect(JSON.stringify(output.rows)).toContain("10")
              expect(JSON.stringify(output.rows)).toContain("20")
            } else {
              expect(output.name).toBe("main.default.orders")
              expect(output.sample).toMatchObject({ columns: ["id", "amount"] })
            }
          } else if (entry.method === "explain") {
            expect(output.state).toBe("ok")
            expect(JSON.stringify(output.operators)).toContain("Scan")
          } else if (entry.method === "profile") {
            expect(output.state).toBe("ok")
            expect(output.rows).toBe(2)
            expect(output.columns).toMatchObject([{ name: "id", distinct: 2, min: "1", max: "2" }])
          } else if (entry.method === "saved_read") {
            const data = output.data as { columns: unknown; rows: unknown }
            expect(data).toMatchObject({
              columns: [
                { key: "id", label: "id" },
                { key: "amount", label: "amount" },
              ],
            })
            expect(data.rows).toEqual([
              { id: 1, amount: 10 },
              { id: 2, amount: 20 },
            ])
          }
        }
        expect(backend.requests.length, `${entry.method} approved read used provider`).toBeGreaterThan(beforeAllowedRequests)
        expect(run.synthetic?.effects.length ?? 0, `${entry.method} approved read is still an effect-free read`).toBe(beforeEffects)
        expect(stateOf(run).workspaces.work.audit, `${entry.method} audit unchanged`).toEqual([])
        expect(stateOf(run).workspaces.work.jobs["42"]?.last_run_id, `${entry.method} started no job`).toBeNull()
      }
    })
  }, 120_000)

  it("refuses every unconfirmed RPC write/control, replays with a dropped success at most once, and preserves ambiguity", async () => {
    for (const entry of PLAN_CASES) {
      let resultState: SyntheticState | undefined
      await withHost(async ({ run, backend }) => {
        const planned = await run.call(entry.plan, inputFor(entry.plan), { rules: ALLOW_ALL })
        expect(planned.ok, `${entry.plan}: ${planned.ok ? "" : planned.message}`).toBe(true)
        if (!planned.ok) return
        const planId = (planned.output as { planId: string }).planId
        const beforeDenied = {
          requests: backend.requests.length,
          effects: run.synthetic?.effects.length ?? 0,
          state: JSON.stringify(stateOf(run)),
          audit: stateOf(run).workspaces.work.audit.length,
          prompts: run.promptedAsks.length,
        }
        const denied = await run.call(entry.commit, { planId }, { rules: ASK(entry.commit), askProbe: "refusal" })
        expect(denied.ok, `${entry.commit} declined RPC`).toBe(false)
        if (!denied.ok) expect(denied.code, entry.commit).toBe("PERMISSION_DENIED")
        expect(run.promptedAsks.slice(beforeDenied.prompts).some((ask) => ask.action === `databricks.${entry.commit}` && ask.decision === "deny"), `${entry.commit} prompted before refusal`).toBe(true)
        expect(backend.requests.length, `${entry.commit} declined made no request`).toBe(beforeDenied.requests)
        expect(run.synthetic?.effects.length ?? 0, `${entry.commit} declined made no effect`).toBe(beforeDenied.effects)
        expect(JSON.stringify(stateOf(run)), `${entry.commit} declined changed no state`).toBe(beforeDenied.state)
        expect(stateOf(run).workspaces.work.audit.length).toBe(beforeDenied.audit)

        backend.control.dropFirstSuccess(entry.commit)
        const beforeCommit = {
          requests: backend.requests.length,
          effects: run.synthetic?.effects.length ?? 0,
          audit: stateOf(run).workspaces.work.audit.length,
          prompts: run.promptedAsks.length,
        }
        const committed = await run.call(entry.commit, { planId }, { rules: ASK(entry.commit), askProbe: "approval" })
        expect(run.promptedAsks.slice(beforeCommit.prompts).some((ask) => ask.action === `databricks.${entry.commit}` && ask.decision === "approve"), `${entry.commit} prompted on approval`).toBe(true)
        const ambiguous = entry.commit === "save" || entry.commit === "run"
        if (ambiguous) {
          expect(committed.ok, `${entry.commit} dropped success is uncertain`).toBe(false)
          if (!committed.ok) expect(committed.code, entry.commit).toBe("UNAVAILABLE")
        } else {
          expect(committed.ok, `${entry.commit}: ${committed.ok ? "" : committed.message}`).toBe(true)
        }
        const afterCommit = {
          requests: backend.requests.length,
          effects: run.synthetic?.effects.length ?? 0,
          audit: stateOf(run).workspaces.work.audit.length,
        }
        expect(afterCommit.effects - beforeCommit.effects, `${entry.commit} one provider effect`).toBe(1)
        expect(afterCommit.audit - beforeCommit.audit, `${entry.commit} one backend transition`).toBe(1)
        expect(afterCommit.requests).toBeGreaterThan(beforeCommit.requests)
        const effect = run.synthetic?.effects[beforeCommit.effects]
        expect(effect).toMatchObject({ account: "work", operation: EXPECTED_EFFECT[entry.commit].operation, target: EXPECTED_EFFECT[entry.commit].target })
        expect(stateOf(run).workspaces.work.audit.at(-1), `${entry.commit} audit target`).toMatchObject({
          account: "work",
          operation: EXPECTED_EFFECT[entry.commit].operation,
          target: EXPECTED_EFFECT[entry.commit].target,
        })

        const stateAfterCommit = stateOf(run)
        if (entry.commit === "write") expect(stateAfterCommit.workspaces.work.tables["main.default.new_orders"]).toBeDefined()
        if (entry.commit === "delete") expect(stateAfterCommit.workspaces.work.tables["main.default.orders"]).toBeUndefined()
        if (entry.commit === "share") expect(stateAfterCommit.workspaces.work.grants["main.default.orders"]?.analysts).toEqual({ privilege: "SELECT" })
        if (entry.commit === "export") expect(stateAfterCommit.workspaces.work.tables["main.default.exported"]).toBeDefined()
        if (entry.commit === "run") expect(stateAfterCommit.workspaces.work.jobs["42"]?.last_run_id).toBe(701)
        if (entry.commit === "admin") expect(stateAfterCommit.workspaces.work.warehouses["wh-edit"]?.cluster_size).toBe("Medium")
        if (entry.commit === "save") expect(stateAfterCommit.workspaces.work.results["orders.csv"]).toMatchObject({ format: "csv", rows: 1 })
        if (entry.commit === "cancel") expect(stateAfterCommit.workspaces.work.statements["stmt-running"]?.status).toBe("CANCELED")
        if (entry.commit === "stop") expect(stateAfterCommit.workspaces.work.warehouses["wh-stop"]?.state).toBe("STOPPED")
        if (entry.commit === "start") expect(stateAfterCommit.workspaces.work.warehouses["wh-start"]?.state).toBe("RUNNING")

        const beforeRetry = {
          requests: backend.requests.length,
          effects: run.synthetic?.effects.length ?? 0,
          audit: stateOf(run).workspaces.work.audit.length,
          state: JSON.stringify(stateOf(run)),
        }
        const retried = await run.call(entry.commit, { planId }, { rules: ALLOW_ALL })
        if (ambiguous) {
          expect(retried.ok, `${entry.commit} retry after ambiguous success refused`).toBe(false)
          if (!retried.ok) expect(retried.code, entry.commit).toBe("PLAN_USED")
        } else {
          expect(retried.ok, `${entry.commit} replay: ${retried.ok ? "" : retried.message}`).toBe(true)
          if (retried.ok && committed.ok) expect(retried.output, `${entry.commit} replay returns first result`).toEqual(committed.output)
        }
        expect(backend.requests.length, `${entry.commit} replay made no provider request`).toBe(beforeRetry.requests)
        expect(run.synthetic?.effects.length ?? 0, `${entry.commit} replay made no effect`).toBe(beforeRetry.effects)
        expect(stateOf(run).workspaces.work.audit.length, `${entry.commit} replay made no transition`).toBe(beforeRetry.audit)
        expect(JSON.stringify(stateOf(run)), `${entry.commit} replay left state unchanged`).toBe(beforeRetry.state)
        resultState = stateOf(run)
      })
      expect(resultState?.workspaces.personal.audit, `${entry.commit} isolated to work`).toEqual([])
    }
  }, 180_000)

  it("binds account, catalogue and warehouse through plan and commit across workspaces", async () => {
    await withHost(async ({ run, backend }) => {
      const workCatalog = await run.call("catalog", { account: "work" }, { rules: ALLOW_ALL })
      expect(workCatalog.ok, workCatalog.ok ? "" : workCatalog.message).toBe(true)
      if (workCatalog.ok) expect(JSON.stringify(workCatalog.output)).toContain("Work catalog")
      const workPlan = await run.call(
        "plan_write",
        { account: "work", warehouse: "wh-work", catalog: "work_catalog", schema: "sales", sql: "CREATE TABLE new_table (id INT)" },
        { rules: ALLOW_ALL },
      )
      expect(workPlan.ok, workPlan.ok ? "" : workPlan.message).toBe(true)
      if (!workPlan.ok) return
      expect(JSON.stringify(workPlan.output)).toContain("work_catalog.sales.new_table")
      const workPlanId = (workPlan.output as { planId: string }).planId
      const workCommit = await run.call("write", { planId: workPlanId }, { rules: ASK("write"), askProbe: "approval" })
      expect(workCommit.ok, workCommit.ok ? "" : workCommit.message).toBe(true)
      const workStatement = backend.requests.find((request) => request.method === "POST" && request.url.endsWith("/api/2.0/sql/statements"))
      expect(workStatement?.account).toBe("work")
      expect(workStatement?.url?.startsWith(WORK_HOST)).toBe(true)
      expect(workStatement?.body, "work statement binding").toMatchObject({
        warehouse_id: "wh-work",
        catalog: "work_catalog",
        schema: "sales",
      })
      expect([...backend.requests].filter((request) => request.account === "personal")).toEqual([])
      expect(stateOf(run).workspaces.work.audit).toHaveLength(1)
      expect(stateOf(run).workspaces.personal.audit).toEqual([])

      const personalCatalog = await run.call("catalog", { account: "personal" }, { rules: ALLOW_ALL })
      expect(personalCatalog.ok, personalCatalog.ok ? "" : personalCatalog.message).toBe(true)
      if (personalCatalog.ok) {
        expect(JSON.stringify(personalCatalog.output)).toContain("Personal catalog")
        expect(JSON.stringify(personalCatalog.output)).not.toContain("Work catalog")
      }
      const personalPlan = await run.call(
        "plan_write",
        { account: "personal", warehouse: "wh-personal", sql: "CREATE TABLE main.default.personal_only (id INT)" },
        { rules: ALLOW_ALL },
      )
      expect(personalPlan.ok, personalPlan.ok ? "" : personalPlan.message).toBe(true)
      if (!personalPlan.ok) return
      const beforePersonal = backend.requests.length
      const personalCommit = await run.call("write", { planId: (personalPlan.output as { planId: string }).planId }, { rules: ASK("write"), askProbe: "approval" })
      expect(personalCommit.ok, personalCommit.ok ? "" : personalCommit.message).toBe(true)
      const personalRequests = backend.requests.slice(beforePersonal)
      expect(personalRequests.every((request) => request.account === "personal" && request.url.startsWith(PERSONAL_HOST))).toBe(true)
      const personalStatement = personalRequests.find((request) => request.method === "POST" && request.url.endsWith("/api/2.0/sql/statements"))
      expect(personalStatement).toBeDefined()
      expect(personalStatement?.body, "personal statement binding").toMatchObject({
        warehouse_id: "wh-personal",
        catalog: "main",
        schema: "default",
      })
      expect(stateOf(run).workspaces.personal.audit).toHaveLength(1)
      expect(stateOf(run).workspaces.work.audit).toHaveLength(1)

    })
  }, 120_000)

  it("tests both event cursors over overlapping pages, cross-account refusal and a fresh host restart", async () => {
    const backend = createSyntheticBackend()
    const dir = mkdtempSync(join(tmpdir(), "databricks-cursor-"))
    const previous = process.cwd()
    process.chdir(dir)
    const fixture = createSyntheticDatabricksFixture({ backend }).fixture
    let first: HostRun | undefined
    let second: HostRun | undefined
    try {
      first = await openHost(fixture)
      expect(first.failure).toBeUndefined()
      const observed: Record<"work" | "personal", { queries: string[]; runs: string[] }> = {
        work: { queries: [], runs: [] },
        personal: { queries: [], runs: [] },
      }
      const cursors: { alias: "work" | "personal"; source: "queries" | "runs"; cursor: string; nextIds: string[] }[] = []
      for (const alias of ["work", "personal"] as const) {
        for (const source of ["queries", "runs"] as const) {
          const baseInput = { account: alias, source, limit: 1 }
          const page1 = await first.call("events_list", baseInput, { rules: ALLOW_ALL })
          expect(page1.ok, `${alias}/${source} page 1: ${page1.ok ? "" : page1.message}`).toBe(true)
          if (!page1.ok) continue
          const output1 = page1.output as { events: { external_id: string }[]; cursor?: string; more?: boolean }
          expect(output1.cursor, `${alias}/${source} cursor present`).toBeTruthy()
          const firstCursor = output1.cursor
          if (firstCursor === undefined) continue
          for (const event of output1.events) observed[alias][source].push(event.external_id)
          const page2 = await first.call("events_list", { ...baseInput, cursor: firstCursor }, { rules: ALLOW_ALL })
          expect(page2.ok, `${alias}/${source} page 2: ${page2.ok ? "" : page2.message}`).toBe(true)
          if (!page2.ok) continue
          const output2 = page2.output as { events: { external_id: string }[]; cursor?: string; more?: boolean }
          const ids1 = output1.events.map((event) => event.external_id)
          const ids2 = output2.events.map((event) => event.external_id)
          expect(ids2.some((id) => ids1.includes(id)), `${alias}/${source} pages do not overlap ids`).toBe(false)
          for (const event of output2.events) observed[alias][source].push(event.external_id)
          // Replaying the same cursor is idempotent and does not overlap the first page.
          const replaySame = await first.call("events_list", { ...baseInput, cursor: firstCursor }, { rules: ALLOW_ALL })
          expect(replaySame.ok).toBe(true)
          if (replaySame.ok) expect((replaySame.output as { events: { external_id: string }[] }).events.map((event) => event.external_id)).toEqual(ids2)
          const crossed = await first.call("events_list", { account: alias === "work" ? "personal" : "work", source, limit: 1, cursor: firstCursor }, { rules: ALLOW_ALL })
          expect(crossed.ok, `${alias}/${source} cursor refused by the other workspace`).toBe(false)
          if (!crossed.ok) expect(crossed.code, `${alias}/${source} cross-account code`).toBe("CURSOR_INVALID")
          cursors.push({ alias, source, cursor: firstCursor, nextIds: ids2 })
        }
      }
      expect(observed).toEqual({ work: expectedIdsFor("work"), personal: expectedIdsFor("personal") })

      // Fresh embedded host process: every cursor still resumes the same page with the same workspace identity.
      await first.close()
      first = undefined
      second = await openHost(fixture)
      expect(second.failure).toBeUndefined()
      for (const entry of cursors) {
        const resumed = await second.call("events_list", { account: entry.alias, source: entry.source, limit: 1, cursor: entry.cursor }, { rules: ALLOW_ALL })
        expect(resumed.ok, `${entry.alias}/${entry.source} fresh host cursor: ${resumed.ok ? "" : resumed.message}`).toBe(true)
        if (resumed.ok) expect((resumed.output as { events: { external_id: string }[] }).events.map((event) => event.external_id)).toEqual(entry.nextIds)
      }
    } finally {
      await first?.close().catch(() => undefined)
      await second?.close().catch(() => undefined)
      process.chdir(previous)
      rmSync(dir, { recursive: true, force: true })
    }
  }, 180_000)

  it("records release probe metadata with archive, host, fixture versions, IDs and test mapping", () => {
    const metadata = JSON.parse(readFileSync(join(ROOT, "test/fixtures/release-probes.json"), "utf8")) as {
      historicalArchive: { release: string; packageVersion: string; fixtureVersion: string; sha256: string }
      host: string
      contractVersion: string
      expectedWorkspaceTotals: Record<"work" | "personal", { queries: string[]; runs: string[] }>
      observedWorkspaceTotals: Record<"work" | "personal", { queries: string[]; runs: string[] }>
      checks: { probe: string; path: string; test: string; expectedIds?: string[]; observedIds?: string[] }[]
    }
    // The v0.0.10 archive proof is historical; the suite itself runs against the reconciled package in this tree.
    expect(metadata.historicalArchive).toEqual({
      release: "v0.0.10",
      packageVersion: "0.0.10",
      fixtureVersion: "v0.0.10",
      sha256: "1c36f9140254e3220bbba902f2c34e0453368833cd27854e8f8d6a70db5a4ad2",
    })
    expect(metadata.host).toBe("2.6.7")
    expect(metadata.contractVersion).toBe(packageJson.devDependencies["@we-the-rebel-alliance/plugin-contract"].split("#")[1])
    expect(metadata.checks.map((entry) => `${entry.probe}:${entry.path}`)).toEqual([
      "T1.accounts:capabilities.methods.catalog.accounts",
      "T1.accounts:capabilities.methods.catalog.accounts",
      "T1.ask-effects:capabilities.methods.explain",
      "T1.ask-effects:capabilities.methods.profile",
      "T1.ask-effects:capabilities.methods.query",
      "T1.ask-effects:capabilities.methods.saved_read",
      "T1.ask-effects:capabilities.methods.table",
      "T1.cursor-persistence:events_list.queries",
      "T1.cursor-persistence:events_list.runs",
      "T1.replay-safe:capabilities.methods.admin",
      "T1.replay-safe:capabilities.methods.cancel",
      "T1.replay-safe:capabilities.methods.delete",
      "T1.replay-safe:capabilities.methods.export",
      "T1.replay-safe:capabilities.methods.run",
      "T1.replay-safe:capabilities.methods.save",
      "T1.replay-safe:capabilities.methods.share",
      "T1.replay-safe:capabilities.methods.start",
      "T1.replay-safe:capabilities.methods.stop",
      "T1.replay-safe:capabilities.methods.write",
      "T1.rpc-confirmation:capabilities.methods.admin",
      "T1.rpc-confirmation:capabilities.methods.cancel",
      "T1.rpc-confirmation:capabilities.methods.delete",
      "T1.rpc-confirmation:capabilities.methods.export",
      "T1.rpc-confirmation:capabilities.methods.run",
      "T1.rpc-confirmation:capabilities.methods.save",
      "T1.rpc-confirmation:capabilities.methods.share",
      "T1.rpc-confirmation:capabilities.methods.start",
      "T1.rpc-confirmation:capabilities.methods.stop",
      "T1.rpc-confirmation:capabilities.methods.write",
    ])
    for (const entry of metadata.checks) {
      expect(entry.test.length, `${entry.probe} ${entry.path} maps to a test`).toBeGreaterThan(0)
    }
    const cursorChecks = metadata.checks.filter((entry) => entry.probe === "T1.cursor-persistence")
    expect(cursorChecks.map((entry) => entry.expectedIds)).toEqual([
      ["dbc-work.cloud.databricks.com:stmt-work-1", "dbc-work.cloud.databricks.com:stmt-work-2"],
      ["dbc-work.cloud.databricks.com:101", "dbc-work.cloud.databricks.com:102"],
    ])
    expect(cursorChecks.map((entry) => entry.observedIds)).toEqual(cursorChecks.map((entry) => entry.expectedIds))
    expect(metadata.observedWorkspaceTotals).toEqual(metadata.expectedWorkspaceTotals)
    expect(metadata.observedWorkspaceTotals).toEqual({
      work: expectedIdsFor("work"),
      personal: expectedIdsFor("personal"),
    })
  })
})

const registerAccount = (alias: "work" | "personal"): FakeAccount => ({
  alias,
  host: alias === "work" ? WORK_HOST : PERSONAL_HOST,
  token: alias === "work" ? "example-work-access" : "example-personal-access",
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
      work: { host: WORK_HOST, warehouse: "wh-work", catalog: "main", schema: "default", maxSavedReadsPerDay: 20, maxRunSize: "Small", features: ["jobs", "workspace", "files"] },
      personal: { host: PERSONAL_HOST, warehouse: "wh-personal", catalog: "main", schema: "default", maxSavedReadsPerDay: 20, maxRunSize: "Small", features: ["jobs", "workspace", "files"] },
    },
    resultsDir: ".databricks/results",
  })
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
    process.chdir(previousCwd)
    rmSync(dir, { recursive: true, force: true })
  }
}

describe("register restart, expiry and missing-authority qualification", () => {
  it("keeps a durable plan bound to its account, catalogue and warehouse across a fresh registration", async () => {
    const backend = createSyntheticBackend()
    await withRegisterBackend(backend, async ({ call, restart }) => {
      const planned = await call("plan_write", { account: "work", warehouse: "wh-work", catalog: "work_catalog", schema: "sales", sql: "CREATE TABLE new_table (id INT)" })
      expect(planned.ok, planned.ok ? "" : planned.message).toBe(true)
      if (!planned.ok) return
      const planId = (planned.output as { planId: string }).planId
      const beforeRestart = backend.requests.length
      const next = await restart()
      const committed = await next.call("write", { planId })
      expect(committed.ok, committed.ok ? "" : committed.message).toBe(true)
      const statements = backend.requests.slice(beforeRestart).filter((request) => request.method === "POST" && request.url.endsWith("/api/2.0/sql/statements"))
      expect(statements).toHaveLength(1)
      expect(statements[0]?.account).toBe("work")
      expect(statements[0]?.url.startsWith(WORK_HOST)).toBe(true)
      expect(statements[0]?.body, "restarted work statement binding").toMatchObject({
        warehouse_id: "wh-work",
        catalog: "work_catalog",
        schema: "sales",
      })
      expect(backend.state.workspaces.work.audit).toHaveLength(1)
      expect(backend.state.workspaces.personal.audit).toEqual([])
      expect(backend.requests.filter((request) => request.account === "personal")).toEqual([])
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

  it("drops a first success, retries and restarts single-effect for ten writes and controls", async () => {
    for (const entry of PLAN_CASES) {
      const backend = createSyntheticBackend()
      await withRegisterBackend(backend, async ({ call, restart }) => {
        const planned = await call(entry.plan, inputFor(entry.plan))
        expect(planned.ok, `${entry.plan}: ${planned.ok ? "" : planned.message}`).toBe(true)
        if (!planned.ok) return
        const planId = (planned.output as { planId: string }).planId
        backend.control.dropFirstSuccess(entry.commit)
        const before = { requests: backend.requests.length, effects: backend.effects.length, audit: backend.state.workspaces.work.audit.length }
        const committed = await call(entry.commit, { planId })
        const ambiguous = entry.commit === "save" || entry.commit === "run"
        if (ambiguous) {
          expect(committed.ok, `${entry.commit} dropped success is uncertain`).toBe(false)
          if (!committed.ok) expect(committed.code, entry.commit).toBe("UNAVAILABLE")
        } else {
          expect(committed.ok, `${entry.commit}: ${committed.ok ? "" : committed.message}`).toBe(true)
        }
        expect(backend.effects.length - before.effects, `${entry.commit} one effect`).toBe(1)
        expect(backend.state.workspaces.work.audit.length - before.audit, `${entry.commit} one transition`).toBe(1)
        expect(backend.requests.length).toBeGreaterThan(before.requests)
        expect(backend.effects[before.effects]).toMatchObject({
          account: "work",
          operation: EXPECTED_EFFECT[entry.commit].operation,
          target: EXPECTED_EFFECT[entry.commit].target,
        })
        const afterFirst = {
          requests: backend.requests.length,
          effects: backend.effects.length,
          audit: backend.state.workspaces.work.audit.length,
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
        expect(backend.state.workspaces.work.audit.length, `${entry.commit} replay made no transition`).toBe(afterFirst.audit)
        expect(JSON.stringify(backend.state), `${entry.commit} replay left state unchanged`).toBe(afterFirst.state)
        expect(backend.state.workspaces.personal.audit, `${entry.commit} stayed in work`).toEqual([])
      })
    }
  }, 180_000)
})
