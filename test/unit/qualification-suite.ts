/**
 * Host qualification shared by the current tree and the verified v0.0.10 archive: the real embedded OpenCode 2.6.7
 * host tool and RPC doors, permission asks, true host cost authority and independent measurement, and a synthetic
 * Databricks backend that holds two independent workspaces. No network, live provider or model is used.
 */
import { existsSync, readFileSync, rmSync } from "node:fs"
import { dirname, join } from "node:path"
import { describe, expect, it } from "vitest"
import type { HostRun } from "@we-the-rebel-alliance/plugin-contract/kit"
import { createHostRuntime, type HostRuntime } from "./host-runtime.js"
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

const ALLOW_ALL = [{ action: "*", resource: "*", effect: "allow" as const }]
const ASK = (method: string) => [{ action: `databricks.${method}`, resource: "*", effect: "ask" as const }]
const DENY = (method: string) => [{ action: `databricks.${method}`, resource: "*", effect: "deny" as const }]

export type HostOpener = (fixture: ReturnType<typeof createSyntheticDatabricksFixture>["fixture"], runtime: HostRuntime) => Promise<HostRun>
export interface QualificationTarget {
  readonly openHost: HostOpener
  readonly openTightHost?: HostOpener
  readonly openOriginalHost?: HostOpener
  readonly openStockHost?: HostOpener
}

type Door = "rpc" | "tool"
type Answer = { readonly ok: true; readonly output: unknown } | { readonly ok: false; readonly code: string; readonly message: string }

async function callDoor(run: HostRun, door: Door, method: string, input: unknown, options: { readonly rules?: readonly { action: string; resource: string; effect: "allow" | "ask" | "deny" }[]; readonly askProbe?: "normal" | "refusal" | "approval" | "repeat" | "uncertain" } = {}): Promise<Answer> {
  return door === "tool" ? run.invokeTool(`databricks.${method}`, input, options) : run.call(method, input, options)
}

const stateOf = (run: HostRun): SyntheticState => run.synthetic?.state as unknown as SyntheticState

export const PLAN_CASES = [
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

export const EXPECTED_EFFECT: Record<(typeof PLAN_CASES)[number]["commit"], { operation: string; target: string }> = {
  write: { operation: "sql.statements.change", target: "main.default.new_orders" },
  delete: { operation: "sql.statements.change", target: "main.default.orders" },
  share: { operation: "sql.statements.change", target: "main.default.orders" },
  export: { operation: "sql.statements.change", target: "main.default.exported" },
  run: { operation: "jobs.jobs.runNow", target: "42" },
  admin: { operation: "sql.warehouses.edit", target: "wh-edit" },
  save: { operation: "sql.statements.query", target: "SELECT 1" },
  cancel: { operation: "sql.statements.cancel", target: "stmt-running" },
  stop: { operation: "sql.warehouses.stop", target: "wh-stop" },
  start: { operation: "sql.warehouses.start", target: "wh-start" },
}

/** Accepted provider submissions after one dropped success: controls are idempotent HTTP retries, SQL/job submits are not. */
export const EXPECTED_SUBMISSIONS: Record<(typeof PLAN_CASES)[number]["commit"], number> = {
  write: 1,
  delete: 1,
  share: 1,
  export: 1,
  run: 1,
  admin: 2,
  save: 1,
  cancel: 2,
  stop: 2,
  start: 2,
}

export const hostInputFor = (plan: (typeof PLAN_CASES)[number]["plan"], account = "work") =>
  plan === "plan_run" ? { account, warehouse: "wh-work", sql: "CALL main.default.refresh()" } : inputFor(plan, account)

export const inputFor = (plan: (typeof PLAN_CASES)[number]["plan"], account = "work") => ({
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

export function defineHostQualificationSuite(label: string, target: QualificationTarget): void {
  const openWith = async <T>(
    fn: (context: { run: HostRun; backend: SyntheticBackend; dir: string; runtime: HostRuntime }) => Promise<T>,
    opener: HostOpener = target.openHost,
    backend: SyntheticBackend = createSyntheticBackend(),
  ): Promise<T> => {
    const runtime = createHostRuntime()
    backend.setUsageLogPath(runtime.usageLogPath)
    const fixture = createSyntheticDatabricksFixture({ backend }).fixture
    let run: HostRun | undefined
    try {
      run = await opener(fixture, runtime)
      expect(run.failure, run.failure ?? "").toBeUndefined()
      expect(run.refusal, run.refusal ?? "").toBeUndefined()
      return await fn({ run, backend, dir: runtime.dir, runtime })
    } finally {
      await run?.close().catch(() => undefined)
      rmSync(runtime.dir, { recursive: true, force: true })
    }
  }

  describe(label, () => {
    it("declines the five metered reads on both doors before provider work and returns expected data when allowed", async () => {
      await openWith(async ({ run, backend }) => {
        const ledgerPath = run.dataHome === undefined ? undefined : join(dirname(run.dataHome), "state", "databricks", "spend.jsonl")
        const ledgerText = (): string | undefined => (ledgerPath !== undefined && existsSync(ledgerPath) ? readFileSync(ledgerPath, "utf8") : undefined)
        for (const [index, entry] of METERED_READS.entries()) {
          for (const door of ["rpc", "tool"] as const) {
            const beforeRequests = backend.requests.length
            const beforeEffects = run.synthetic?.effects.length ?? 0
            const beforeState = JSON.stringify(stateOf(run))
            const beforePrompts = run.promptedAsks.length
            const beforeLedger = ledgerText()
            const denied = await callDoor(run, door, entry.method, { account: "work", ...entry.input }, { rules: ASK(entry.method), askProbe: "refusal" })
            expect(denied.ok, `${entry.method} ${door} ask refusal`).toBe(false)
            if (!denied.ok) expect(denied.code, `${entry.method} ${door}`).toBe("PERMISSION_DENIED")
            expect(run.promptedAsks.slice(beforePrompts).some((ask) => ask.action === `databricks.${entry.method}` && ask.decision === "deny"), `${entry.method} ${door} prompted`).toBe(true)
            expect(backend.requests.length, `${entry.method} ${door} made no provider request`).toBe(beforeRequests)
            expect(run.synthetic?.effects.length ?? 0, `${entry.method} ${door} recorded no effect`).toBe(beforeEffects)
            expect(JSON.stringify(stateOf(run)), `${entry.method} ${door} changed no provider state`).toBe(beforeState)
            expect(ledgerText(), `${entry.method} ${door} simulated no charge`).toBe(beforeLedger)
          }

          const beforeAllowedRequests = backend.requests.length
          const allowedDoor: Door = index % 2 === 0 ? "rpc" : "tool"
          const allowed = await callDoor(run, allowedDoor, entry.method, { account: "work", ...entry.input }, { rules: ASK(entry.method), askProbe: "approval" })
          expect(allowed.ok, `${entry.method} ${allowedDoor}: ${allowed.ok ? "" : allowed.message}`).toBe(true)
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
          expect(run.synthetic?.effects.length ?? 0, `${entry.method} approved read is effect-free`).toBe(0)
          expect(stateOf(run).workspaces.work.audit, `${entry.method} audit unchanged`).toEqual([])
          expect(stateOf(run).workspaces.work.jobs["42"]?.last_run_id, `${entry.method} started no job`).toBeNull()
        }
      }, target.openOriginalHost ?? target.openHost)
    }, 120_000)

    it("refuses permission-denied and declined writes, counts every accepted submission on a dropped success, replays once and preserves ambiguity", async () => {
      await openWith(async ({ run, backend }) => {
        for (const [index, entry] of PLAN_CASES.entries()) {
          await run.synthetic?.resetState()
          const door: Door = index % 2 === 0 ? "rpc" : "tool"
          const otherDoor: Door = door === "rpc" ? "tool" : "rpc"
          const planned = await callDoor(run, door, entry.plan, hostInputFor(entry.plan), { rules: ALLOW_ALL })
          expect(planned.ok, `${entry.plan} ${door}: ${planned.ok ? "" : planned.message}`).toBe(true)
          if (!planned.ok) continue
          const planId = (planned.output as { planId: string }).planId
          const beforeExplicitDeny = {
            requests: backend.requests.length,
            effects: run.synthetic?.effects.length ?? 0,
            state: JSON.stringify(stateOf(run)),
            audit: stateOf(run).workspaces.work.audit.length,
          }
          const explicitlyDenied = await run.call(entry.commit, { planId }, { rules: DENY(entry.commit) })
          expect(explicitlyDenied.ok, `${entry.commit} explicit permission deny RPC`).toBe(false)
          if (!explicitlyDenied.ok) expect(explicitlyDenied.code, `${entry.commit} explicit deny code`).toBe("PERMISSION_DENIED")
          expect(backend.requests.length, `${entry.commit} explicit deny made no request`).toBe(beforeExplicitDeny.requests)
          expect(run.synthetic?.effects.length ?? 0, `${entry.commit} explicit deny made no effect`).toBe(beforeExplicitDeny.effects)
          expect(JSON.stringify(stateOf(run)), `${entry.commit} explicit deny changed no state`).toBe(beforeExplicitDeny.state)
          expect(stateOf(run).workspaces.work.audit.length, `${entry.commit} explicit deny made no submission`).toBe(beforeExplicitDeny.audit)
          expect(stateOf(run).workspaces.personal.audit, `${entry.commit} explicit deny isolated`).toEqual([])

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
            transitions: stateOf(run).workspaces.work.transitions.length,
            prompts: run.promptedAsks.length,
          }
          const committed = await callDoor(run, door, entry.commit, { planId }, { rules: ASK(entry.commit), askProbe: "approval" })
          expect(run.promptedAsks.slice(beforeCommit.prompts).some((ask) => ask.action === `databricks.${entry.commit}` && ask.decision === "approve"), `${entry.commit} prompted on approval`).toBe(true)
          const ambiguous = entry.commit === "save"
          if (ambiguous) {
            expect(committed.ok, `${entry.commit} dropped success is uncertain`).toBe(false)
            if (!committed.ok) expect(committed.code, entry.commit).toBe("UNAVAILABLE")
          } else {
            expect(committed.ok, `${entry.commit} ${door}: ${committed.ok ? "" : committed.message}`).toBe(true)
          }
          const afterCommit = {
            requests: backend.requests.length,
            effects: run.synthetic?.effects.length ?? 0,
            audit: stateOf(run).workspaces.work.audit.length,
            transitions: stateOf(run).workspaces.work.transitions.length,
          }
          const submissions = EXPECTED_SUBMISSIONS[entry.commit]
          expect(afterCommit.effects - beforeCommit.effects, `${entry.commit} accepted submissions counted`).toBe(submissions)
          expect(afterCommit.audit - beforeCommit.audit, `${entry.commit} audited submissions counted`).toBe(submissions)
          expect(afterCommit.transitions - beforeCommit.transitions, `${entry.commit} logical transition once`).toBe(1)
          expect(afterCommit.requests).toBeGreaterThan(beforeCommit.requests)
          const effects = (run.synthetic?.effects ?? []).slice(beforeCommit.effects)
          expect(effects).toHaveLength(submissions)
          const hostExpected = entry.commit === "run" ? { operation: "sql.statements.change", target: "main.default.refresh" } : EXPECTED_EFFECT[entry.commit]
          for (const effect of effects) {
            expect(effect.account).toBe("work")
            expect(effect.operation).toBe(hostExpected.operation)
            if (entry.commit === "save") {
              expect(String(effect.target), "save effect derives from the submitted SQL").toContain("SELECT 1")
            } else {
              expect(effect.target).toBe(hostExpected.target)
            }
          }
          const audit = stateOf(run).workspaces.work.audit.slice(beforeCommit.audit)
          expect(audit.filter((item) => item.changed === true)).toHaveLength(1)
          if (submissions > 1) expect(audit.filter((item) => item.changed === false).length).toBeGreaterThan(0)

          const stateAfterCommit = stateOf(run)
          if (entry.commit === "write") {
            expect(stateAfterCommit.workspaces.work.tables["main.default.new_orders"]).toMatchObject({ full_name: "main.default.new_orders", columns: [{ name: "id", type_text: "INT" }] })
          }
          if (entry.commit === "delete") expect(stateAfterCommit.workspaces.work.tables["main.default.orders"]).toBeUndefined()
          if (entry.commit === "share") expect(stateAfterCommit.workspaces.work.grants["main.default.orders"]?.analysts).toEqual({ privilege: "SELECT" })
          if (entry.commit === "export") expect(stateAfterCommit.workspaces.work.tables["main.default.exported"]).toMatchObject({ full_name: "main.default.exported", location: "/tmp/orders" })
          if (entry.commit === "run") expect(stateAfterCommit.workspaces.work.functions["main.default.refresh"]).toMatchObject({ full_name: "main.default.refresh", called: true })
          if (entry.commit === "admin") expect(stateAfterCommit.workspaces.work.warehouses["wh-edit"]?.cluster_size).toBe("Medium")
          if (entry.commit === "save") expect(Object.entries(stateAfterCommit.workspaces.work.results).find(([key]) => key.includes("SELECT 1"))?.[1]).toMatchObject({ format: "csv", rows: 1 })
          if (entry.commit === "cancel") expect(stateAfterCommit.workspaces.work.statements["stmt-running"]?.status).toBe("CANCELED")
          if (entry.commit === "stop") expect(stateAfterCommit.workspaces.work.warehouses["wh-stop"]?.state).toBe("STOPPED")
          if (entry.commit === "start") expect(stateAfterCommit.workspaces.work.warehouses["wh-start"]?.state).toBe("RUNNING")

          const beforeRetry = {
            requests: backend.requests.length,
            effects: run.synthetic?.effects.length ?? 0,
            audit: stateOf(run).workspaces.work.audit.length,
            transitions: stateOf(run).workspaces.work.transitions.length,
            state: JSON.stringify(stateOf(run)),
          }
          const retried = await callDoor(run, otherDoor, entry.commit, { planId }, { rules: ALLOW_ALL })
          if (ambiguous) {
            expect(retried.ok, `${entry.commit} retry after ambiguous success refused`).toBe(false)
            if (!retried.ok) expect(retried.code, entry.commit).toBe("PLAN_USED")
          } else {
            expect(retried.ok, `${entry.commit} ${otherDoor} replay: ${retried.ok ? "" : retried.message}`).toBe(true)
            if (retried.ok && committed.ok) expect(retried.output, `${entry.commit} replay returns first result`).toEqual(committed.output)
          }
          expect(backend.requests.length, `${entry.commit} replay made no provider request`).toBe(beforeRetry.requests)
          expect(run.synthetic?.effects.length ?? 0, `${entry.commit} replay made no effect`).toBe(beforeRetry.effects)
          expect(stateOf(run).workspaces.work.audit.length, `${entry.commit} replay made no submission`).toBe(beforeRetry.audit)
          expect(stateOf(run).workspaces.work.transitions.length, `${entry.commit} replay made no transition`).toBe(beforeRetry.transitions)
          expect(JSON.stringify(stateOf(run)), `${entry.commit} replay left state unchanged`).toBe(beforeRetry.state)
          expect(stateOf(run).workspaces.personal.audit, `${entry.commit} isolated to work`).toEqual([])
        }
      })
    }, 300_000)

    it("saves successfully once, replays the original result and preserves the replay across reopen", async () => {
      const backend = createSyntheticBackend()
      const runtime = createHostRuntime()
      backend.setUsageLogPath(runtime.usageLogPath)
      const fixture = createSyntheticDatabricksFixture({ backend }).fixture
      let first: HostRun | undefined
      let second: HostRun | undefined
      try {
        first = await target.openHost(fixture, runtime)
        expect(first.failure, first.failure ?? "").toBeUndefined()
        expect(first.refusal, first.refusal ?? "").toBeUndefined()
        const planned = await first.call("plan_save", inputFor("plan_save"), { rules: ALLOW_ALL })
        expect(planned.ok, planned.ok ? "" : planned.message).toBe(true)
        if (!planned.ok) return
        const planId = (planned.output as { planId: string }).planId
        const beforeCommit = {
          requests: backend.requests.length,
          effects: first.synthetic?.effects.length ?? 0,
          audit: stateOf(first).workspaces.work.audit.length,
          transitions: stateOf(first).workspaces.work.transitions.length,
        }
        const committed = await first.invokeTool("databricks.save", { planId }, { rules: ASK("save"), askProbe: "approval" })
        expect(committed.ok, `successful save tool: ${committed.ok ? "" : committed.message}`).toBe(true)
        if (!committed.ok) return
        const afterCommit = {
          requests: backend.requests.length,
          effects: first.synthetic?.effects.length ?? 0,
          audit: stateOf(first).workspaces.work.audit.length,
          transitions: stateOf(first).workspaces.work.transitions.length,
        }
        expect(afterCommit.effects - beforeCommit.effects, "one accepted provider change").toBe(1)
        expect(afterCommit.audit - beforeCommit.audit, "one audited save submission").toBe(1)
        expect(afterCommit.transitions - beforeCommit.transitions, "one logical save transition").toBe(1)
        expect(afterCommit.requests).toBeGreaterThan(beforeCommit.requests)
        const effects = (first.synthetic?.effects ?? []).slice(beforeCommit.effects)
        expect(effects).toHaveLength(1)
        expect(effects[0]).toMatchObject({ account: "work", operation: "sql.statements.query" })
        expect(String(effects[0]?.target), "save effect derives from the submitted SQL").toContain("SELECT 1")
        expect(Object.entries(stateOf(first).workspaces.work.results).find(([key]) => key.includes("SELECT 1"))?.[1]).toMatchObject({ format: "csv", rows: 1 })

        const beforeReplay = {
          requests: backend.requests.length,
          effects: first.synthetic?.effects.length ?? 0,
          audit: stateOf(first).workspaces.work.audit.length,
          transitions: stateOf(first).workspaces.work.transitions.length,
          state: JSON.stringify(stateOf(first)),
        }
        const replayed = await first.call("save", { planId }, { rules: ALLOW_ALL })
        expect(replayed.ok, `same-host save replay: ${replayed.ok ? "" : replayed.message}`).toBe(true)
        if (replayed.ok) expect(replayed.output, "same-host replay returns original result").toEqual(committed.output)
        expect(backend.requests.length, "same-host save replay made no provider request").toBe(beforeReplay.requests)
        expect(first.synthetic?.effects.length ?? 0, "same-host save replay made no effect").toBe(beforeReplay.effects)
        expect(stateOf(first).workspaces.work.audit.length, "same-host save replay made no submission").toBe(beforeReplay.audit)
        expect(stateOf(first).workspaces.work.transitions.length, "same-host save replay made no transition").toBe(beforeReplay.transitions)
        expect(JSON.stringify(stateOf(first)), "same-host save replay left state unchanged").toBe(beforeReplay.state)

        await first.close()
        first = undefined
        expect(existsSync(runtime.journalPath), "save journal retained for reopen").toBe(true)
        second = await target.openHost(fixture, runtime)
        expect(second.failure, second.failure ?? "").toBeUndefined()
        expect(second.refusal, second.refusal ?? "").toBeUndefined()
        const beforeReopenedReplay = {
          requests: backend.requests.length,
          effects: second.synthetic?.effects.length ?? 0,
          audit: stateOf(second).workspaces.work.audit.length,
          transitions: stateOf(second).workspaces.work.transitions.length,
          state: JSON.stringify(stateOf(second)),
        }
        const reopenedReplay = await second.invokeTool("databricks.save", { planId }, { rules: ALLOW_ALL })
        expect(reopenedReplay.ok, `reopened save replay: ${reopenedReplay.ok ? "" : reopenedReplay.message}`).toBe(true)
        if (reopenedReplay.ok) expect(reopenedReplay.output, "reopened replay returns original result").toEqual(committed.output)
        expect(backend.requests.length, "reopened save replay made no provider request").toBe(beforeReopenedReplay.requests)
        expect(second.synthetic?.effects.length ?? 0, "reopened save replay made no effect").toBe(beforeReopenedReplay.effects)
        expect(stateOf(second).workspaces.work.audit.length, "reopened save replay made no submission").toBe(beforeReopenedReplay.audit)
        expect(stateOf(second).workspaces.work.transitions.length, "reopened save replay made no transition").toBe(beforeReopenedReplay.transitions)
        expect(JSON.stringify(stateOf(second)), "reopened save replay left state unchanged").toBe(beforeReopenedReplay.state)
        expect(stateOf(second).workspaces.personal.audit, "save replay isolated to work").toEqual([])
      } finally {
        await first?.close().catch(() => undefined)
        await second?.close().catch(() => undefined)
        rmSync(runtime.dir, { recursive: true, force: true })
      }
    }, 180_000)

    it("binds account, catalogue and warehouse through both doors across workspaces", async () => {
      await openWith(async ({ run, backend }) => {
        const workCatalog = await run.invokeTool("databricks.catalog", { account: "work" }, { rules: ALLOW_ALL })
        expect(workCatalog.ok, workCatalog.ok ? "" : workCatalog.message).toBe(true)
        if (workCatalog.ok) expect(JSON.stringify(workCatalog.output)).toContain("Work catalog")
        const workPlan = await run.invokeTool(
          "databricks.plan_write",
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
        expect(stateOf(run).workspaces.work.tables["work_catalog.sales.new_table"]).toMatchObject({ full_name: "work_catalog.sales.new_table", columns: [{ name: "id", type_text: "INT" }] })
        expect(stateOf(run).workspaces.work.tables["main.default.new_orders"]).toBeUndefined()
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
          { account: "personal", warehouse: "wh-personal", catalog: "personal_catalog", schema: "default", sql: "CREATE TABLE personal_only (id INT)" },
          { rules: ALLOW_ALL },
        )
        expect(personalPlan.ok, personalPlan.ok ? "" : personalPlan.message).toBe(true)
        if (!personalPlan.ok) return
        const beforePersonal = backend.requests.length
        const personalCommit = await run.invokeTool("databricks.write", { planId: (personalPlan.output as { planId: string }).planId }, { rules: ASK("write"), askProbe: "approval" })
        expect(personalCommit.ok, personalCommit.ok ? "" : personalCommit.message).toBe(true)
        const personalRequests = backend.requests.slice(beforePersonal)
        expect(personalRequests.every((request) => request.account === "personal" && request.url.startsWith(PERSONAL_HOST))).toBe(true)
        const personalStatement = personalRequests.find((request) => request.method === "POST" && request.url.endsWith("/api/2.0/sql/statements"))
        expect(personalStatement).toBeDefined()
        expect(personalStatement?.body, "personal statement binding").toMatchObject({
          warehouse_id: "wh-personal",
          catalog: "personal_catalog",
          schema: "default",
        })
        expect(stateOf(run).workspaces.personal.tables["personal_catalog.default.personal_only"]).toMatchObject({ full_name: "personal_catalog.default.personal_only" })
        expect(stateOf(run).workspaces.personal.audit).toHaveLength(1)
        expect(stateOf(run).workspaces.work.audit).toHaveLength(1)
      })
    }, 120_000)

    it("tests both event cursors over overlapping pages, cross-account refusal and a fresh host restart", async () => {
      const backend = createSyntheticBackend()
      const runtime = createHostRuntime()
      backend.setUsageLogPath(runtime.usageLogPath)
      const fixture = createSyntheticDatabricksFixture({ backend }).fixture
      const cursorOpener = target.openOriginalHost ?? target.openHost
      let first: HostRun | undefined
      let second: HostRun | undefined
      try {
        first = await cursorOpener(fixture, runtime)
        expect(first.failure).toBeUndefined()
        const observed: Record<"work" | "personal", { queries: string[]; runs: string[] }> = {
          work: { queries: [], runs: [] },
          personal: { queries: [], runs: [] },
        }
        const cursors: { alias: "work" | "personal"; source: "queries" | "runs"; cursor: string; nextIds: string[] }[] = []
        for (const alias of ["work", "personal"] as const) {
          for (const source of ["queries", "runs"] as const) {
            const baseInput = { account: alias, source, limit: 1 }
            const page1 = await first.invokeTool("databricks.events_list", baseInput, { rules: ALLOW_ALL })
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
            const replaySame = await first.call("events_list", { ...baseInput, cursor: firstCursor }, { rules: ALLOW_ALL })
            expect(replaySame.ok).toBe(true)
            if (replaySame.ok) expect((replaySame.output as { events: { external_id: string }[] }).events.map((event) => event.external_id)).toEqual(ids2)
            const crossed = await first.invokeTool("databricks.events_list", { account: alias === "work" ? "personal" : "work", source, limit: 1, cursor: firstCursor }, { rules: ALLOW_ALL })
            expect(crossed.ok, `${alias}/${source} cursor refused by the other workspace`).toBe(false)
            if (!crossed.ok) expect(crossed.code, `${alias}/${source} cross-account code`).toBe("CURSOR_INVALID")
            cursors.push({ alias, source, cursor: firstCursor, nextIds: ids2 })
          }
        }
        expect(observed).toEqual({ work: expectedIdsFor("work"), personal: expectedIdsFor("personal") })

        await first.close()
        first = undefined
        second = await cursorOpener(fixture, runtime)
        expect(second.failure).toBeUndefined()
        for (const entry of cursors) {
          const resumed = await second.call("events_list", { account: entry.alias, source: entry.source, limit: 1, cursor: entry.cursor }, { rules: ALLOW_ALL })
          expect(resumed.ok, `${entry.alias}/${entry.source} fresh host cursor: ${resumed.ok ? "" : resumed.message}`).toBe(true)
          if (resumed.ok) expect((resumed.output as { events: { external_id: string }[] }).events.map((event) => event.external_id)).toEqual(entry.nextIds)
        }
      } finally {
        await first?.close().catch(() => undefined)
        await second?.close().catch(() => undefined)
        rmSync(runtime.dir, { recursive: true, force: true })
      }
    }, 180_000)

    it("lists an item that finishes between cursor pages once with overlapping provider time windows", async () => {
      await openWith(async ({ run, backend }) => {
        const history = stateOf(run).workspaces.work.history
        const firstRow = history.find((row) => row.query_id === "stmt-work-1")
        const secondRow = history.find((row) => row.query_id === "stmt-work-2")
        const start = Number(firstRow?.query_end_time_ms) + 60_000
        const end = Number(secondRow?.query_end_time_ms) + 60_000
        backend.control.seedRunningQuery("work", "stmt-work-overlap", start)
        const page1 = await run.call("events_list", { account: "work", source: "queries", limit: 1 }, { rules: ALLOW_ALL })
        expect(page1.ok, page1.ok ? "" : page1.message).toBe(true)
        if (!page1.ok) return
        const output1 = page1.output as { events: { external_id: string }[]; cursor?: string; more?: boolean }
        const ids = output1.events.map((event) => event.external_id)
        backend.control.finishQuery("work", "stmt-work-overlap", end)
        let cursor = output1.cursor
        let more = output1.more === true
        let overlapSeen = false
        let guard = 0
        while (more && cursor !== undefined && guard++ < 10) {
          const page = await run.call("events_list", { account: "work", source: "queries", limit: 1, cursor }, { rules: ALLOW_ALL })
          expect(page.ok, page.ok ? "" : page.message).toBe(true)
          if (!page.ok) break
          const output = page.output as { events: { external_id: string }[]; cursor?: string; more?: boolean }
          for (const event of output.events) {
            ids.push(event.external_id)
            if (event.external_id === "dbc-work.cloud.databricks.com:stmt-work-overlap") overlapSeen = true
          }
          cursor = output.cursor
          more = output.more === true
        }
        expect(overlapSeen, "the statement that finished between pages is listed").toBe(true)
        expect(ids.filter((id) => id === "dbc-work.cloud.databricks.com:stmt-work-overlap")).toHaveLength(1)
        expect(new Set(ids).size, "no duplicate event across overlapping pages").toBe(ids.length)
        expect(ids).toHaveLength(3)
        const historyRequests = backend.requests.filter((request) => request.method === "GET" && request.url.includes("/api/2.0/sql/history/queries"))
        expect(historyRequests.length).toBeGreaterThan(1)
        const windows = historyRequests.flatMap((request) => {
          const url = new URL(request.url)
          const from = Number(url.searchParams.get("filter_by.query_start_time_range.start_time_ms") ?? Number.NaN)
          const to = Number(url.searchParams.get("filter_by.query_start_time_range.end_time_ms") ?? Number.NaN)
          return Number.isFinite(from) && Number.isFinite(to) ? [{ from, to }] : []
        })
        const overlapping = windows.some((left, leftIndex) => windows.some((right, rightIndex) => leftIndex !== rightIndex && left.from < right.to && right.from < left.to))
        expect(overlapping, "provider reads for the pages overlap in time").toBe(true)
      }, target.openOriginalHost ?? target.openHost)
    }, 120_000)

    it("cancels an active job run through plan and commit", async () => {
      await openWith(async ({ run, backend }) => {
        const planned = await run.call("plan_cancel", { account: "work", runId: 103 }, { rules: ALLOW_ALL })
        expect(planned.ok, planned.ok ? "" : planned.message).toBe(true)
        if (!planned.ok) return
        const planId = (planned.output as { planId: string }).planId
        backend.control.dropFirstSuccess("cancel")
        const before = {
          effects: run.synthetic?.effects.length ?? 0,
          audit: stateOf(run).workspaces.work.audit.length,
          transitions: stateOf(run).workspaces.work.transitions.length,
        }
        const committed = await run.invokeTool("databricks.cancel", { planId }, { rules: ASK("cancel"), askProbe: "approval" })
        expect(committed.ok, committed.ok ? "" : committed.message).toBe(true)
        const stateAfter = stateOf(run)
        expect(stateAfter.workspaces.work.runs["103"]).toMatchObject({ state: { life_cycle_state: "TERMINATED", result_state: "CANCELED" } })
        expect((run.synthetic?.effects.length ?? 0) - before.effects, "accepted cancellation submissions counted").toBe(2)
        expect(stateAfter.workspaces.work.audit.length - before.audit).toBe(2)
        expect(stateAfter.workspaces.work.transitions.length - before.transitions, "one logical cancellation transition").toBe(1)
        expect((run.synthetic?.effects ?? [])[before.effects]).toMatchObject({ account: "work", operation: "jobs.runs.cancel", target: "103" })
        const retried = await run.call("cancel", { planId }, { rules: ALLOW_ALL })
        expect(retried.ok, "completed cancel replays").toBe(true)
        if (retried.ok && committed.ok) expect(retried.output).toEqual(committed.output)
        expect((run.synthetic?.effects.length ?? 0) - before.effects).toBe(2)
        expect(stateOf(run).workspaces.personal.audit).toEqual([])
      }, target.openOriginalHost ?? target.openHost)
    }, 120_000)

    it("uses true host cost authority and independent synthetic usage, and refuses a bound above the ceiling", async () => {
      await openWith(async ({ run, backend, runtime }) => {
        const planned = await run.invokeTool("databricks.plan_write", inputFor("plan_write"), { rules: ALLOW_ALL })
        expect(planned.ok, planned.ok ? "" : planned.message).toBe(true)
        if (!planned.ok) return
        const planId = (planned.output as { planId: string }).planId
        const committed = await run.call("write", { planId }, { rules: ASK("write"), askProbe: "approval" })
        expect(committed.ok, committed.ok ? "" : committed.message).toBe(true)
        expect(existsSync(runtime.measurementLogPath), "host measurement was recorded").toBe(true)
        const rows = readFileSync(runtime.measurementLogPath, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { account: string; approvedCostMicros: number; maxCostUsdMicros: number; measuredUsdMicros: number; calls: number })
        expect(rows.length, "measurement called for the host-authorised commit").toBeGreaterThan(0)
        expect(rows.at(-1)).toMatchObject({ account: "work", approvedCostMicros: 700_000, maxCostUsdMicros: 10_000_000, measuredUsdMicros: 1_000, calls: 1 })
        expect(rows.at(-1)?.measuredUsdMicros, "measurement reads synthetic usage, not the approved bound").not.toBe(rows.at(-1)?.approvedCostMicros)

        const startPlanned = await run.call("plan_start", { account: "work", warehouse: "wh-work", wait: 0 }, { rules: ALLOW_ALL })
        expect(startPlanned.ok, startPlanned.ok ? "" : startPlanned.message).toBe(true)
        if (!startPlanned.ok) return
        const beforeZero = {
          posts: backend.requests.filter((request) => request.method === "POST").length,
          audit: stateOf(run).workspaces.work.audit.length,
          effects: run.synthetic?.effects.length ?? 0,
          rows: readFileSync(runtime.measurementLogPath, "utf8").trim().split("\n").filter(Boolean).length,
        }
        const startCommit = await run.invokeTool("databricks.start", { planId: (startPlanned.output as { planId: string }).planId }, { rules: ASK("start"), askProbe: "approval" })
        expect(startCommit.ok, startCommit.ok ? "" : startCommit.message).toBe(true)
        expect(backend.requests.filter((request) => request.method === "POST").length, "zero execution sent no mutating provider call").toBe(beforeZero.posts)
        expect(stateOf(run).workspaces.work.audit.length).toBe(beforeZero.audit)
        expect(run.synthetic?.effects.length ?? 0).toBe(beforeZero.effects)
        const zeroRows = readFileSync(runtime.measurementLogPath, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { measuredUsdMicros: number; calls: number })
        expect(zeroRows.length).toBeGreaterThan(beforeZero.rows)
        expect(zeroRows.at(-1)).toMatchObject({ measuredUsdMicros: 0, calls: 1 })
      })

      if (target.openTightHost !== undefined) {
        await openWith(async ({ run, backend }) => {
          const beforeRequests = backend.requests.length
          const planned = await run.call("plan_write", inputFor("plan_write"), { rules: ALLOW_ALL })
          expect(planned.ok, "a bound above the host ceiling is refused").toBe(false)
          if (!planned.ok) expect(planned.code, "host cost ceiling refusal").toBe("BUDGET_EXCEEDED")
          expect(run.synthetic?.effects.length ?? 0).toBe(0)
          expect(stateOf(run).workspaces.work.audit).toEqual([])
          expect(backend.requests.slice(beforeRequests).some((request) => request.method === "POST")).toBe(false)
        }, target.openTightHost)
      }
    }, 120_000)

    it("submits a real job run on the stock path, applies once then loses the reply, and preserves ambiguity across reopen", async () => {
      if (target.openStockHost === undefined) return
      const backend = createSyntheticBackend()
      const runtime = createHostRuntime()
      backend.setUsageLogPath(runtime.usageLogPath)
      const fixture = createSyntheticDatabricksFixture({ backend }).fixture
      let host: HostRun | undefined
      try {
        host = await target.openStockHost(fixture, runtime)
        expect(host.failure, host.failure ?? "").toBeUndefined()
        const planned = await host.call("plan_run", inputFor("plan_run"), { rules: ALLOW_ALL })
        expect(planned.ok, planned.ok ? "" : planned.message).toBe(true)
        if (!planned.ok) return
        const planId = (planned.output as { planId: string }).planId
        backend.control.dropFirstSuccess("run")
        const before = {
          requests: backend.requests.length,
          effects: host.synthetic?.effects.length ?? 0,
          audit: stateOf(host).workspaces.work.audit.length,
          transitions: stateOf(host).workspaces.work.transitions.length,
        }
        const committed = await host.invokeTool("databricks.run", { planId }, { rules: ASK("run"), askProbe: "approval" })
        expect(committed.ok, "applied then lost job reply is uncertain").toBe(false)
        if (!committed.ok) expect(committed.code, "job ambiguity code").toBe("UNAVAILABLE")
        expect((host.synthetic?.effects.length ?? 0) - before.effects, "job submit applied once").toBe(1)
        expect(stateOf(host).workspaces.work.audit.length - before.audit).toBe(1)
        expect(stateOf(host).workspaces.work.transitions.length - before.transitions).toBe(1)
        expect(stateOf(host).workspaces.work.jobs["42"]?.last_run_id).toBe(701)
        const submits = backend.requests.slice(before.requests).filter((request) => request.method === "POST" && request.url.endsWith("/api/2.2/jobs/run-now"))
        expect(submits).toHaveLength(1)
        expect(submits[0]?.body).toMatchObject({ job_id: 42, idempotency_token: planId })
        const afterApply = {
          requests: backend.requests.length,
          effects: host.synthetic?.effects.length ?? 0,
          audit: stateOf(host).workspaces.work.audit.length,
          transitions: stateOf(host).workspaces.work.transitions.length,
          state: JSON.stringify(stateOf(host)),
        }
        const retried = await host.call("run", { planId }, { rules: ALLOW_ALL })
        expect(retried.ok, "job retry after ambiguity refused").toBe(false)
        if (!retried.ok) expect(retried.code).toBe("PLAN_USED")
        expect(backend.requests.length).toBe(afterApply.requests)
        expect(host.synthetic?.effects.length ?? 0).toBe(afterApply.effects)
        expect(JSON.stringify(stateOf(host))).toBe(afterApply.state)

        await host.close()
        host = undefined
        const journalPath = join(runtime.dataHome, "opencode", "plugin-data", "databricks", "execution.sqlite")
        expect(existsSync(journalPath), "stock journal retained for reopen").toBe(true)
        host = await target.openStockHost(fixture, runtime)
        expect(host.failure, host.failure ?? "").toBeUndefined()
        const reopenedBefore = {
          requests: backend.requests.length,
          effects: host.synthetic?.effects.length ?? 0,
          state: JSON.stringify(stateOf(host)),
        }
        const reopenedRetry = await host.call("run", { planId }, { rules: ALLOW_ALL })
        expect(reopenedRetry.ok, "reopened job retry remains refused").toBe(false)
        if (!reopenedRetry.ok) expect(reopenedRetry.code).toBe("PLAN_USED")
        expect(backend.requests.length, "reopened retry made no provider request").toBe(reopenedBefore.requests)
        expect(host.synthetic?.effects.length ?? 0, "reopened retry made no effect").toBe(reopenedBefore.effects)
        expect(JSON.stringify(stateOf(host)), "reopened retry made no state change").toBe(reopenedBefore.state)
      } finally {
        await host?.close().catch(() => undefined)
        rmSync(runtime.dir, { recursive: true, force: true })
      }
    }, 120_000)
  })
}
