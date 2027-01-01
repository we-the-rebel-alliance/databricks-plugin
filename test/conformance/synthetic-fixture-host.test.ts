/**
 * Packed-entry host proof for the Databricks programmatic fixture. The entry is byte-checked against committed
 * `dist/index.js`, loaded through the real embedded OpenCode 2.6.7 SDK host and exercised through the registered RPC
 * and tool doors with fresh permission asks, complete exact responses, complete work/personal state, ordered provider
 * operation traces, replay, persisted account storage, restart, and source cursor continuation. No model, live provider,
 * credential, install or generic conformance worker is used.
 */
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, test } from "vitest"
import { makeEvent } from "@we-the-rebel-alliance/plugin-contract/events"
import { manifest } from "../../src/manifest.js"
import { createHostRuntime, setJournalNow } from "../unit/host-runtime.js"
import { applyTransition, effectProblems, expectedResources, transitionProblems } from "./fixture-checks.js"
import {
  DATABRICKS_ACTION_SQL,
  DATABRICKS_FIXTURE_BASE_NOW,
  DATABRICKS_FIXTURE_REFERENCE,
  DATABRICKS_PERSONAL_HOST,
  DATABRICKS_SAVED_QUERY_BINDING,
  DATABRICKS_SAVED_QUERY_SQL,
  DATABRICKS_WORK_HOST,
  DATABRICKS_WRAPPED_SAVE_SQL,
  createFixture,
  databricksFixtureController,
  type DatabricksCommitMethod,
  type DatabricksFixtureAlias,
  type DatabricksFixtureAttempt,
  type DatabricksFixtureState,
  type HistoryRecord,
  type RunRecord,
  type SyntheticProviderFixture,
} from "./synthetic-fixture.js"
import {
  ALLOW_ALL,
  ASK,
  DENY,
  type DatabricksHostRun as HostRun,
  type PackedDatabricksEntry,
  type PromptedAsk,
  disposePackedDatabricksEntry,
  openFixtureHost,
  preparePackedDatabricksEntry,
  type OpenedFixtureHost,
} from "./synthetic-fixture-host.js"

const clone = <T>(value: T): T => structuredClone(value)
const sha = (text: string): string => createHash("sha256").update(text).digest("hex")
const iso = (ms: number): string => new Date(ms).toISOString()

let packed: PackedDatabricksEntry

beforeAll(() => {
  packed = preparePackedDatabricksEntry()
})

afterAll(() => {
  disposePackedDatabricksEntry(packed)
})

type Door = "rpc" | "tool"
type Answer = { readonly ok: true; readonly output: unknown } | { readonly ok: false; readonly code: string; readonly message: string }

async function callDoor(
  run: HostRun,
  door: Door,
  method: string,
  input: unknown,
  options: {
    readonly rules?: readonly { action: string; resource: string; effect: "allow" | "ask" | "deny" }[]
    readonly askProbe?: "normal" | "refusal" | "approval" | "repeat" | "uncertain"
    readonly beforeReply?: (ask: PromptedAsk) => void
  } = {},
): Promise<Answer> {
  return door === "tool" ? run.invokeTool(`databricks.${method}`, input, options) : run.call(method, input, options)
}

const stateOf = (run: HostRun): DatabricksFixtureState => run.synthetic?.state as unknown as DatabricksFixtureState
const stateText = (run: HostRun): string => JSON.stringify(stateOf(run))
const effectsOf = (run: HostRun) => run.synthetic?.effects ?? []
const requestsOf = (run: HostRun) => run.synthetic?.requests ?? []

type TraceStep = {
  readonly route: string
  readonly account: string | undefined
  readonly accepted: boolean
  readonly ok: boolean
  readonly status: number | undefined
  readonly applied: boolean
  readonly effects: number
  readonly error: string | undefined
}

const routeOf = (url: string): string => {
  const parsed = new URL(url)
  const query = [...parsed.searchParams.entries()].sort(([leftKey, leftValue], [rightKey, rightValue]) => leftKey.localeCompare(rightKey) || leftValue.localeCompare(rightValue))
  return query.length === 0 ? parsed.pathname : `${parsed.pathname}?${new URLSearchParams(query).toString()}`
}

const traceOf = (attempts: readonly DatabricksFixtureAttempt[], from: number): readonly TraceStep[] =>
  attempts.slice(from).map((attempt) => ({
    route: `${attempt.method} ${routeOf(attempt.url)}`,
    account: attempt.account,
    accepted: attempt.accepted,
    ok: attempt.ok,
    status: attempt.status,
    applied: attempt.applied,
    effects: attempt.effects,
    error: attempt.error,
  }))

const expectedReadStep = (path: string, options: { readonly query?: Readonly<Record<string, string>>; readonly status?: number; readonly error?: string } = {}): TraceStep => {
  const params = new URLSearchParams(Object.entries(options.query ?? {}).sort(([left], [right]) => left.localeCompare(right)))
  const route = params.size === 0 ? path : `${path}?${params.toString()}`
  const status = options.status ?? 200
  const ok = status < 400
  return {
    route: `GET ${route}`,
    account: "work",
    accepted: ok,
    ok,
    status,
    applied: false,
    effects: 0,
    error: options.error,
  }
}

const getMeStep = (): TraceStep => expectedReadStep("/api/2.0/preview/scim/v2/Me")
const getWarehouseStep = (id: string): TraceStep => expectedReadStep(`/api/2.0/sql/warehouses/${id}`)
const getTableStep = (name: string, exists: boolean): TraceStep =>
  expectedReadStep(`/api/2.1/unity-catalog/tables/${name}`, exists ? {} : { status: 404, error: "RESOURCE_DOES_NOT_EXIST: no such synthetic table" })
const getHistoryStep = (query: Readonly<Record<string, string>>): TraceStep => expectedReadStep("/api/2.0/sql/history/queries", { query })
const mutationStep = (method: "POST", path: string, applied: boolean, effects: number, status = 200, error?: string): TraceStep => ({
  route: `${method} ${path}`,
  account: "work",
  accepted: status < 400,
  ok: status < 400,
  status,
  applied,
  effects,
  error,
})
const expectedPlanTrace = (commit: DatabricksCommitMethod): readonly TraceStep[] => {
  switch (commit) {
    case "write":
      return [getWarehouseStep("wh-work"), getTableStep("main.default.new_orders", false)]
    case "delete":
      return [getWarehouseStep("wh-work"), getTableStep("main.default.orders", true)]
    case "share":
      return [getWarehouseStep("wh-work")]
    case "export":
      return [getWarehouseStep("wh-work"), getTableStep("main.default.exported", false)]
    case "run":
      return [getWarehouseStep("wh-work"), getTableStep("main.default.refresh", false)]
    case "admin":
      return [getWarehouseStep("wh-edit")]
    case "save":
      return [getTableStep("main.default.orders", true), getWarehouseStep("wh-work")]
    case "cancel":
      return [getMeStep(), getHistoryStep({ "filter_by.statement_ids": "stmt-running", max_results: "1" })]
    case "stop":
      return [
        getWarehouseStep("wh-stop"),
        getMeStep(),
        getHistoryStep({
          "filter_by.query_start_time_range.start_time_ms": String(DATABRICKS_FIXTURE_BASE_NOW - 3_600_000),
          "filter_by.warehouse_ids": "wh-stop",
          max_results: "1000",
        }),
      ]
    case "start":
      return [getWarehouseStep("wh-start")]
  }
}
const expectedCommitTrace = (commit: DatabricksCommitMethod): readonly TraceStep[] => {
  switch (commit) {
    case "write":
      return [
        getTableStep("main.default.new_orders", false),
        getWarehouseStep("wh-work"),
        mutationStep("POST", "/api/2.0/sql/statements", true, 1),
        getHistoryStep({ "filter_by.statement_ids": `stmt-write-${sha(DATABRICKS_ACTION_SQL.write).slice(0, 12)}`, max_results: "1" }),
      ]
    case "delete":
      return [
        getTableStep("main.default.orders", true),
        getWarehouseStep("wh-work"),
        mutationStep("POST", "/api/2.0/sql/statements", true, 1),
        getHistoryStep({ "filter_by.statement_ids": `stmt-delete-${sha(DATABRICKS_ACTION_SQL.delete).slice(0, 12)}`, max_results: "1" }),
      ]
    case "share":
      return [
        getWarehouseStep("wh-work"),
        mutationStep("POST", "/api/2.0/sql/statements", true, 1),
        getHistoryStep({ "filter_by.statement_ids": `stmt-share-${sha(DATABRICKS_ACTION_SQL.share).slice(0, 12)}`, max_results: "1" }),
      ]
    case "export":
      return [
        getTableStep("main.default.exported", false),
        getWarehouseStep("wh-work"),
        mutationStep("POST", "/api/2.0/sql/statements", true, 1),
        getHistoryStep({ "filter_by.statement_ids": `stmt-export-${sha(DATABRICKS_ACTION_SQL.export).slice(0, 12)}`, max_results: "1" }),
      ]
    case "run":
      return [
        getTableStep("main.default.refresh", false),
        getWarehouseStep("wh-work"),
        mutationStep("POST", "/api/2.0/sql/statements", true, 1),
      ]
    case "admin":
      return [
        getWarehouseStep("wh-edit"),
        getWarehouseStep("wh-edit"),
        mutationStep("POST", "/api/2.0/sql/warehouses/wh-edit/edit", true, 1),
      ]
    case "save":
      return [getWarehouseStep("wh-work"), mutationStep("POST", "/api/2.0/sql/statements", true, 1)]
    case "cancel":
      return [
        getMeStep(),
        getHistoryStep({ "filter_by.statement_ids": "stmt-running", max_results: "1" }),
        mutationStep("POST", "/api/2.0/sql/statements/stmt-running/cancel", true, 1),
      ]
    case "stop":
      return [
        getWarehouseStep("wh-stop"),
        getMeStep(),
        getHistoryStep({
          "filter_by.query_start_time_range.start_time_ms": String(DATABRICKS_FIXTURE_BASE_NOW - 3_600_000),
          "filter_by.warehouse_ids": "wh-stop",
          max_results: "1000",
        }),
        mutationStep("POST", "/api/2.0/sql/warehouses/wh-stop/stop", true, 1),
      ]
    case "start":
      return [
        getWarehouseStep("wh-start"),
        mutationStep("POST", "/api/2.0/sql/warehouses/wh-start/start", true, 1),
        getWarehouseStep("wh-start"),
      ]
  }
}

const expectedReadTrace = (method: "table" | "explain" | "query" | "profile" | "saved_read"): readonly TraceStep[] => {
  const statement = mutationStep("POST", "/api/2.0/sql/statements", false, 0)
  if (method === "table") return [getTableStep("main.default.orders", true), getTableStep("main.default.orders", true), getWarehouseStep("wh-work"), statement]
  if (method === "saved_read") {
    return [
      expectedReadStep("/api/2.0/sql/queries/q-saved"),
      getWarehouseStep("wh-work"),
      getWarehouseStep("wh-work"),
      statement,
    ]
  }
  return method === "profile"
    ? [getWarehouseStep("wh-work"), statement, statement]
    : [getWarehouseStep("wh-work"), statement]
}

const WAREHOUSE_USE = { id: "wh-work", name: "wh-work", kind: "serverless", dbuPerHour: 12, usdPerHourMicros: 8_400_000, usdPerHour: 8.4 } as const

const sqlCommitExpected = (tool: string, sql: string): unknown => {
  const statementId = `stmt-${tool}-${sha(sql).slice(0, 12)}`
  const url = `https://dbc-work.cloud.databricks.com/sql/history/${statementId}`
  const next = `Databricks ran the change: databricks_statement({ statementId: ${JSON.stringify(statementId)}, wait: 30 }) reads its statement.`
  const outcome = { state: "ok", trust: "untrusted", statementId, url, rowsAffected: 0, durationMs: 0, warehouse: WAREHOUSE_USE, next }
  return { state: "ok", next, trust: "untrusted", output: outcome, statementId, url, rowsAffected: 0, durationMs: 0, warehouse: WAREHOUSE_USE }
}

const saveExpected = (runtimeDir: string): unknown => {
  const path = join(runtimeDir, ".databricks", "results", "orders.csv")
  const statementId = `stmt-save-${sha(DATABRICKS_WRAPPED_SAVE_SQL).slice(0, 12)}`
  const digest = sha("id,amount\n1,10\n2,20\n")
  const outcome = {
    state: "ok",
    trust: "untrusted",
    path,
    format: "csv",
    rows: 2,
    bytes: 20,
    sha256: digest,
    statementId,
    warehouse: WAREHOUSE_USE,
    charts: { path, format: "csv", rows: 2, fitsCharts: true },
  }
  return { ...outcome, output: outcome }
}

const adminExpected = (): unknown => {
  const next = "The warehouse is edited: databricks_warehouses({}) shows its new size, auto-stop and estimated price."
  return { state: "ok", next, trust: "untrusted", output: { state: "ok", trust: "untrusted", next } }
}

const cancelExpected = (): unknown => {
  const next = "Check it with databricks_statement; a cancelled statement's results may still be readable."
  return { state: "ok", next, trust: "untrusted", output: { state: "ok", trust: "untrusted", cancelled: "statement stmt-running", next }, cancelled: "statement stmt-running" }
}

const stopExpected = (): unknown => {
  const next = "A later query on it starts it again automatically, so stopping it only ends the idle billing for now."
  return { state: "ok", next, trust: "untrusted", output: { state: "ok", trust: "untrusted", warehouse: "wh-stop", stopped: true, next }, warehouse: "wh-stop", stopped: true }
}

const startExpected = (): unknown => {
  const outcome = { state: "ok", trust: "untrusted", warehouse: "wh-start", status: "RUNNING", wait: 0, dbuPerHour: 12, usdPerHourMicros: 8_400_000, usdPerHour: 8.4, kind: "serverless" }
  return { ...outcome, output: outcome }
}

const expectedCommit = (commit: DatabricksCommitMethod, runtimeDir: string): unknown => {
  switch (commit) {
    case "write":
      return sqlCommitExpected("write", DATABRICKS_ACTION_SQL.write)
    case "delete":
      return sqlCommitExpected("delete", DATABRICKS_ACTION_SQL.delete)
    case "share":
      return sqlCommitExpected("share", DATABRICKS_ACTION_SQL.share)
    case "export":
      return sqlCommitExpected("export", DATABRICKS_ACTION_SQL.export)
    case "run":
      return sqlCommitExpected("run", DATABRICKS_ACTION_SQL.run)
    case "save":
      return saveExpected(runtimeDir)
    case "admin":
      return adminExpected()
    case "cancel":
      return cancelExpected()
    case "stop":
      return stopExpected()
    case "start":
      return startExpected()
  }
}

const expectedEffectDetail: Record<DatabricksCommitMethod, Record<string, unknown>> = {
  write: { statement: "CREATE" },
  delete: { statement: "DROP" },
  share: { principal: "analysts", privilege: "SELECT" },
  export: { statement: "CREATE", location: "/tmp/orders" },
  run: { statement: "CALL" },
  admin: {},
  save: { sql: DATABRICKS_WRAPPED_SAVE_SQL, rows: 2 },
  cancel: {},
  stop: {},
  start: {},
}

const planInputs: Record<DatabricksCommitMethod, { readonly plan: string; readonly input: Readonly<Record<string, unknown>> }> = {
  write: { plan: "plan_write", input: { account: "work", sql: DATABRICKS_ACTION_SQL.write, warehouse: "wh-work" } },
  delete: { plan: "plan_delete", input: { account: "work", sql: DATABRICKS_ACTION_SQL.delete, warehouse: "wh-work" } },
  share: { plan: "plan_share", input: { account: "work", sql: DATABRICKS_ACTION_SQL.share, warehouse: "wh-work" } },
  export: { plan: "plan_export", input: { account: "work", sql: DATABRICKS_ACTION_SQL.export, warehouse: "wh-work" } },
  run: { plan: "plan_run", input: { account: "work", sql: DATABRICKS_ACTION_SQL.run, warehouse: "wh-work" } },
  admin: { plan: "plan_admin", input: { account: "work", warehouse: { id: "wh-edit", edit: { size: "Medium" } }, reason: "Resize for the nightly load." } },
  save: { plan: "plan_save", input: { account: "work", sql: DATABRICKS_ACTION_SQL.save, warehouse: "wh-work", path: ".databricks/results/orders.csv" } },
  cancel: { plan: "plan_cancel", input: { account: "work", statementId: "stmt-running" } },
  stop: { plan: "plan_stop", input: { account: "work", warehouse: "wh-stop" } },
  start: { plan: "plan_start", input: { account: "work", warehouse: "wh-start", wait: 0 } },
}

describe("the byte-checked packed entry", () => {
  test("packs the committed dist/index.js bytes and loads all 41 tools through the embedded OpenCode 2.6.7 host", async () => {
    expect(packed.bytes).toBeGreaterThan(0)
    expect(packed.sha256).toBe(createHash("sha256").update(readFileSync(join(process.cwd(), "dist", "index.js"))).digest("hex"))
    const runtime = createHostRuntime()
    setJournalNow(runtime, DATABRICKS_FIXTURE_BASE_NOW)
    const fixture = createFixture()
    const host = await openFixtureHost({ packed, fixture, runtime })
    try {
      expect(host.run.failure).toBeUndefined()
      expect(host.run.refusal).toBeUndefined()
      expect(host.run.tools).toHaveLength(41)
      expect(host.run.definition?.id).toBe("databricks")
    } finally {
      await host.close()
      rmSync(runtime.dir, { recursive: true, force: true })
    }
  }, 180_000)
})

describe("ten actions on the packed entry with fresh permissions, exact responses, effects, replay and file bytes", () => {
  test("decline and refusal dispatch nothing; approval applies once; replay asks freshly and makes zero second attempts", async () => {
    const runtime = createHostRuntime()
    setJournalNow(runtime, DATABRICKS_FIXTURE_BASE_NOW)
    const fixture = createFixture()
    const host = await openFixtureHost({ packed, fixture, runtime })
    const run = host.run
    try {
      expect(run.failure).toBeUndefined()
      const controller = databricksFixtureController(fixture)
      for (const [index, commit] of (["write", "delete", "share", "export", "run", "admin", "save", "cancel", "stop", "start"] as const).entries()) {
        await run.synthetic?.resetState()
        const initial = DATABRICKS_FIXTURE_REFERENCE.state
        expect(stateText(run), `${commit} initial state`).toBe(JSON.stringify(initial))
        const planDoor: Door = index % 2 === 0 ? "rpc" : "tool"
        const commitDoor: Door = planDoor === "rpc" ? "tool" : "rpc"
        const resources = expectedResources(manifest, "databricks", commit, "work")
        const beforePlan = { attempts: controller.attempts.length, effects: effectsOf(run).length, prompts: run.promptedAsks.length, state: stateText(run) }
        const planned = await callDoor(run, planDoor, planInputs[commit].plan, planInputs[commit].input, { rules: ALLOW_ALL })
        expect(planned.ok, `${commit} plan: ${planned.ok ? "" : planned.message}`).toBe(true)
        if (!planned.ok) continue
        const planOutput = planned.output as { planId: string; method: string; trust: string; output: { state: string; trust: string }; changes?: unknown; cost?: unknown }
        expect(planOutput.method).toBe(commit)
        expect(planOutput.trust).toBe("untrusted")
        expect(planOutput.output).toMatchObject({ state: "planned", trust: "untrusted" })
        expect(typeof planOutput.planId).toBe("string")
        expect(planOutput.planId.length).toBeGreaterThan(0)
        expect(effectsOf(run).length, `${commit} plan effects`).toBe(beforePlan.effects)
        expect(run.promptedAsks.length, `${commit} plan asks`).toBe(beforePlan.prompts)
        expect(stateText(run), `${commit} plan state`).toBe(beforePlan.state)
        expect(stateOf(run).workspaces.work, `${commit} plan work sibling tree`).toEqual(initial.workspaces.work)
        expect(stateOf(run).workspaces.personal, `${commit} plan personal sibling tree`).toEqual(initial.workspaces.personal)
        expect(traceOf(controller.attempts, beforePlan.attempts), `${commit} complete ordered plan trace`).toEqual(expectedPlanTrace(commit))
        const planId = planOutput.planId

        const beforeDeny = { attempts: controller.attempts.length, requests: requestsOf(run).length, effects: effectsOf(run).length, state: stateText(run), prompts: run.promptedAsks.length }
        const denied = await callDoor(run, commitDoor, commit, { planId }, { rules: DENY(commit), askProbe: "refusal" })
        expect(denied.ok, `${commit} explicit deny`).toBe(false)
        if (!denied.ok) expect(denied.code, `${commit} explicit deny code`).toBe("PERMISSION_DENIED")
        expect(controller.attempts.length, `${commit} explicit deny provider attempts`).toBe(beforeDeny.attempts)
        expect(requestsOf(run).length, `${commit} explicit deny provider requests`).toBe(beforeDeny.requests)
        expect(effectsOf(run).length, `${commit} explicit deny effects`).toBe(beforeDeny.effects)
        expect(stateText(run), `${commit} explicit deny state`).toBe(beforeDeny.state)
        expect(stateOf(run).workspaces.work, `${commit} explicit deny work sibling tree`).toEqual(JSON.parse(beforeDeny.state).workspaces.work)
        expect(stateOf(run).workspaces.personal, `${commit} explicit deny personal sibling tree`).toEqual(initial.workspaces.personal)
        expect(run.promptedAsks.length, `${commit} explicit deny asks`).toBe(beforeDeny.prompts)

        const beforeRefusal = { attempts: controller.attempts.length, requests: requestsOf(run).length, effects: effectsOf(run).length, state: stateText(run), prompts: run.promptedAsks.length }
        let refusalAsk: PromptedAsk | undefined
        const refused = await callDoor(run, planDoor, commit, { planId }, {
          rules: ASK(commit),
          askProbe: "refusal",
          beforeReply: (ask) => {
            refusalAsk = ask
            expect(ask, `${commit} refusal pending ask exact`).toEqual({ action: `databricks.${commit}`, resources, decision: "deny", probe: "refusal" })
            expect(controller.attempts.length, `${commit} refusal no dispatch before decision`).toBe(beforeRefusal.attempts)
            expect(requestsOf(run).length, `${commit} refusal no request before decision`).toBe(beforeRefusal.requests)
            expect(effectsOf(run).length, `${commit} refusal no effect before decision`).toBe(beforeRefusal.effects)
            expect(stateText(run), `${commit} refusal state before decision`).toBe(beforeRefusal.state)
          },
        })
        expect(refused.ok, `${commit} ask refusal`).toBe(false)
        if (!refused.ok) expect(refused.code, `${commit} ask refusal code`).toBe("PERMISSION_DENIED")
        expect(refusalAsk, `${commit} refusal ask observed`).toBeDefined()
        const refusalAsks = run.promptedAsks.slice(beforeRefusal.prompts)
        expect(refusalAsks, `${commit} one fresh refusal ask`).toEqual([{ action: `databricks.${commit}`, resources, decision: "deny", probe: "refusal" }])
        expect(controller.attempts.length, `${commit} refusal made no provider attempt`).toBe(beforeRefusal.attempts)
        expect(requestsOf(run).length, `${commit} refusal made no provider request`).toBe(beforeRefusal.requests)
        expect(effectsOf(run).length, `${commit} refusal made no effect`).toBe(beforeRefusal.effects)
        expect(stateText(run), `${commit} refusal complete state`).toBe(beforeRefusal.state)
        expect(stateOf(run).workspaces.work, `${commit} refusal work sibling tree`).toEqual(initial.workspaces.work)
        expect(stateOf(run).workspaces.personal, `${commit} refusal personal sibling tree`).toEqual(initial.workspaces.personal)

        const beforeApproval = { attempts: controller.attempts.length, requests: requestsOf(run).length, effects: effectsOf(run).length, state: stateText(run), prompts: run.promptedAsks.length }
        let approvalAsk: PromptedAsk | undefined
        const approved = await callDoor(run, commitDoor, commit, { planId }, {
          rules: ASK(commit),
          askProbe: "approval",
          beforeReply: (ask) => {
            approvalAsk = ask
            expect(ask, `${commit} approval pending ask exact`).toEqual({ action: `databricks.${commit}`, resources, decision: "approve", probe: "approval" })
            expect(controller.attempts.length, `${commit} approval no dispatch before decision`).toBe(beforeApproval.attempts)
            expect(requestsOf(run).length, `${commit} approval no request before decision`).toBe(beforeApproval.requests)
            expect(effectsOf(run).length, `${commit} approval no effect before decision`).toBe(beforeApproval.effects)
            expect(stateText(run), `${commit} approval state before decision`).toBe(beforeApproval.state)
          },
        })
        expect(approved.ok, `${commit} approval: ${approved.ok ? "" : approved.message}`).toBe(true)
        if (!approved.ok) continue
        expect(approvalAsk, `${commit} approval ask observed`).toBeDefined()
        const approvalAsks = run.promptedAsks.slice(beforeApproval.prompts)
        expect(approvalAsks, `${commit} one fresh approval ask`).toEqual([{ action: `databricks.${commit}`, resources, decision: "approve", probe: "approval" }])
        expect(controller.attempts.length, `${commit} approved provider attempts`).toBeGreaterThan(beforeApproval.attempts)
        expect(traceOf(controller.attempts, beforeApproval.attempts), `${commit} complete ordered commit trace`).toEqual(expectedCommitTrace(commit))
        const approvedAttempts = controller.attempts.slice(beforeApproval.attempts)
        const mutationAttempt = approvedAttempts.find((attempt) => attempt.method === "POST")
        expect(mutationAttempt, `${commit} mutation attempt present`).toBeDefined()
        if (mutationAttempt !== undefined) {
          const mutationJson = mutationAttempt.json as Record<string, unknown>
          if (commit === "write" || commit === "delete" || commit === "share" || commit === "export" || commit === "run") {
            expect(mutationJson["statement"]).toBe(DATABRICKS_ACTION_SQL[commit])
            const tags = mutationJson["query_tags"] as { readonly key: string; readonly value: string }[]
            expect(tags).toContainEqual({ key: "oc_plan", value: planId })
            expect(tags).toContainEqual({ key: "oc_tool", value: commit })
          }
          if (commit === "save") expect(mutationJson["statement"]).toBe(DATABRICKS_WRAPPED_SAVE_SQL)
        }
        expect(requestsOf(run).length, `${commit} approved provider work`).toBeGreaterThan(beforeApproval.requests)
        const expected = DATABRICKS_FIXTURE_REFERENCE.expectedEffects[commit]
        const approvedEffects = effectsOf(run).slice(beforeApproval.effects)
        expect(approvedEffects, `${commit} exact effect`).toEqual([
          {
            operation: expected.operation,
            account: "work",
            target: expected.target,
            method: commit,
            detail: expectedEffectDetail[commit],
          },
        ])
        expect(effectProblems(approvedEffects, expected), `${commit} effect verifier`).toEqual([])
        const stateBeforeApproval = JSON.parse(beforeApproval.state) as DatabricksFixtureState
        expect(transitionProblems(stateBeforeApproval, stateOf(run), expected), `${commit} state transition`).toEqual([])
        expect(stateOf(run), `${commit} full expected state`).toEqual(applyTransition(clone(initial), expected.state))
        expect(stateOf(run).workspaces.work, `${commit} approved work complete tree`).toEqual(applyTransition(clone(initial), expected.state).workspaces.work)
        expect(stateOf(run).workspaces.personal, `${commit} approved personal sibling tree`).toEqual(initial.workspaces.personal)
        expect(approved.output, `${commit} exact commit response`).toEqual(expectedCommit(commit, runtime.dir))
        if (commit === "save") {
          const file = join(runtime.dir, ".databricks", "results", "orders.csv")
          expect(existsSync(file), "save wrote the file").toBe(true)
          const bytes = readFileSync(file)
          expect(bytes.toString("utf8")).toBe("id,amount\n1,10\n2,20\n")
          expect(bytes.length).toBe(20)
          expect(createHash("sha256").update(bytes).digest("hex")).toBe((approved.output as { sha256: string }).sha256)
          const tempFiles = existsSync(join(runtime.dir, ".databricks", "results")) ? statSync(join(runtime.dir, ".databricks", "results")).isDirectory() : false
          expect(tempFiles).toBe(true)
        }
        const afterApproval = {
          attempts: controller.attempts.length,
          requests: requestsOf(run).length,
          effects: effectsOf(run).length,
          state: stateText(run),
          prompts: run.promptedAsks.length,
          fileMtime: commit === "save" ? statSync(join(runtime.dir, ".databricks", "results", "orders.csv")).mtimeMs : undefined,
          fileBytes: commit === "save" ? readFileSync(join(runtime.dir, ".databricks", "results", "orders.csv")).toString("base64") : undefined,
        }

        let replayAsk: PromptedAsk | undefined
        const replay = await callDoor(run, planDoor, commit, { planId }, {
          rules: ASK(commit),
          askProbe: "approval",
          beforeReply: (ask) => {
            replayAsk = ask
            expect(ask, `${commit} replay pending ask exact`).toEqual({ action: `databricks.${commit}`, resources, decision: "approve", probe: "approval" })
            expect(controller.attempts.length, `${commit} replay no second attempt before decision`).toBe(afterApproval.attempts)
            expect(requestsOf(run).length, `${commit} replay no request before decision`).toBe(afterApproval.requests)
            expect(effectsOf(run).length, `${commit} replay no effect before decision`).toBe(afterApproval.effects)
            expect(stateText(run), `${commit} replay state before decision`).toBe(afterApproval.state)
          },
        })
        expect(replay.ok, `${commit} replay: ${replay.ok ? "" : replay.message}`).toBe(true)
        expect(replayAsk, `${commit} replay ask observed`).toBeDefined()
        if (replay.ok) expect(replay.output, `${commit} replay exact answer`).toEqual(approved.output)
        const replayAsks = run.promptedAsks.slice(afterApproval.prompts)
        expect(replayAsks, `${commit} fresh ask on replay`).toEqual([{ action: `databricks.${commit}`, resources, decision: "approve", probe: "approval" }])
        expect(controller.attempts.length, `${commit} replay zero second attempts`).toBe(afterApproval.attempts)
        expect(requestsOf(run).length, `${commit} replay zero second attempts requests`).toBe(afterApproval.requests)
        expect(effectsOf(run).length, `${commit} replay zero effects`).toBe(afterApproval.effects)
        expect(stateText(run), `${commit} replay full state`).toBe(afterApproval.state)
        expect(stateOf(run).workspaces.work, `${commit} replay work sibling tree`).toEqual(JSON.parse(afterApproval.state).workspaces.work)
        expect(stateOf(run).workspaces.personal, `${commit} replay personal sibling tree`).toEqual(initial.workspaces.personal)
        if (commit === "save") {
          const file = join(runtime.dir, ".databricks", "results", "orders.csv")
          expect(statSync(file).mtimeMs).toBe(afterApproval.fileMtime)
          expect(readFileSync(file).toString("base64")).toBe(afterApproval.fileBytes)
        }
        expect(run.promptedAsks.length).toBe(afterApproval.prompts + 1)
      }
    } finally {
      await host.close()
      rmSync(runtime.dir, { recursive: true, force: true })
    }
  }, 300_000)
})

describe("metered reads ask freshly and the six sources answer exactly without effects", () => {
  test("five ask reads refuse before dispatch and answer exactly on approval on both doors", async () => {
    const runtime = createHostRuntime()
    setJournalNow(runtime, DATABRICKS_FIXTURE_BASE_NOW)
    const fixture = createFixture()
    const controller = databricksFixtureController(fixture)
    const host = await openFixtureHost({ packed, fixture, runtime })
    const run = host.run
    const baseNowIso = iso(DATABRICKS_FIXTURE_BASE_NOW)
    const expected: Record<string, unknown> = {
      query: {
        state: "ok",
        trust: "untrusted",
        enforcement: "identity",
        columns: [
          { name: "id", type: "int" },
          { name: "amount", type: "int" },
        ],
        rows: [
          [1, 10],
          [2, 20],
        ],
        returned: 2,
        totalRows: 2,
        statementId: `stmt-query-${sha(DATABRICKS_WRAPPED_SAVE_SQL).slice(0, 12)}`,
        url: `https://dbc-work.cloud.databricks.com/sql/history/stmt-query-${sha(DATABRICKS_WRAPPED_SAVE_SQL).slice(0, 12)}`,
        warehouse: WAREHOUSE_USE,
        durationMs: 0,
      },
      table: {
        state: "ok",
        trust: "untrusted",
        name: "main.default.orders",
        tableType: "MANAGED",
        owner: "ana-work",
        columns: [
          { name: "id", type: "INT" },
          { name: "amount", type: "INT" },
        ],
        sample: {
          columns: ["id", "amount"],
          rows: [[1, 10]],
        },
        warehouse: WAREHOUSE_USE,
      },
      explain: {
        state: "ok",
        trust: "untrusted",
        sent: "EXPLAIN SELECT * FROM (\nSELECT * FROM main.default.orders\n) AS oc_q",
        operators: ["Project", "Scan"],
        tables: ["main.default.orders"],
        warehouse: WAREHOUSE_USE,
      },
      profile: {
        state: "ok",
        trust: "untrusted",
        rows: 2,
        columns: [
          {
            name: "id",
            nulls: 0,
            distinct: 2,
            min: "1",
            max: "2",
            percentiles: [1, 1, 2],
            top: [{ value: 1, count: 1 }],
          },
        ],
        statementId: "stmt-profile-25384101fed6",
        warehouse: WAREHOUSE_USE,
      },
      saved_read: {
        data: {
          columns: [
            { key: "id", label: "id" },
            { key: "amount", label: "amount" },
          ],
          rows: [
            { id: 1, amount: 10 },
            { id: 2, amount: 20 },
          ],
        },
        asOf: baseNowIso,
        trust: "untrusted",
      },
    }
    try {
      for (const [index, method] of (["table", "explain", "query", "profile", "saved_read"] as const).entries()) {
        const input = { account: "work", ...fixture.inputs[method] }
        const resources = expectedResources(manifest, "databricks", method, "work")
        const denyDoor: Door = index % 2 === 0 ? "rpc" : "tool"
        const allowDoor: Door = denyDoor === "rpc" ? "tool" : "rpc"
        const beforeDeny = { attempts: controller.attempts.length, requests: requestsOf(run).length, effects: effectsOf(run).length, state: stateText(run), prompts: run.promptedAsks.length }
        let refusedReadAsk: PromptedAsk | undefined
        const denied = await callDoor(run, denyDoor, method, input, {
          rules: ASK(method),
          askProbe: "refusal",
          beforeReply: (ask) => {
            refusedReadAsk = ask
            expect(ask, `${method} refusal pending ask exact`).toEqual({ action: `databricks.${method}`, resources, decision: "deny", probe: "refusal" })
            expect(controller.attempts.length, `${method} refusal no attempt before decision`).toBe(beforeDeny.attempts)
            expect(requestsOf(run).length, `${method} refusal no dispatch before decision`).toBe(beforeDeny.requests)
            expect(effectsOf(run).length, `${method} refusal no effect before decision`).toBe(beforeDeny.effects)
            expect(stateText(run), `${method} refusal state before decision`).toBe(beforeDeny.state)
          },
        })
        expect(denied.ok, `${method} declined`).toBe(false)
        if (!denied.ok) expect(denied.code).toBe("PERMISSION_DENIED")
        expect(refusedReadAsk, `${method} refusal ask observed`).toBeDefined()
        expect(run.promptedAsks.slice(beforeDeny.prompts)).toEqual([{ action: `databricks.${method}`, resources, decision: "deny", probe: "refusal" }])
        expect(controller.attempts.length, `${method} refusal provider attempts`).toBe(beforeDeny.attempts)
        expect(requestsOf(run).length, `${method} refusal requests`).toBe(beforeDeny.requests)
        expect(effectsOf(run).length, `${method} refusal effects`).toBe(beforeDeny.effects)
        expect(stateText(run), `${method} refusal state`).toBe(beforeDeny.state)

        const beforeAllow = { attempts: controller.attempts.length, requests: requestsOf(run).length, effects: effectsOf(run).length, state: stateText(run), prompts: run.promptedAsks.length }
        let approvedReadAsk: PromptedAsk | undefined
        const approved = await callDoor(run, allowDoor, method, input, {
          rules: ASK(method),
          askProbe: "approval",
          beforeReply: (ask) => {
            approvedReadAsk = ask
            expect(ask, `${method} approval pending ask exact`).toEqual({ action: `databricks.${method}`, resources, decision: "approve", probe: "approval" })
            expect(controller.attempts.length, `${method} approval no attempt before decision`).toBe(beforeAllow.attempts)
            expect(requestsOf(run).length, `${method} approval no dispatch before decision`).toBe(beforeAllow.requests)
            expect(effectsOf(run).length, `${method} approval no effect before decision`).toBe(beforeAllow.effects)
            expect(stateText(run), `${method} approval state before decision`).toBe(beforeAllow.state)
          },
        })
        expect(approved.ok, `${method} approval: ${approved.ok ? "" : approved.message}`).toBe(true)
        expect(approvedReadAsk, `${method} approval ask observed`).toBeDefined()
        expect(run.promptedAsks.slice(beforeAllow.prompts)).toEqual([{ action: `databricks.${method}`, resources, decision: "approve", probe: "approval" }])
        if (approved.ok) expect(approved.output, `${method} exact response`).toEqual(expected[method])
        expect(traceOf(controller.attempts, beforeAllow.attempts), `${method} complete ordered trace`).toEqual(expectedReadTrace(method))
        expect(requestsOf(run).length, `${method} approved requests`).toBeGreaterThan(beforeAllow.requests)
        expect(effectsOf(run).length, `${method} approved read effects`).toBe(beforeAllow.effects)
        expect(stateText(run), `${method} approved read state`).toBe(beforeAllow.state)
      }
    } finally {
      await host.close()
      rmSync(runtime.dir, { recursive: true, force: true })
    }
  }, 180_000)

  test("all six sources answer exact snapshots for both aliases and the free sources have no effects", async () => {
    const runtime = createHostRuntime()
    setJournalNow(runtime, DATABRICKS_FIXTURE_BASE_NOW)
    const fixture = createFixture()
    const host = await openFixtureHost({ packed, fixture, runtime })
    const run = host.run
    const baseNowIso = iso(DATABRICKS_FIXTURE_BASE_NOW)
    const warehousesColumns = [
      { key: "id", label: "id" },
      { key: "name", label: "name" },
      { key: "state", label: "state" },
      { key: "size", label: "size" },
      { key: "type", label: "type" },
      { key: "autoStopMinutes", label: "autoStopMinutes" },
      { key: "usdPerHour", label: "usdPerHour" },
      { key: "mayStart", label: "mayStart" },
    ]
    const warehouseRow = (id: string, state: string) => ({ id, name: id, state, size: "Small", type: "serverless", autoStopMinutes: 5, usdPerHour: 8.4, mayStart: true })
    try {
      expect(stateText(run)).toBe(JSON.stringify(DATABRICKS_FIXTURE_REFERENCE.state))
      const expectedProbe = (alias: DatabricksFixtureAlias) => ({
        source: "queries",
        account: alias,
        owner: { id: `mailto:ana-${alias}@example.com`, label: alias === "work" ? "Ana Work" : "Ana Personal" },
        scopes: ["all-apis"],
        trust: "untrusted",
      })
      const expectedCatalog = (alias: DatabricksFixtureAlias) => ({
        state: "ok",
        trust: "untrusted",
        level: "catalogs",
        items: [{ name: "main", kind: "catalog", comment: alias === "work" ? "Work catalog" : "Personal catalog", owner: alias === "work" ? "ana-work" : "ana-personal" }],
      })
      const expectedWarehouses = (alias: DatabricksFixtureAlias) => ({
        data: {
          columns: warehousesColumns,
          rows:
            alias === "work"
              ? [warehouseRow("wh-work", "RUNNING"), warehouseRow("wh-edit", "RUNNING"), warehouseRow("wh-stop", "RUNNING"), warehouseRow("wh-start", "STOPPED")]
              : [warehouseRow("wh-personal", "RUNNING")],
        },
        asOf: baseNowIso,
        trust: "untrusted",
      })
      const expectedJobs = (alias: DatabricksFixtureAlias) => ({
        data: {
          columns: [
            { key: "id", label: "id" },
            { key: "name", label: "name" },
            { key: "creator", label: "creator" },
            { key: "lastRunState", label: "lastRunState" },
          ],
          rows:
            alias === "work"
              ? [{ id: 42, name: "daily-etl", creator: "ana-work@example.com", lastRunState: "SUCCESS" }]
              : [{ id: 52, name: "personal-refresh", creator: "ana-personal@example.com", lastRunState: "SUCCESS" }],
        },
        asOf: baseNowIso,
        trust: "untrusted",
      })
      const expectedCatalogs = (alias: DatabricksFixtureAlias) => ({
        data: {
          columns: [
            { key: "name", label: "name" },
            { key: "comment", label: "comment" },
            { key: "owner", label: "owner" },
          ],
          rows: [{ name: "main", comment: alias === "work" ? "Work catalog" : "Personal catalog", owner: alias === "work" ? "ana-work" : "ana-personal" }],
        },
        asOf: baseNowIso,
        trust: "untrusted",
      })
      const expectedSaved = (alias: DatabricksFixtureAlias) =>
        alias === "work"
          ? {
              data: {
                columns: [
                  { key: "id", label: "id" },
                  { key: "amount", label: "amount" },
                ],
                rows: [
                  { id: 1, amount: 10 },
                  { id: 2, amount: 20 },
                ],
              },
              asOf: baseNowIso,
              trust: "untrusted",
            }
          : {
              data: {
                columns: [
                  { key: "id", label: "id" },
                  { key: "region", label: "region" },
                ],
                rows: [{ id: 7, region: "eu" }],
              },
              asOf: baseNowIso,
              trust: "untrusted",
            }
      for (const alias of ["work", "personal"] as const) {
        const before = { requests: requestsOf(run).length, effects: effectsOf(run).length, state: stateText(run) }
        const probe = await run.call("probe", { account: alias, source: "queries" }, { rules: ALLOW_ALL })
        expect(probe.ok).toBe(true)
        if (probe.ok) expect(probe.output).toEqual(expectedProbe(alias))
        const catalog = await run.call("catalog", { account: alias }, { rules: ALLOW_ALL })
        expect(catalog.ok).toBe(true)
        if (catalog.ok) expect(catalog.output).toEqual(expectedCatalog(alias))
        const warehouses = await run.call("warehouses", { account: alias }, { rules: ALLOW_ALL })
        expect(warehouses.ok).toBe(true)
        if (warehouses.ok) {
          expect(warehouses.output).toMatchObject({
            state: "ok",
            trust: "untrusted",
            warnings: [{ code: "ESTIMATE_ONLY" }],
            items: expectedWarehouses(alias).data.rows.map((row) => ({
              id: row.id,
              name: row.name,
              type: "serverless",
              size: "Small",
              state: row.state,
              autoStopMinutes: 5,
              minClusters: 1,
              maxClusters: 1,
              dbuPerHour: 12,
              usdPerHourMicros: 8_400_000,
              usdPerHour: 8.4,
              mayStart: true,
            })),
          })
        }
        const warehousesRead = await run.call("warehouses_read", { account: alias }, { rules: ALLOW_ALL })
        expect(warehousesRead.ok).toBe(true)
        if (warehousesRead.ok) expect(warehousesRead.output).toEqual(expectedWarehouses(alias))
        const jobsRead = await run.call("jobs_read", { account: alias }, { rules: ALLOW_ALL })
        expect(jobsRead.ok).toBe(true)
        if (jobsRead.ok) expect(jobsRead.output).toEqual(expectedJobs(alias))
        const catalogsRead = await run.call("catalogs_read", { account: alias }, { rules: ALLOW_ALL })
        expect(catalogsRead.ok).toBe(true)
        if (catalogsRead.ok) expect(catalogsRead.output).toEqual(expectedCatalogs(alias))
        const binding = alias === "work" ? DATABRICKS_SAVED_QUERY_BINDING : `q-personal#${sha(DATABRICKS_SAVED_QUERY_SQL)}`
        const savedResources = expectedResources(manifest, "databricks", "saved_read", alias)
        const beforeSaved = { requests: requestsOf(run).length, effects: effectsOf(run).length, state: stateText(run), prompts: run.promptedAsks.length }
        let savedAsk: PromptedAsk | undefined
        const saved = await run.call("saved_read", { account: alias, scope: { queries: [binding] } }, {
          rules: ASK("saved_read"),
          askProbe: "approval",
          beforeReply: (ask) => {
            savedAsk = ask
            expect(ask, `saved_read ${alias} pending ask exact`).toEqual({ action: "databricks.saved_read", resources: savedResources, decision: "approve", probe: "approval" })
            expect(requestsOf(run).length, `saved_read ${alias} no dispatch before approval`).toBe(beforeSaved.requests)
            expect(effectsOf(run).length, `saved_read ${alias} no effect before approval`).toBe(beforeSaved.effects)
            expect(stateText(run), `saved_read ${alias} state before approval`).toBe(beforeSaved.state)
          },
        })
        expect(savedAsk, `saved_read ${alias} ask observed`).toBeDefined()
        expect(run.promptedAsks.slice(beforeSaved.prompts)).toEqual([{ action: "databricks.saved_read", resources: savedResources, decision: "approve", probe: "approval" }])
        expect(saved.ok, `saved_read ${alias}: ${saved.ok ? "" : saved.message}`).toBe(true)
        if (saved.ok) expect(saved.output).toEqual(expectedSaved(alias))
        expect(requestsOf(run).length, `${alias} sources used provider`).toBeGreaterThan(before.requests)
        expect(effectsOf(run).length, `${alias} sources effects`).toBe(before.effects)
        expect(stateText(run), `${alias} sources state`).toBe(before.state)
      }
      const savedList = await run.call("saved_list", { account: "work" }, { rules: ALLOW_ALL })
      expect(savedList.ok).toBe(true)
      if (savedList.ok) expect(savedList.output).toEqual({ options: [{ id: DATABRICKS_SAVED_QUERY_BINDING, label: "saved orders" }] })
    } finally {
      await host.close()
      rmSync(runtime.dir, { recursive: true, force: true })
    }
  }, 180_000)
})

const durationText = (ms: number): string => {
  if (ms < 1000) return `${ms} ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`
  return `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`
}

const expectedQueryEvent = (alias: DatabricksFixtureAlias, row: HistoryRecord): unknown => {
  const host = alias === "work" ? "dbc-work.cloud.databricks.com" : "dbc-personal.cloud.databricks.com"
  const duration = Number(row.query_end_time_ms) - Number(row.query_start_time_ms)
  return makeEvent({
    source: "queries",
    account: alias,
    external_id: `${host}:${row.query_id}`,
    kind: "x-databricks/query",
    occurred_at: Number(row.query_end_time_ms),
    actors: [{ role: "author", id: `databricks:${row.user_id}` }],
    title: `${row.statement_type} on ${row.warehouse_id}: ${row.status}, ${durationText(duration)}, ${row.rows_produced} rows`,
    text: "",
    url: `https://${host}/sql/history/${row.query_id}`,
    labels: [row.statement_type, row.status],
    ids: { queryId: row.query_id, statementId: row.query_id, warehouseId: row.warehouse_id },
  })
}

const expectedRunEvent = (alias: DatabricksFixtureAlias, row: RunRecord): unknown => {
  const host = alias === "work" ? "dbc-work.cloud.databricks.com" : "dbc-personal.cloud.databricks.com"
  const result = row.state.result_state ?? row.state.life_cycle_state
  const duration = Number(row.end_time) - Number(row.start_time)
  return makeEvent({
    source: "runs",
    account: alias,
    external_id: `${host}:${row.run_id}`,
    kind: "x-databricks/run",
    occurred_at: Number(row.end_time),
    actors: [{ role: "author", id: `mailto:${row.creator_user_name}`, name: row.creator_user_name }],
    title: `${row.run_name} run: ${result}, ${durationText(duration)}`,
    text: "",
    url: `https://${host}/jobs/${row.job_id}/runs/${row.run_id}`,
    labels: [row.trigger, result, row.run_type],
    ids: { runId: row.run_id, jobId: row.job_id },
  })
}

describe("source cursors on the packed entry", () => {
  test.each(["work", "personal"] as const)("continues two nonempty pages across restarts, rejects wrong alias/owner with the attempt trace, ends empty, and lists a new row once with preserved time filters (%s)", async (alias) => {
    for (const source of ["queries", "runs"] as const) {
      const runtime = createHostRuntime()
      setJournalNow(runtime, DATABRICKS_FIXTURE_BASE_NOW)
      const fixture = createFixture()
      const controller = databricksFixtureController(fixture)
      const initial = clone(DATABRICKS_FIXTURE_REFERENCE.state)
      const work = initial.workspaces[alias]
      const firstRow = source === "queries" ? work.history[alias === "work" ? "stmt-work-1" : "stmt-personal-1"]! : work.runs[alias === "work" ? "101" : "201"]!
      const secondRow = source === "queries" ? work.history[alias === "work" ? "stmt-work-2" : "stmt-personal-2"]! : work.runs[alias === "work" ? "102" : "202"]!
      const hostName = alias === "work" ? "dbc-work.cloud.databricks.com" : "dbc-personal.cloud.databricks.com"
      const owner = { id: `mailto:ana-${alias}@example.com`, label: alias === "work" ? "Ana Work" : "Ana Personal" }
      const input = { account: alias, source, limit: 1 }
      const other: DatabricksFixtureAlias = alias === "work" ? "personal" : "work"
      const expectedIds = [String(firstRow.query_id ?? firstRow.run_id), String(secondRow.query_id ?? secondRow.run_id)]
      let host: OpenedFixtureHost | undefined
      try {
        host = await openFixtureHost({ packed, fixture, runtime })
        expect(host.run.failure).toBeUndefined()
        const requestStart = requestsOf(host.run).length
        const page1 = await host.run.call("events_list", input, { rules: ALLOW_ALL })
        expect(page1.ok, `${alias}/${source} page 1: ${page1.ok ? "" : page1.message}`).toBe(true)
        if (!page1.ok) continue
        const out1 = page1.output as { events: unknown[]; cursor: string; more: boolean; source: string; account: string; owner: unknown; trust: string }
        expect(out1.source).toBe(source)
        expect(out1.account).toBe(alias)
        expect(out1.owner).toEqual(owner)
        expect(out1.trust).toBe("untrusted")
        expect(out1.more).toBe(true)
        expect(out1.events).toEqual([source === "queries" ? expectedQueryEvent(alias, firstRow as HistoryRecord) : expectedRunEvent(alias, firstRow as RunRecord)])
        expect(typeof out1.cursor).toBe("string")
        expect(out1.cursor.length).toBeGreaterThan(0)
        expect(stateText(host.run), `${alias}/${source} page1 state`).toBe(JSON.stringify(initial))
        expect(effectsOf(host.run)).toEqual([])
        const page1Requests = requestsOf(host.run).slice(requestStart)
        expect(page1Requests.every((request) => request.method === "GET" && request.url.startsWith(alias === "work" ? DATABRICKS_WORK_HOST : DATABRICKS_PERSONAL_HOST))).toBe(true)
        let page1FilterCoversFirst = false
        for (const request of page1Requests) {
          const url = new URL(request.url)
          if (source === "queries" && url.pathname === "/api/2.0/sql/history/queries") {
            const start = Number(url.searchParams.get("filter_by.query_start_time_range.start_time_ms"))
            const end = Number(url.searchParams.get("filter_by.query_start_time_range.end_time_ms"))
            expect(Number.isFinite(start) && Number.isFinite(end), `${alias} queries time filter numeric`).toBe(true)
            if (start <= Number(firstRow.query_start_time_ms) && end >= Number(firstRow.query_start_time_ms)) page1FilterCoversFirst = true
          }
          if (source === "runs" && url.pathname === "/api/2.2/jobs/runs/list") {
            const from = Number(url.searchParams.get("start_time_from"))
            const to = Number(url.searchParams.get("start_time_to"))
            expect(Number.isFinite(from) && Number.isFinite(to), `${alias} runs time filter numeric`).toBe(true)
            if (from <= Number(firstRow.start_time) && to >= Number(firstRow.start_time)) page1FilterCoversFirst = true
          }
        }
        expect(page1FilterCoversFirst, `${alias}/${source} page 1 actual time filter covers the row`).toBe(true)
        await host.close()
        host = undefined

        // Second nonempty page after a fresh process restart, with no lost or repeated id.
        host = await openFixtureHost({ packed, fixture, runtime })
        expect(host.run.failure).toBeUndefined()
        const resumedStart = requestsOf(host.run).length
        const page2 = await host.run.call("events_list", { ...input, cursor: out1.cursor }, { rules: ALLOW_ALL })
        expect(page2.ok, `${alias}/${source} page 2: ${page2.ok ? "" : page2.message}`).toBe(true)
        if (!page2.ok) continue
        const out2 = page2.output as { events: unknown[]; cursor: string; more: boolean; source: string; account: string; owner: unknown; trust: string }
        expect(out2.events).toEqual([source === "queries" ? expectedQueryEvent(alias, secondRow as HistoryRecord) : expectedRunEvent(alias, secondRow as RunRecord)])
        expect(out2.source).toBe(source)
        expect(out2.account).toBe(alias)
        expect(out2.owner).toEqual(owner)
        expect(out2.trust).toBe("untrusted")
        expect(out2.more).toBe(false)
        expect(out2.cursor).not.toBe(out1.cursor)
        const ids = (out1.events as { external_id: string }[]).concat(out2.events as { external_id: string }[]).map((event) => event.external_id)
        expect(ids).toEqual(expectedIds.map((id) => `${hostName}:${id}`))
        expect(new Set(ids).size).toBe(2)
        expect(stateText(host.run)).toBe(JSON.stringify(initial))
        const resumedRequests = requestsOf(host.run).slice(resumedStart)
        expect(resumedRequests.length).toBeGreaterThan(0)
        let resumedFilterCoversSecond = false
        for (const request of resumedRequests) {
          const url = new URL(request.url)
          if (source === "queries" && url.pathname === "/api/2.0/sql/history/queries") {
            const start = Number(url.searchParams.get("filter_by.query_start_time_range.start_time_ms"))
            const end = Number(url.searchParams.get("filter_by.query_start_time_range.end_time_ms"))
            expect(Number.isFinite(start) && Number.isFinite(end)).toBe(true)
            if (start <= Number(secondRow.query_start_time_ms) && end >= Number(secondRow.query_start_time_ms)) resumedFilterCoversSecond = true
          }
          if (source === "runs" && url.pathname === "/api/2.2/jobs/runs/list") {
            const from = Number(url.searchParams.get("start_time_from"))
            const to = Number(url.searchParams.get("start_time_to"))
            expect(Number.isFinite(from) && Number.isFinite(to)).toBe(true)
            if (from <= Number(secondRow.start_time) && to >= Number(secondRow.start_time)) resumedFilterCoversSecond = true
          }
        }
        expect(resumedFilterCoversSecond, `${alias}/${source} resumed actual time filter covers the row`).toBe(true)
        const replay = await host.run.call("events_list", { ...input, cursor: out1.cursor }, { rules: ALLOW_ALL })
        expect(replay.ok).toBe(true)
        if (replay.ok) expect(replay.output).toEqual(page2.output)

        // Wrong alias is a cursor refusal with only its identity read dispatched and no provider state change.
        const beforeWrongAlias = { requests: requestsOf(host.run).length, state: stateText(host.run), effects: effectsOf(host.run).length }
        const wrongAlias = await host.run.invokeTool("databricks.events_list", { account: other, source, limit: 1, cursor: out2.cursor }, { rules: ALLOW_ALL })
        expect(wrongAlias.ok, `${alias}/${source} wrong alias refused`).toBe(false)
        if (!wrongAlias.ok) expect(wrongAlias.code).toBe("CURSOR_INVALID")
        expect(stateText(host.run), `${alias}/${source} wrong alias state`).toBe(beforeWrongAlias.state)
        expect(effectsOf(host.run).length).toBe(beforeWrongAlias.effects)
        const wrongAliasRequests = requestsOf(host.run).slice(beforeWrongAlias.requests)
        expect(wrongAliasRequests.map((request) => [request.method, new URL(request.url).pathname, request.account, request.ok])).toEqual([["GET", "/api/2.0/preview/scim/v2/Me", other, true]])
        await host.close()
        host = undefined

        // Continue from the final cursor after another restart: exact terminal empty page.
        host = await openFixtureHost({ packed, fixture, runtime })
        const terminal = await host.run.call("events_list", { account: alias, source, cursor: out2.cursor }, { rules: ALLOW_ALL })
        expect(terminal.ok, `${alias}/${source} terminal: ${terminal.ok ? "" : terminal.message}`).toBe(true)
        if (!terminal.ok) continue
        const out3 = terminal.output as { events: unknown[]; cursor: string; more: boolean; source: string; account: string; owner: unknown; trust: string }
        expect(out3.events).toEqual([])
        expect(out3.more).toBe(false)
        expect(out3.source).toBe(source)
        expect(out3.account).toBe(alias)
        expect(out3.owner).toEqual(owner)
        expect(out3.trust).toBe("untrusted")
        expect(typeof out3.cursor).toBe("string")
        expect(stateText(host.run)).toBe(JSON.stringify(initial))
        await host.close()
        host = undefined

        // A new row after advancing the clock and restarting lists only that row once from the terminal cursor.
        const newNow = DATABRICKS_FIXTURE_BASE_NOW + 10 * 60_000
        const newStart = DATABRICKS_FIXTURE_BASE_NOW + 60_000
        const newEnd = DATABRICKS_FIXTURE_BASE_NOW + 2 * 60_000
        let newRow: HistoryRecord | RunRecord
        if (source === "queries") {
          newRow = {
            query_id: `stmt-${alias}-new`,
            status: "FINISHED",
            statement_type: "SELECT",
            warehouse_id: alias === "work" ? "wh-work" : "wh-personal",
            user_id: alias === "work" ? 101 : 202,
            executed_as_user_id: alias === "work" ? 101 : 202,
            user_name: `ana-${alias}@example.com`,
            query_start_time_ms: newStart,
            query_end_time_ms: newEnd,
            duration: newEnd - newStart,
            rows_produced: 1,
            is_final: true,
            query_text: "SELECT 42",
          }
          controller.addHistoryQuery(alias, newRow as HistoryRecord)
        } else {
          newRow = {
            run_id: alias === "work" ? 301 : 302,
            job_id: alias === "work" ? 42 : 52,
            run_name: `run-${alias}-new`,
            state: { life_cycle_state: "TERMINATED", result_state: "SUCCESS" },
            start_time: newStart,
            end_time: newEnd,
            creator_user_name: `ana-${alias}@example.com`,
            trigger: "ONE_TIME",
            run_type: "JOB_RUN",
            tasks: [],
          }
          controller.addRun(alias, newRow as RunRecord)
        }
        setJournalNow(runtime, newNow)
        host = await openFixtureHost({ packed, fixture, runtime })
        const arrivalStart = requestsOf(host.run).length
        const arrival = await host.run.call("events_list", { account: alias, source, cursor: out3.cursor, limit: 1 }, { rules: ALLOW_ALL })
        expect(arrival.ok, `${alias}/${source} arrival: ${arrival.ok ? "" : arrival.message}`).toBe(true)
        if (!arrival.ok) continue
        const out4 = arrival.output as { events: unknown[]; cursor: string; more: boolean; source: string; account: string; owner: unknown; trust: string }
        expect(out4.events).toEqual([source === "queries" ? expectedQueryEvent(alias, newRow as HistoryRecord) : expectedRunEvent(alias, newRow as RunRecord)])
        expect(out4.more).toBe(false)
        expect(out4.source).toBe(source)
        expect(out4.account).toBe(alias)
        expect(out4.owner).toEqual(owner)
        expect(out4.trust).toBe("untrusted")
        const expectedAfterArrival = clone(initial)
        if (source === "queries") expectedAfterArrival.workspaces[alias].history[(newRow as HistoryRecord).query_id] = clone(newRow as HistoryRecord)
        else expectedAfterArrival.workspaces[alias].runs[String((newRow as RunRecord).run_id)] = clone(newRow as RunRecord)
        expect(stateOf(host.run)).toEqual(expectedAfterArrival)
        const arrivalRequests = requestsOf(host.run).slice(arrivalStart)
        let sawTimeWindowWithNewRow = false
        for (const request of arrivalRequests) {
          const url = new URL(request.url)
          if (source === "queries" && url.pathname === "/api/2.0/sql/history/queries") {
            const start = Number(url.searchParams.get("filter_by.query_start_time_range.start_time_ms"))
            const end = Number(url.searchParams.get("filter_by.query_start_time_range.end_time_ms"))
            expect(Number.isFinite(start) && Number.isFinite(end), `${alias} new-row queries filter numeric`).toBe(true)
            if (start <= newStart && end >= newStart) sawTimeWindowWithNewRow = true
          }
          if (source === "runs" && url.pathname === "/api/2.2/jobs/runs/list") {
            const from = Number(url.searchParams.get("start_time_from"))
            const to = Number(url.searchParams.get("start_time_to"))
            expect(Number.isFinite(from) && Number.isFinite(to), `${alias} new-row runs filter numeric`).toBe(true)
            if (from <= newStart && to >= newStart) sawTimeWindowWithNewRow = true
          }
        }
        expect(sawTimeWindowWithNewRow, `${alias}/${source} actual time filter includes the new row`).toBe(true)
        const nextEmpty = await host.run.call("events_list", { account: alias, source, cursor: out4.cursor, limit: 1 }, { rules: ALLOW_ALL })
        expect(nextEmpty.ok).toBe(true)
        if (nextEmpty.ok) {
          const out5 = nextEmpty.output as { events: unknown[]; more: boolean; owner: unknown }
          expect(out5.events).toEqual([])
          expect(out5.more).toBe(false)
          expect(out5.owner).toEqual(owner)
        }
        await host.close()
        host = undefined

        // Wrong owner after a fresh restart is refused against the complete new state and exact identity-read trace.
        controller.setIdentity(alias, { id: alias === "work" ? "999" : "998", userName: `other-${alias}@example.com`, displayName: "Other Owner" })
        host = await openFixtureHost({ packed, fixture, runtime })
        const expectedOwnerState = clone(expectedAfterArrival)
        expectedOwnerState.workspaces[alias].me = { id: alias === "work" ? "999" : "998", userName: `other-${alias}@example.com`, displayName: "Other Owner" }
        const beforeOwner = { requests: requestsOf(host.run).length, effects: effectsOf(host.run).length }
        const wrongOwner = await host.run.call("events_list", { account: alias, source, cursor: out4.cursor, limit: 1 }, { rules: ALLOW_ALL })
        expect(wrongOwner.ok, `${alias}/${source} wrong owner refused`).toBe(false)
        if (!wrongOwner.ok) expect(wrongOwner.code).toBe("CURSOR_INVALID")
        expect(stateOf(host.run), `${alias}/${source} wrong owner complete state`).toEqual(expectedOwnerState)
        expect(effectsOf(host.run).length).toBe(beforeOwner.effects)
        const ownerRequests = requestsOf(host.run).slice(beforeOwner.requests)
        expect(ownerRequests.map((request) => [request.method, new URL(request.url).pathname, request.account, request.ok])).toEqual([["GET", "/api/2.0/preview/scim/v2/Me", alias, true]])
        await host.close()
        host = undefined
      } finally {
        await host?.close().catch(() => undefined)
        rmSync(runtime.dir, { recursive: true, force: true })
      }
    }
  }, 300_000)
})

describe("dynamic accounts on the packed entry", () => {
  test("persists additions, removes with refusal and sibling isolation, and keeps the full registration set after reopening", async () => {
    const runtime = createHostRuntime()
    setJournalNow(runtime, DATABRICKS_FIXTURE_BASE_NOW)
    const storageFile = join(runtime.dir, "host-storage.json")
    const fixture = createFixture()
    const expectedList = (withTemp: boolean) => ({
      accounts: [
        { account: "work", integration: "databricks-work", mode: "pat", host: DATABRICKS_WORK_HOST, active: true },
        { account: "personal", integration: "databricks-personal", mode: "pat", host: DATABRICKS_PERSONAL_HOST, active: true },
        ...(withTemp ? [{ account: "fixturetemp", integration: "databricks-fixturetemp", mode: "interactive", active: false }] : []),
      ],
      trust: "untrusted",
    })
    const listAccounts = async (host: OpenedFixtureHost, expected: unknown, label: string): Promise<void> => {
      const answer = await host.run.call("accounts_list", {}, { rules: ALLOW_ALL })
      expect(answer.ok, `${label} accounts_list: ${answer.ok ? "" : `${answer.code}: ${answer.message}`}`).toBe(true)
      if (answer.ok) expect(answer.output, `${label} exact accounts_list`).toEqual(expected)
    }
    let host: OpenedFixtureHost | undefined
    try {
      host = await openFixtureHost({ packed, fixture, runtime, storageFile })
      expect(host.run.failure).toBeUndefined()
      await listAccounts(host, expectedList(false), "initial")
      const requestsBefore = requestsOf(host.run).length
      const effectsBefore = effectsOf(host.run).length
      const resourcesAdd = expectedResources(manifest, "databricks", "accounts_add", "default")
      const promptsBefore = host.run.promptedAsks.length
      const storedBefore = existsSync(storageFile) ? JSON.parse(readFileSync(storageFile, "utf8")) : {}
      let deniedAddAsk: PromptedAsk | undefined
      const deniedAdd = await host.run.call("accounts_add", { alias: "fixturetemp", profile: {}, label: "Fixture temporary account" }, {
        rules: ASK("accounts_add"),
        askProbe: "refusal",
        beforeReply: (ask) => {
          deniedAddAsk = ask
          expect(ask).toEqual({ action: "databricks.accounts_add", resources: resourcesAdd, decision: "deny", probe: "refusal" })
          expect(existsSync(storageFile) ? JSON.parse(readFileSync(storageFile, "utf8")) : {}, "denied add changes no storage before decision").toEqual(storedBefore)
        },
      })
      expect(deniedAdd.ok).toBe(false)
      if (!deniedAdd.ok) expect(deniedAdd.code).toBe("PERMISSION_DENIED")
      expect(deniedAddAsk).toBeDefined()
      expect(host.run.promptedAsks.slice(promptsBefore)).toEqual([{ action: "databricks.accounts_add", resources: resourcesAdd, decision: "deny", probe: "refusal" }])
      await listAccounts(host, expectedList(false), "after denied add")
      expect(existsSync(storageFile) ? JSON.parse(readFileSync(storageFile, "utf8")) : {}).toEqual({})
      expect(requestsOf(host.run).length).toBe(requestsBefore)
      expect(effectsOf(host.run).length).toBe(effectsBefore)

      const approveMark = host.run.promptedAsks.length
      let addedAsk: PromptedAsk | undefined
      const added = await host.run.call("accounts_add", { alias: "fixturetemp", profile: {}, label: "Fixture temporary account" }, {
        rules: ASK("accounts_add"),
        askProbe: "approval",
        beforeReply: (ask) => {
          addedAsk = ask
          expect(ask).toEqual({ action: "databricks.accounts_add", resources: resourcesAdd, decision: "approve", probe: "approval" })
          expect(existsSync(storageFile) ? JSON.parse(readFileSync(storageFile, "utf8")) : {}, "approved add writes no storage before decision").toEqual(storedBefore)
        },
      })
      expect(addedAsk).toBeDefined()
      expect(added.ok, added.ok ? "" : added.message).toBe(true)
      if (added.ok) {
        expect(added.output).toMatchObject({
          alias: "fixturetemp",
          name: "databricks-fixturetemp",
          label: "Fixture temporary account",
          problems: [],
        })
        expect(typeof (added.output as { addedAt?: unknown }).addedAt).toBe("string")
      }
      expect(host.run.promptedAsks.slice(approveMark)).toEqual([{ action: "databricks.accounts_add", resources: resourcesAdd, decision: "approve", probe: "approval" }])
      await listAccounts(host, expectedList(true), "after approved add")
      const storedAdd = JSON.parse(readFileSync(storageFile, "utf8")) as Record<string, unknown>
      const addedRecords = storedAdd["accounts.dynamic.v1"] as { alias: string; profile?: unknown; label?: string; addedAt?: string }[]
      expect(addedRecords).toHaveLength(1)
      expect(addedRecords[0]).toMatchObject({
        alias: "fixturetemp",
        label: "Fixture temporary account",
        profile: { mode: "interactive", features: ["jobs", "workspace", "files"] },
      })
      expect(typeof addedRecords[0]?.addedAt).toBe("string")
      expect(requestsOf(host.run).length).toBe(requestsBefore)
      expect(effectsOf(host.run).length).toBe(effectsBefore)
      await host.close()
      host = undefined

      // Reopen with the persisted host storage: the alias and its full list entry survive.
      host = await openFixtureHost({ packed, fixture, runtime, storageFile })
      expect(host.run.failure).toBeUndefined()
      await listAccounts(host, expectedList(true), "reopened after add")
      const resourcesRemove = expectedResources(manifest, "databricks", "accounts_remove", "default")
      const denyRemoveMark = host.run.promptedAsks.length
      let deniedRemoveAsk: PromptedAsk | undefined
      const deniedRemove = await host.run.call("accounts_remove", { alias: "fixturetemp" }, {
        rules: ASK("accounts_remove"),
        askProbe: "refusal",
        beforeReply: (ask) => {
          deniedRemoveAsk = ask
          expect(ask).toEqual({ action: "databricks.accounts_remove", resources: resourcesRemove, decision: "deny", probe: "refusal" })
          expect(JSON.parse(readFileSync(storageFile, "utf8")), "denied remove changes no storage before decision").toEqual(storedAdd)
        },
      })
      expect(deniedRemove.ok).toBe(false)
      if (!deniedRemove.ok) expect(deniedRemove.code).toBe("PERMISSION_DENIED")
      expect(deniedRemoveAsk).toBeDefined()
      expect(host.run.promptedAsks.slice(denyRemoveMark)).toEqual([{ action: "databricks.accounts_remove", resources: resourcesRemove, decision: "deny", probe: "refusal" }])
      await listAccounts(host, expectedList(true), "reopened after denied remove")
      expect(JSON.parse(readFileSync(storageFile, "utf8"))).toEqual(storedAdd)
      expect(requestsOf(host.run).length).toBe(requestsBefore)
      expect(effectsOf(host.run).length).toBe(effectsBefore)

      const approveRemoveMark = host.run.promptedAsks.length
      let removedAsk: PromptedAsk | undefined
      const removed = await host.run.call("accounts_remove", { alias: "fixturetemp" }, {
        rules: ASK("accounts_remove"),
        askProbe: "approval",
        beforeReply: (ask) => {
          removedAsk = ask
          expect(ask).toEqual({ action: "databricks.accounts_remove", resources: resourcesRemove, decision: "approve", probe: "approval" })
          expect(JSON.parse(readFileSync(storageFile, "utf8")), "approved remove writes no storage before decision").toEqual(storedAdd)
        },
      })
      expect(removedAsk).toBeDefined()
      expect(removed.ok, removed.ok ? "" : removed.message).toBe(true)
      if (removed.ok) expect(removed.output).toEqual({ alias: "fixturetemp", name: "databricks-fixturetemp", removed: true, problems: [] })
      expect(host.run.promptedAsks.slice(approveRemoveMark)).toEqual([{ action: "databricks.accounts_remove", resources: resourcesRemove, decision: "approve", probe: "approval" }])
      await listAccounts(host, expectedList(false), "after approved remove")
      const storedAfterRemove = JSON.parse(readFileSync(storageFile, "utf8")) as Record<string, unknown>
      expect(storedAfterRemove["accounts.dynamic.v1"]).toEqual([])
      expect(requestsOf(host.run).length).toBe(requestsBefore)
      expect(effectsOf(host.run).length).toBe(effectsBefore)
      const stale = await host.run.call("probe", { account: "fixturetemp", source: "queries" }, { rules: ALLOW_ALL })
      expect(stale.ok).toBe(false)
      if (!stale.ok) expect(stale.code).toBe("ACCOUNT_UNKNOWN")
      expect(requestsOf(host.run).length).toBe(requestsBefore)
      const staticRemove = await host.run.call("accounts_remove", { alias: "work" }, { rules: ASK("accounts_remove"), askProbe: "approval" })
      expect(staticRemove.ok).toBe(false)
      if (!staticRemove.ok) expect(staticRemove.code).toBe("INPUT_INVALID")
      expect(JSON.parse(readFileSync(storageFile, "utf8"))["accounts.dynamic.v1"]).toEqual([])
      await host.close()
      host = undefined

      // A further fresh host proves the removal persisted and sibling identities are intact.
      host = await openFixtureHost({ packed, fixture, runtime, storageFile })
      expect(host.run.failure).toBeUndefined()
      await listAccounts(host, expectedList(false), "reopened after remove")
      expect(effectsOf(host.run).length).toBe(effectsBefore)
    } finally {
      await host?.close().catch(() => undefined)
      rmSync(runtime.dir, { recursive: true, force: true })
    }
  }, 300_000)
})

describe("compute job run on the stock path", () => {
  test("plans, asks freshly, commits one job run, loses no replay and preserves the exact job state", async () => {
    const runtime = createHostRuntime()
    setJournalNow(runtime, DATABRICKS_FIXTURE_BASE_NOW)
    const fixture = createFixture()
    const host = await openFixtureHost({ packed, fixture, runtime, registrar: "stock" })
    const run = host.run
    try {
      expect(run.failure).toBeUndefined()
      const controller = databricksFixtureController(fixture)
      const planStart = controller.attempts.length
      const planned = await run.call("plan_run", { account: "work", job: { jobId: 42 } }, { rules: ALLOW_ALL })
      expect(planned.ok, planned.ok ? "" : planned.message).toBe(true)
      if (!planned.ok) return
      expect(traceOf(controller.attempts, planStart), "job plan complete ordered trace").toEqual([
        expectedReadStep("/api/2.2/jobs/get", { query: { job_id: "42" } }),
      ])
      const planId = (planned.output as { planId: string }).planId
      const resources = expectedResources(manifest, "databricks", "run", "work")
      const before = { attempts: controller.attempts.length, requests: requestsOf(run).length, effects: effectsOf(run).length, state: stateText(run), prompts: run.promptedAsks.length }
      let refusedRunAsk: PromptedAsk | undefined
      const refused = await run.call("run", { planId }, {
        rules: ASK("run"),
        askProbe: "refusal",
        beforeReply: (ask) => {
          refusedRunAsk = ask
          expect(ask).toEqual({ action: "databricks.run", resources, decision: "deny", probe: "refusal" })
          expect(databricksFixtureController(fixture).attempts.length).toBe(before.attempts)
          expect(requestsOf(run).length).toBe(before.requests)
          expect(effectsOf(run).length).toBe(before.effects)
          expect(stateText(run)).toBe(before.state)
        },
      })
      expect(refused.ok).toBe(false)
      if (!refused.ok) expect(refused.code).toBe("PERMISSION_DENIED")
      expect(refusedRunAsk).toBeDefined()
      expect(run.promptedAsks.slice(before.prompts)).toEqual([{ action: "databricks.run", resources, decision: "deny", probe: "refusal" }])
      expect(databricksFixtureController(fixture).attempts.length).toBe(before.attempts)
      expect(requestsOf(run).length).toBe(before.requests)
      expect(effectsOf(run).length).toBe(before.effects)
      expect(stateText(run)).toBe(before.state)
      let approvedRunAsk: PromptedAsk | undefined
      const approved = await run.invokeTool("databricks.run", { planId }, {
        rules: ASK("run"),
        askProbe: "approval",
        beforeReply: (ask) => {
          approvedRunAsk = ask
          expect(ask).toEqual({ action: "databricks.run", resources, decision: "approve", probe: "approval" })
          expect(databricksFixtureController(fixture).attempts.length).toBe(before.attempts)
          expect(requestsOf(run).length).toBe(before.requests)
          expect(effectsOf(run).length).toBe(before.effects)
          expect(stateText(run)).toBe(before.state)
        },
      })
      expect(approved.ok, approved.ok ? "" : approved.message).toBe(true)
      expect(approvedRunAsk).toBeDefined()
      expect(run.promptedAsks.slice(before.prompts + 1)).toEqual([{ action: "databricks.run", resources, decision: "approve", probe: "approval" }])
      expect(effectsOf(run).slice(before.effects)).toEqual([
        { operation: "jobs.jobs.runNow", account: "work", target: "42", method: "run", detail: { idempotency: planId } },
      ])
      expect(traceOf(controller.attempts, before.attempts), "job commit complete ordered trace").toEqual([
        expectedReadStep("/api/2.2/jobs/get", { query: { job_id: "42" } }),
        mutationStep("POST", "/api/2.2/jobs/run-now", true, 1),
      ])
      const initialState = JSON.parse(before.state) as DatabricksFixtureState
      const expectedState = clone(initialState)
      expectedState.workspaces.work.jobs["42"]!.last_run_id = 701
      expect(stateOf(run)).toEqual(expectedState)
      if (approved.ok) {
        expect(approved.output).toMatchObject({
          state: "running",
          trust: "untrusted",
          runId: 701,
          url: "https://dbc-work.cloud.databricks.com/jobs/42/runs/701",
          output: { state: "running", trust: "untrusted", runId: 701, url: "https://dbc-work.cloud.databricks.com/jobs/42/runs/701" },
        })
      }
      const after = { attempts: databricksFixtureController(fixture).attempts.length, requests: requestsOf(run).length, effects: effectsOf(run).length, state: stateText(run) }
      const replay = await run.call("run", { planId }, { rules: ALLOW_ALL })
      expect(replay.ok).toBe(true)
      if (replay.ok && approved.ok) expect(replay.output).toEqual(approved.output)
      expect(databricksFixtureController(fixture).attempts.length).toBe(after.attempts)
      expect(requestsOf(run).length).toBe(after.requests)
      expect(effectsOf(run).length).toBe(after.effects)
      expect(stateText(run)).toBe(after.state)
    } finally {
      await host.close()
      rmSync(runtime.dir, { recursive: true, force: true })
    }
  }, 180_000)
})
