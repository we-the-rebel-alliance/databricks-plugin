/**
 * Host-level restart proof on a retained isolated SQLite journal: the real embedded host is closed and reopened in a
 * new worker process with the same journal, backend and runtime paths. No provider, credential or model is used.
 */
import { existsSync, readFileSync, rmSync, statSync } from "node:fs"
import { describe, expect, it } from "vitest"
import type { HostRun } from "@we-the-rebel-alliance/plugin-contract/kit"
import { createHostRuntime, setJournalNow } from "./host-runtime.js"
import { EXPECTED_EFFECT, EXPECTED_SUBMISSIONS, hostInputFor, inputFor, PLAN_CASES, type QualificationTarget } from "./qualification-suite.js"
import { createSyntheticBackend, createSyntheticDatabricksFixture, type SyntheticState } from "./synthetic-databricks.js"

const ALLOW_ALL = [{ action: "*", resource: "*", effect: "allow" as const }]
const ASK = (method: string) => [{ action: `databricks.${method}`, resource: "*", effect: "ask" as const }]
type Door = "rpc" | "tool"
type Answer = { readonly ok: true; readonly output: unknown } | { readonly ok: false; readonly code: string; readonly message: string }

async function callDoor(run: HostRun, door: Door, method: string, input: unknown, options: { readonly rules?: readonly { action: string; resource: string; effect: "allow" | "allow" | "ask" | "deny" }[]; readonly askProbe?: "normal" | "refusal" | "approval" | "repeat" | "uncertain" } = {}): Promise<Answer> {
  return door === "tool" ? run.invokeTool(`databricks.${method}`, input, options) : run.call(method, input, options)
}

const stateOf = (run: HostRun): SyntheticState => run.synthetic?.state as unknown as SyntheticState

export function defineHostRestartSuite(label: string, target: QualificationTarget): void {
  describe(label, () => {
    it("reopens the retained SQLite journal on a fresh host for all ten writes and controls", async () => {
      const backend = createSyntheticBackend()
      const runtime = createHostRuntime()
      backend.setUsageLogPath(runtime.usageLogPath)
      const fixture = createSyntheticDatabricksFixture({ backend }).fixture
      let first: HostRun | undefined
      let second: HostRun | undefined
      try {
        first = await target.openHost(fixture, runtime)
        expect(first.failure, first.failure ?? "").toBeUndefined()
        const entries: {
          readonly commit: (typeof PLAN_CASES)[number]["commit"]
          readonly planId: string
          readonly output: unknown
          readonly ambiguous: boolean
          readonly door: Door
          readonly otherDoor: Door
        }[] = []
        for (const [index, entry] of PLAN_CASES.entries()) {
          await first.synthetic?.resetState()
          const door: Door = index % 2 === 0 ? "rpc" : "tool"
          const otherDoor: Door = door === "rpc" ? "tool" : "rpc"
          const planned = await callDoor(first, door, entry.plan, hostInputFor(entry.plan), { rules: ALLOW_ALL })
          expect(planned.ok, `${entry.plan} ${door}: ${planned.ok ? "" : planned.message}`).toBe(true)
          if (!planned.ok) continue
          const planId = (planned.output as { planId: string }).planId
          backend.control.dropFirstSuccess(entry.commit)
          const before = {
            requests: backend.requests.length,
            effects: first.synthetic?.effects.length ?? 0,
            audit: stateOf(first).workspaces.work.audit.length,
            transitions: stateOf(first).workspaces.work.transitions.length,
          }
          const committed = await callDoor(first, door, entry.commit, { planId }, { rules: ASK(entry.commit), askProbe: "approval" })
          const ambiguous = entry.commit === "save"
          if (ambiguous) {
            expect(committed.ok, `${entry.commit} dropped success is uncertain`).toBe(false)
            if (!committed.ok) expect(committed.code, entry.commit).toBe("UNAVAILABLE")
          } else {
            expect(committed.ok, `${entry.commit} ${door}: ${committed.ok ? "" : committed.message}`).toBe(true)
          }
          const submissions = EXPECTED_SUBMISSIONS[entry.commit]
          expect((first.synthetic?.effects.length ?? 0) - before.effects, `${entry.commit} accepted submissions`).toBe(submissions)
          expect(stateOf(first).workspaces.work.audit.length - before.audit, `${entry.commit} audited submissions`).toBe(submissions)
          expect(stateOf(first).workspaces.work.transitions.length - before.transitions, `${entry.commit} one transition`).toBe(1)
          expect(backend.requests.length).toBeGreaterThan(before.requests)
          const expected = entry.commit === "run" ? { operation: "sql.statements.change", target: "main.default.refresh" } : EXPECTED_EFFECT[entry.commit]
          for (const effect of (first.synthetic?.effects ?? []).slice(before.effects)) {
            expect(effect.account).toBe("work")
            expect(effect.operation).toBe(expected.operation)
            if (entry.commit === "save") expect(String(effect.target)).toContain("SELECT 1")
            else expect(effect.target).toBe(expected.target)
          }
          entries.push({ commit: entry.commit, planId, output: committed.ok ? committed.output : undefined, ambiguous, door, otherDoor })
        }
        await first.close()
        first = undefined
        expect(existsSync(runtime.journalPath), "retained journal exists after host shutdown").toBe(true)
        expect(statSync(runtime.journalPath).size, "retained journal holds plans").toBeGreaterThan(0)
        const requestsBeforeReopen = backend.requests.length
        second = await target.openHost(fixture, runtime)
        expect(second.failure, second.failure ?? "").toBeUndefined()
        for (const entry of entries) {
          const before = {
            requests: backend.requests.length,
            effects: second.synthetic?.effects.length ?? 0,
            state: JSON.stringify(stateOf(second)),
          }
          const retried = await callDoor(second, entry.otherDoor, entry.commit, { planId: entry.planId }, { rules: ALLOW_ALL })
          if (entry.ambiguous) {
            expect(retried.ok, `${entry.commit} reopened retry stays ambiguous`).toBe(false)
            if (!retried.ok) expect(retried.code, entry.commit).toBe("PLAN_USED")
          } else {
            expect(retried.ok, `${entry.commit} reopened replay: ${retried.ok ? "" : retried.message}`).toBe(true)
            if (retried.ok) expect(retried.output, `${entry.commit} reopened replay returns first result`).toEqual(entry.output)
          }
          expect(backend.requests.length, `${entry.commit} reopened replay made no request`).toBe(before.requests)
          expect(second.synthetic?.effects.length ?? 0, `${entry.commit} reopened replay made no effect`).toBe(before.effects)
          expect(JSON.stringify(stateOf(second)), `${entry.commit} reopened replay left state unchanged`).toBe(before.state)
        }
        expect(backend.requests.length).toBe(requestsBeforeReopen)
      } finally {
        await first?.close().catch(() => undefined)
        await second?.close().catch(() => undefined)
        rmSync(runtime.dir, { recursive: true, force: true })
      }
    }, 300_000)

    it("reopens both aliases with their retained bindings on a fresh host", async () => {
      const backend = createSyntheticBackend()
      const runtime = createHostRuntime()
      backend.setUsageLogPath(runtime.usageLogPath)
      const fixture = createSyntheticDatabricksFixture({ backend }).fixture
      let first: HostRun | undefined
      let second: HostRun | undefined
      try {
        first = await target.openHost(fixture, runtime)
        const workPlan = await first.call("plan_write", { account: "work", warehouse: "wh-work", catalog: "work_catalog", schema: "sales", sql: "CREATE TABLE new_table (id INT)" }, { rules: ALLOW_ALL })
        const personalPlan = await first.invokeTool("databricks.plan_write", { account: "personal", warehouse: "wh-personal", catalog: "personal_catalog", schema: "default", sql: "CREATE TABLE personal_only (id INT)" }, { rules: ALLOW_ALL })
        expect(workPlan.ok, workPlan.ok ? "" : workPlan.message).toBe(true)
        expect(personalPlan.ok, personalPlan.ok ? "" : personalPlan.message).toBe(true)
        if (!workPlan.ok || !personalPlan.ok) return
        const workId = (workPlan.output as { planId: string }).planId
        const personalId = (personalPlan.output as { planId: string }).planId
        await first.close()
        first = undefined
        const beforeRestart = backend.requests.length
        second = await target.openHost(fixture, runtime)
        const workCommit = await second.invokeTool("databricks.write", { planId: workId }, { rules: ASK("write"), askProbe: "approval" })
        const personalCommit = await second.call("write", { planId: personalId }, { rules: ASK("write"), askProbe: "approval" })
        expect(workCommit.ok, workCommit.ok ? "" : workCommit.message).toBe(true)
        expect(personalCommit.ok, personalCommit.ok ? "" : personalCommit.message).toBe(true)
        const statements = backend.requests.slice(beforeRestart).filter((request) => request.method === "POST" && request.url.endsWith("/api/2.0/sql/statements"))
        expect(statements).toHaveLength(2)
        const workStatement = statements.find((request) => request.account === "work")
        const personalStatement = statements.find((request) => request.account === "personal")
        expect(workStatement?.url.startsWith("https://dbc-work.cloud.databricks.com")).toBe(true)
        expect(personalStatement?.url.startsWith("https://dbc-personal.cloud.databricks.com")).toBe(true)
        expect(workStatement?.body).toMatchObject({ warehouse_id: "wh-work", catalog: "work_catalog", schema: "sales" })
        expect(personalStatement?.body).toMatchObject({ warehouse_id: "wh-personal", catalog: "personal_catalog", schema: "default" })
        expect(stateOf(second).workspaces.work.tables["work_catalog.sales.new_table"]).toMatchObject({ full_name: "work_catalog.sales.new_table" })
        expect(stateOf(second).workspaces.personal.tables["personal_catalog.default.personal_only"]).toMatchObject({ full_name: "personal_catalog.default.personal_only" })
        expect(stateOf(second).workspaces.work.audit).toHaveLength(1)
        expect(stateOf(second).workspaces.personal.audit).toHaveLength(1)
      } finally {
        await first?.close().catch(() => undefined)
        await second?.close().catch(() => undefined)
        rmSync(runtime.dir, { recursive: true, force: true })
      }
    }, 180_000)

    it("refuses a plan whose account is missing after reopening the host", async () => {
      const backend = createSyntheticBackend()
      const runtime = createHostRuntime()
      backend.setUsageLogPath(runtime.usageLogPath)
      const fixture = createSyntheticDatabricksFixture({ backend }).fixture
      let first: HostRun | undefined
      let reopened: HostRun | undefined
      try {
        first = await target.openHost(fixture, runtime)
        const planned = await first.call("plan_write", inputFor("plan_write", "work"), { rules: ALLOW_ALL })
        expect(planned.ok, planned.ok ? "" : planned.message).toBe(true)
        if (!planned.ok) return
        const planId = (planned.output as { planId: string }).planId
        await first.close()
        first = undefined
        const before = { requests: backend.requests.length }
        const personalOnly = createSyntheticDatabricksFixture({ backend, aliases: ["personal"] }).fixture
        reopened = await target.openHost(personalOnly, runtime)
        expect(reopened.failure, reopened.failure ?? "").toBeUndefined()
        const missing = await reopened.call("write", { planId }, { rules: ALLOW_ALL })
        expect(missing.ok, "missing account refused after reopen").toBe(false)
        if (!missing.ok) expect(missing.code, "missing account code").toBe("ACCOUNT_UNKNOWN")
        expect(backend.requests.length, "missing account made no provider request").toBe(before.requests)
        expect(backend.requests.some((request) => request.account === "personal")).toBe(false)
        expect(reopened.synthetic?.effects.length ?? 0).toBe(0)
        expect(stateOf(reopened).workspaces.work.audit).toEqual([])
        expect(stateOf(reopened).workspaces.personal.audit).toEqual([])
      } finally {
        await first?.close().catch(() => undefined)
        await reopened?.close().catch(() => undefined)
        rmSync(runtime.dir, { recursive: true, force: true })
      }
    }, 180_000)

    it("refuses a plan whose authority expired while the host was closed", async () => {
      const backend = createSyntheticBackend()
      const runtime = createHostRuntime()
      backend.setUsageLogPath(runtime.usageLogPath)
      const fixture = createSyntheticDatabricksFixture({ backend }).fixture
      let first: HostRun | undefined
      let reopened: HostRun | undefined
      try {
        const t0 = Number(readFileSync(runtime.nowFile, "utf8").trim())
        first = await target.openHost(fixture, runtime)
        const planned = await first.call("plan_write", inputFor("plan_write", "work"), { rules: ALLOW_ALL })
        expect(planned.ok, planned.ok ? "" : planned.message).toBe(true)
        if (!planned.ok) return
        const planId = (planned.output as { planId: string }).planId
        await first.close()
        first = undefined
        setJournalNow(runtime, t0 + 16 * 60_000)
        const before = { requests: backend.requests.length }
        reopened = await target.openHost(fixture, runtime)
        expect(reopened.failure, reopened.failure ?? "").toBeUndefined()
        const expired = await reopened.call("write", { planId }, { rules: ALLOW_ALL })
        expect(expired.ok, "expired authority refused after reopen").toBe(false)
        if (!expired.ok) expect(["PLAN_INVALID", "PLAN_USED"], "expired authority code").toContain(expired.code)
        expect(backend.requests.length, "expired authority made no provider request").toBe(before.requests)
        expect(backend.requests.some((request) => request.account === "personal")).toBe(false)
        expect(reopened.synthetic?.effects.length ?? 0).toBe(0)
        expect(stateOf(reopened).workspaces.work.audit).toEqual([])
        expect(stateOf(reopened).workspaces.personal.audit).toEqual([])
      } finally {
        await first?.close().catch(() => undefined)
        await reopened?.close().catch(() => undefined)
        rmSync(runtime.dir, { recursive: true, force: true })
      }
    }, 180_000)
  })
}
