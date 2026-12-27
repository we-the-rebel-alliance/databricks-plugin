/**
 * The four control plans and their commits: preview purity (a plan sends nothing that changes anything), single-use
 * `planId`, account binding, and the answer's `output` door. Each test drives the real handler with a fake provider, so a
 * plan that quietly acts, or a commit that acts twice, fails here.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import * as z from "zod"
import { PLAN_OUTPUT } from "@we-the-rebel-alliance/plugin-contract/register"
import { planCancel, planSave, planStart, planStop } from "../../src/handlers/changes/control-plans.js"
import cancel from "../../src/handlers/changes/cancel.js"
import stop from "../../src/handlers/changes/stop.js"
import start from "../../src/handlers/start.js"
import save from "../../src/handlers/save/index.js"
import { capChanges } from "../../src/handlers/changes/control.js"
import { DatabricksError } from "../../src/domain/errors.js"
import { loadOptions } from "../../src/options.js"
import { Inputs, Outputs } from "../../src/handlers/schemas.js"
import type { Deps } from "../../src/handlers/deps.js"
import type { Warehouse } from "../../src/ports.js"
import { createHandlers } from "../../src/handlers/index.js"
import { manifest, version } from "../../src/manifest.js"

const RESULTS_DIR = mkdtempSync(join(tmpdir(), "databricks-control-"))
process.on("exit", () => rmSync(RESULTS_DIR, { recursive: true, force: true }))

const running: Warehouse = { id: "wh-small", name: "small", state: "RUNNING", warehouseType: "PRO", serverless: true, clusterSize: "Small", autoStopMins: 5, minNumClusters: 1, maxNumClusters: 1 }
const stopped: Warehouse = { ...running, state: "STOPPED" }

const call = (account = "work") => ({ sessionID: "s", agent: "a", messageID: "m", id: "c", signal: new AbortController().signal, account })

interface Recorder {
  started: number
  stopped: number
  cancelledStatements: string[]
  cancelledRuns: number[]
  submitted: number
}

/** A fake provider that counts every call which changes something, so a plan that acts is caught. */
function deps(overrides: { readonly warehouse?: Warehouse } = {}): { deps: Deps; recorded: Recorder } {
  const recorded: Recorder = { started: 0, stopped: 0, cancelledStatements: [], cancelledRuns: [], submitted: 0 }
  const warehouse = overrides.warehouse ?? running
  const base = {
    options: loadOptions({ accounts: { work: {} } }),
    access: "all",
    auth: {
      account: () => ({ alias: "work", mode: "pat", host: "https://example.cloud.databricks.com", cloud: "aws", features: ["jobs", "workspace", "files"], enforcement: "identity" }),
      accounts: () => [],
      token: async () => ({ accessToken: "x", expiresAt: 0, scopes: [], host: "https://example.cloud.databricks.com" }),
    },
    databricks: {
      me: async () => ({ id: "42", userName: "ana@example.com" }),
      getWarehouse: async () => warehouse,
      startWarehouse: async () => { recorded.started += 1 },
      stopWarehouse: async () => { recorded.stopped += 1 },
      cancelStatement: async (_account: string, statementId: string) => { recorded.cancelledStatements.push(statementId) },
      cancelRun: async (_account: string, runId: number) => { recorded.cancelledRuns.push(runId) },
      getRun: async () => ({ runId: 7, state: { lifeCycleState: "RUNNING" }, startTime: 0, creatorUserName: "ana@example.com" }),
      history: async () => ({ items: [{ queryId: "stmt-1", status: "RUNNING", executedAsUserId: 42 }] }),
      submit: async () => {
        recorded.submitted += 1
        return { statementId: "stmt-1", state: "SUCCEEDED", manifest: { columns: [{ name: "value", typeName: "INT", typeText: "int", position: 0 }], totalRowCount: 1 }, rows: [["1"]] }
      },
    },
    reads: {
      prepare: async (request: { sql: string; warehouse?: string }) => ({
        sent: request.sql,
        warehouseId: request.warehouse ?? warehouse.id,
        warehouse,
        tables: ["main.default.orders"],
        enforcement: "identity" as const,
        warnings: [],
      }),
    },
    ledger: {
      totals: async () => ({ startsToday: 0, dbuHoursToday: 0, startsSession: 0, dbuHoursSession: 0, estimate: true }),
      charge: async () => ({ recorded: true, totals: { startsToday: 1, dbuHoursToday: 0, startsSession: 1, dbuHoursSession: 0, estimate: true } }),
      starts: async () => [],
    },
    clock: { now: () => 1_000_000, uuid: () => "id" },
  }
  return { deps: base as unknown as Deps, recorded }
}

/** A fake provider whose warehouse can move between calls, so a commit's re-read sees a change. */
function movable(overrides: { readonly warehouse?: Warehouse } = {}) {
  const base = deps(overrides)
  let current = overrides.warehouse ?? running
  ;(base.deps.databricks as unknown as { getWarehouse: () => Promise<Warehouse> }).getWarehouse = async () => current
  // The read path's prepare answers the same warehouse it would read now, as the real one does.
  ;(base.deps.reads as unknown as { prepare: (request: { sql: string; warehouse?: string }) => Promise<unknown> }).prepare = async (request) => ({
    sent: request.sql,
    warehouseId: request.warehouse ?? current.id,
    warehouse: current,
    tables: ["main.default.orders"],
    enforcement: "identity" as const,
    warnings: [],
  })
  return { deps: base.deps, recorded: base.recorded, move: (next: Warehouse) => { current = next } }
}

/**
 * A plan as the register stores it, with the fingerprint rewritten as the review's tamper cases need. The commit reads
 * `call.plan`, so replacing one field of the stored plan is what a plan made for something else looks like.
 */
function tampered(planned: unknown, change: (plan: Record<string, unknown>) => void, account = "work"): { plan: unknown } {
  const held = (planned as { plan: Record<string, unknown> }).plan
  const plan: Record<string, unknown> = { ...held, fingerprint: { ...(held.fingerprint as Record<string, unknown>) }, account }
  change(plan)
  return { plan }
}

/** The register's `call.plan`: the planning handler's answer, as the commit receives it. */
function planOf(answer: unknown, account = "work"): { plan: unknown } {
  return { plan: { ...(answer as { plan: Record<string, unknown> }).plan, account } }
}

describe("the control plans", () => {
  it("preview a save without sending a statement, with a finite conditional bound and gaps", async () => {
    const { deps: d, recorded } = deps()
    const planned = (await planSave({ account: "work", sql: "SELECT 1", warehouse: "wh-small", path: ".databricks/results/out.csv" }, call(), d)) as {
      method: string
      output: {
        state: string
        kind: string
        format: string
        cost: { boundUsdMicros: number | null; estimateUsdMicros: number | null; guaranteedUpperBoundUsdMicros: null; boundGuaranteed: boolean; units: { boundDbuHours?: number }; hostCeiling: { status: string }; unknown: readonly string[] }
      }
      trust: string
      plan: { kind: string; payload: { sql: string; format: string } }
    }
    expect(planned.method).toBe("save")
    expect(planned.output).toMatchObject({ state: "planned", kind: "save", format: "csv" })
    expect(planned.output.cost).toMatchObject({
      boundUsdMicros: 1_540_000,
      estimateUsdMicros: 1_540_000,
      guaranteedUpperBoundUsdMicros: null,
      boundGuaranteed: false,
      hostCeiling: { status: "missing" },
    })
    expect(planned.output.cost.units.boundDbuHours).toBeGreaterThan(0)
    expect(planned.output.cost.unknown.length).toBeGreaterThan(0)
    expect(planned.plan.payload.sql).toBe("SELECT 1")
    expect(recorded.submitted, "a plan sends no statement").toBe(0)
    expect(Outputs.plan_save.safeParse(planned.output).success).toBe(true)
  })

  it("preview a cancel without cancelling, and bind the commit to the same statement", async () => {
    const { deps: d, recorded } = deps()
    const planned = (await planCancel({ account: "work", statementId: "stmt-1" }, call(), d)) as {
      method: string
      output: { state: string; target: { kind: string; id: string; owner: string } }
      plan: unknown
    }
    expect(planned.method).toBe("cancel")
    expect(planned.output.target).toMatchObject({ kind: "statement", id: "stmt-1", owner: "42" })
    expect(recorded.cancelledStatements).toEqual([])
    const answer = (await cancel({ planId: "plan-cancel" }, { ...call(), plan: planOf(planned) }, d)) as { cancelled: string; output: { cancelled: string } }
    expect(recorded.cancelledStatements).toEqual(["stmt-1"])
    expect(answer.cancelled).toBe("statement stmt-1")
    expect(answer.output.cancelled).toBe("statement stmt-1")
  })

  it("refuses a cancel plan for a finished statement", async () => {
    const { deps: d } = deps()
    ;(d.databricks as unknown as { history: () => Promise<unknown> }).history = async () => ({ items: [{ queryId: "stmt-1", status: "FINISHED", executedAsUserId: 42 }] })
    const error = (await planCancel({ account: "work", statementId: "stmt-1" }, call(), d).catch((caught: unknown) => caught)) as { code: string }
    expect(error.code).toBe("INPUT_INVALID")
  })

  it("preview a stop without stopping, then stop on commit", async () => {
    const { deps: d, recorded } = deps()
    const planned = (await planStop({ account: "work", warehouse: "wh-small" }, call(), d)) as {
      method: string
      output: { state: string; warehouse: { id: string; state: string }; stopped: boolean }
      plan: unknown
    }
    expect(planned.method).toBe("stop")
    expect(planned.output).toMatchObject({ state: "planned", stopped: false })
    expect(planned.output.warehouse).toMatchObject({ id: "wh-small", state: "RUNNING" })
    expect(recorded.stopped, "a plan stops nothing").toBe(0)
    const answer = (await stop({ planId: "plan-stop" }, { ...call(), plan: planOf(planned) }, d)) as { stopped: boolean; output: { stopped: boolean } }
    expect(recorded.stopped).toBe(1)
    expect(answer.stopped).toBe(true)
    expect(answer.output.stopped).toBe(true)
  })

  it("preview a stop of an already stopped warehouse as a no-op", async () => {
    const { deps: d } = deps({ warehouse: stopped })
    const planned = (await planStop({ account: "work", warehouse: "wh-small" }, call(), d)) as { output: { stopped: boolean } }
    expect(planned.output.stopped).toBe(true)
  })

  it("previews a stopped start without starting, then starts and charges the ledger on commit", async () => {
    const { deps: d, recorded } = deps({ warehouse: stopped })
    let current = stopped
    ;(d.databricks as unknown as { getWarehouse: () => Promise<Warehouse> }).getWarehouse = async () => current
    ;(d.databricks as unknown as { startWarehouse: () => Promise<void> }).startWarehouse = async () => {
      recorded.started += 1
      current = { ...current, state: "RUNNING" }
    }
    const planned = (await planStart({ account: "work", warehouse: "wh-small", wait: 0 }, call(), d)) as {
      method: string
      cost: { kind: string; unit?: string; limit?: number; estimate?: number }
      output: { state: string; kind: string; warehouse: { id: string; state: string }; cost: { leastUsdMicros?: number; boundUsdMicros: number | null; guaranteedUpperBoundUsdMicros: null; unknown: readonly string[] } }
      plan: unknown
    }
    expect(planned.method).toBe("start")
    expect(planned.output).toMatchObject({ state: "planned", kind: "start" })
    expect(planned.output.warehouse).toMatchObject({ id: "wh-small", state: "STOPPED" })
    expect(planned.output.cost).toMatchObject({ leastUsdMicros: 700_000, boundUsdMicros: 700_000, guaranteedUpperBoundUsdMicros: null })
    expect(planned.output.cost.unknown.some((line) => line.includes("inactivity"))).toBe(true)
    expect(planned.cost).toMatchObject({ kind: "unknown", unit: "DBU", limit: 1, estimate: 1 })
    expect(planned.cost).not.toHaveProperty("usd_micros")
    expect(recorded.started, "a plan starts nothing").toBe(0)
    const answer = (await start({ planId: "plan-start" }, { ...call(), plan: planOf(planned) }, d)) as { state: string; status: string; trust: string }
    expect(answer).toMatchObject({ state: "ok", status: "RUNNING", trust: "untrusted" })
    expect(recorded.started).toBe(1)
    expect(recorded.submitted).toBe(0)
  })

  it("binds every control plan to its own account, and refuses another account's plan", async () => {
    const { deps: d } = deps()
    const planned = await planCancel({ account: "work", statementId: "stmt-1" }, call(), d)
    const error = (await cancel({ planId: "plan-cancel" }, { ...call("personal"), plan: planOf(planned, "work") }, d).catch((caught: unknown) => caught)) as { code: string }
    expect(error.code).toBe("PLAN_CALLER_MISMATCH")
  })

  it("refuses a plan committed through another control's method", async () => {
    const { deps: d } = deps()
    const planned = await planCancel({ account: "work", statementId: "stmt-1" }, call(), d)
    const error = (await stop({ planId: "plan-stop" }, { ...call(), plan: planOf(planned) }, d).catch((caught: unknown) => caught)) as { code: string }
    expect(error.code).toBe("CATEGORY_MISMATCH")
  })

  it("runs a save commit on stock OpenCode and writes the planned result", async () => {
    const { deps: d, recorded } = deps()
    ;(d as unknown as { options: ReturnType<typeof loadOptions> }).options = loadOptions({ accounts: { work: {} }, resultsDir: RESULTS_DIR })
    const planned = await planSave({ account: "work", sql: "SELECT 1", warehouse: "wh-small", path: join(RESULTS_DIR, "out.csv") }, call(), d)
    const answer = (await save({ planId: "plan-save" }, { ...call(), plan: planOf(planned) }, d)) as { state: string; format: string; rows: number; trust: string }
    expect(answer).toMatchObject({ state: "ok", format: "csv", rows: 1, trust: "untrusted" })
    expect(recorded.submitted).toBe(1)
  })

  it("refuses a free start plan committed after the running warehouse was resized", async () => {
    const { deps: d } = deps()
    const planned = await planStart({ account: "work", warehouse: "wh-small", wait: 0 }, call(), d)
    ;(d.databricks as unknown as { getWarehouse: () => Promise<Warehouse> }).getWarehouse = async () => ({ ...running, clusterSize: "Medium" })
    const error = (await start({ planId: "plan-start" }, { ...call(), plan: planOf(planned) }, d).catch((caught: unknown) => caught)) as { code: string }
    expect(error.code).toBe("PLAN_CHANGED")
  })

  it("declares every control plan's input without an account in its commit", () => {
    for (const name of ["save", "cancel", "stop", "start"] as const) {
      const parsed = Inputs[name].safeParse({ planId: "plan-1" })
      expect(parsed.success, name).toBe(true)
      expect(Inputs[name].safeParse({ planId: "plan-1", account: "work" }).success, name).toBe(false)
    }
    expect(Inputs.plan_stop.safeParse({ warehouse: "wh-small" }).success).toBe(true)
    expect(Inputs.plan_cancel.safeParse({}).success).toBe(true)
  })

  it("refuses an empty save path, so a save cannot preview `pending` and write the statement id", () => {
    expect(Inputs.plan_save.safeParse({ sql: "SELECT 1", path: "" }).success).toBe(false)
    expect(Inputs.plan_save.safeParse({ sql: "SELECT 1", path: "results/out.csv" }).success).toBe(true)
    expect(Inputs.plan_save.safeParse({ sql: "SELECT 1" }).success).toBe(true)
  })
})

describe("a save commit refuses a plan the warehouse or the payload outgrew", () => {
  it("refuses a save whose warehouse was resized since the preview before any provider call", async () => {
    const { deps: d, move } = movable()
    const planned = await planSave({ account: "work", sql: "SELECT 1", warehouse: "wh-small" }, call(), d)
    move({ ...running, clusterSize: "Medium" })
    const error = (await save({ planId: "plan-save" }, { ...call(), plan: planOf(planned) }, d).catch((caught: unknown) => caught)) as DatabricksError
    expect(error.code).toBe("PLAN_CHANGED")
    expect(error.detail).toContain("was made when")
  })

  it("refuses a save whose auto-stop changed since the preview before any provider call", async () => {
    const { deps: d, move } = movable()
    const planned = await planSave({ account: "work", sql: "SELECT 1", warehouse: "wh-small" }, call(), d)
    move({ ...running, autoStopMins: 60 })
    const error = (await save({ planId: "plan-save" }, { ...call(), plan: planOf(planned) }, d).catch((caught: unknown) => caught)) as DatabricksError
    expect(error.code).toBe("PLAN_CHANGED")
    expect(error.detail).toContain("was made when")
  })

  it("refuses a save whose sql was tampered with since the preview", async () => {
    const { deps: d } = movable()
    const planned = await planSave({ account: "work", sql: "SELECT 1", warehouse: "wh-small" }, call(), d)
    const error = (
      await save(
        { planId: "plan-save" },
        {
          ...call(),
          plan: tampered(planned, (plan) => {
            plan.payload = { ...(plan.payload as Record<string, unknown>), sql: "SELECT * FROM main.default.secrets" }
          }),
        },
        d,
      ).catch((caught: unknown) => caught)
    ) as DatabricksError
    expect(error.code).toBe("PLAN_CHANGED")
    expect(error.detail).toContain("SQL text")
  })

  it("refuses a save whose path was tampered with since the preview", async () => {
    const { deps: d } = movable()
    const planned = await planSave({ account: "work", sql: "SELECT 1", warehouse: "wh-small", path: ".databricks/results/out.csv" }, call(), d)
    const error = (
      await save(
        { planId: "plan-save" },
        {
          ...call(),
          plan: tampered(planned, (plan) => {
            plan.payload = { ...(plan.payload as Record<string, unknown>), path: ".databricks/results/other.csv" }
          }),
        },
        d,
      ).catch((caught: unknown) => caught)
    ) as DatabricksError
    expect(error.code).toBe("PLAN_CHANGED")
    expect(error.detail).toContain("file path")
  })
})

describe("a plan stop and start refuse a warehouse that moved", () => {
  it("refuses plan_stop on a warehouse that is stopping", async () => {
    const { deps: d } = deps({ warehouse: { ...running, state: "STOPPING" } })
    const error = (await planStop({ account: "work", warehouse: "wh-small" }, call(), d).catch((caught: unknown) => caught)) as DatabricksError
    expect(error.code).toBe("INPUT_INVALID")
    expect(error.detail).toContain("stopping")
  })

  it("refuses plan_stop on a deleted warehouse", async () => {
    const { deps: d } = deps({ warehouse: { ...running, state: "DELETED" } })
    const error = (await planStop({ account: "work", warehouse: "wh-small" }, call(), d).catch((caught: unknown) => caught)) as DatabricksError
    expect(error.code).toBe("INPUT_INVALID")
  })

  it("refuses a stop committed after the warehouse started again (STOPPED to RUNNING)", async () => {
    const { deps: d, move } = movable({ warehouse: stopped })
    const planned = await planStop({ account: "work", warehouse: "wh-small" }, call(), d)
    move(running)
    const error = (await stop({ planId: "plan-stop" }, { ...call(), plan: planOf(planned) }, d).catch((caught: unknown) => caught)) as DatabricksError
    expect(error.code).toBe("PLAN_CHANGED")
    expect(error.detail).toContain("state")
  })

  it("refuses a stop committed after the minClusters bound rose", async () => {
    const { deps: d, move } = movable()
    const planned = await planStop({ account: "work", warehouse: "wh-small" }, call(), d)
    move({ ...running, minNumClusters: 2, maxNumClusters: 4 })
    const error = (await stop({ planId: "plan-stop" }, { ...call(), plan: planOf(planned) }, d).catch((caught: unknown) => caught)) as DatabricksError
    expect(error.code).toBe("PLAN_CHANGED")
    expect(error.detail).toContain("minClusters")
  })

  it("refuses a start committed after the warehouse stopped (RUNNING to STOPPED)", async () => {
    const { deps: d, move } = movable()
    const planned = await planStart({ account: "work", warehouse: "wh-small", wait: 0 }, call(), d)
    move(stopped)
    const error = (await start({ planId: "plan-start" }, { ...call(), plan: planOf(planned) }, d).catch((caught: unknown) => caught)) as DatabricksError
    expect(error.code).toBe("PLAN_CHANGED")
    expect(error.detail).toContain("state")
  })

  it("refuses a free start plan committed after the minClusters bound rose", async () => {
    const { deps: d, move } = movable()
    const planned = await planStart({ account: "work", warehouse: "wh-small", wait: 0 }, call(), d)
    move({ ...running, minNumClusters: 2, maxNumClusters: 4 })
    const error = (await start({ planId: "plan-start" }, { ...call(), plan: planOf(planned) }, d).catch((caught: unknown) => caught)) as DatabricksError
    expect(error.code).toBe("PLAN_CHANGED")
    expect(error.detail).toContain("minClusters")
  })
})

describe("a plan's changes stay inside the contract's confirmation limits", () => {
  /** A handler table over the fake provider, so a plan is checked through the register's own plan answer schema. */
  function registered(d: Deps) {
    d.databricks.listCatalogs = async () => ({ items: [] })
    d.databricks.listSchemas = async () => ({ items: [] })
    d.databricks.listTables = async () => ({ items: [] })
    d.databricks.listFunctions = async () => ({ items: [] })
    d.databricks.listVolumes = async () => ({ items: [] })
    d.databricks.listModels = async () => []
    d.databricks.listTagAssignments = async () => []
    d.databricks.effectivePermissions = async () => []
    d.databricks.getTable = async () => ({ fullName: "main.default.orders", tableType: "MANAGED", columns: [] })
    d.databricks.getFunction = async () => ({ fullName: "main.default.f", routineBody: "SQL", isTableFunction: false })
    const handlers = createHandlers({ deps: d, manifest, version, hostVersion: "2.6.7", accountProblems: [] })
    const events: { event: string; data: unknown }[] = []
    const bus = { name: "databricks", async emit(event: string, data: unknown) { events.push({ event, data }); return { ok: true as const } } }
    const methodCall = {
      sessionID: "s",
      agent: "a",
      messageID: "m",
      id: "c",
      signal: new AbortController().signal,
      account: "work",
      progress: async () => undefined,
      traceparent: "00-0-0-01",
      bus,
      unguardedAgents: async () => ({ ok: true as const, agents: [] }),
      door: "rpc" as const,
    }
    return { handlers, events, methodCall }
  }

  /** The register's own check of a plan's answer: its `PLAN_OUTPUT` limits are what a preview must fit. */
  const planAnswer = z.fromJSONSchema(PLAN_OUTPUT as never)

  /** The plan a caller receives: the register mints the planId and keeps only the fields §8 publishes. */
  function publicPlan(answer: { readonly method?: string } & Record<string, unknown>) {
    const value: Record<string, unknown> = { planId: "plan-1", method: answer.method }
    for (const field of ["output", "reaches", "changes", "cost", "trust"]) if (Object.hasOwn(answer, field)) value[field] = answer[field]
    return value
  }

  it("clamps a 1000-character save path to 500 characters and passes the register's plan answer", async () => {
    const { handlers, methodCall } = registered(deps().deps)
    const long = `${".databricks/results/"}${"a".repeat(1000)}.csv`
    const planned = (await handlers.plan_save?.run({ account: "work", sql: "SELECT 1", warehouse: "wh-small", path: long }, methodCall)) as {
      changes?: readonly string[]
    }
    expect(planned.changes).toBeDefined()
    for (const line of planned.changes ?? []) expect(line.length).toBeLessThanOrEqual(500)
    expect(planAnswer.safeParse(publicPlan(planned)).success).toBe(true)
  })

  it("clamps a 600-character warehouse name in plan_stop and plan_start, and passes the register's plan answer", async () => {
    const longName = "w".repeat(600)
    const { handlers, methodCall } = registered(deps({ warehouse: { ...running, name: longName } }).deps)
    for (const name of ["plan_stop", "plan_start"] as const) {
      const planned = (await handlers[name]?.run({ account: "work", warehouse: "wh-small" }, methodCall)) as { changes?: readonly string[] }
      expect(planned.changes, name).toBeDefined()
      for (const line of planned.changes ?? []) expect(line.length, name).toBeLessThanOrEqual(500)
      expect(planAnswer.safeParse(publicPlan(planned)).success, name).toBe(true)
    }
  })

  it("caps more than 20 change lines at 20, folding the overflow into the last", () => {
    const lines = Array.from({ length: 25 }, (_, index) => `Note ${index + 1}.`)
    const capped = capChanges(lines)
    expect(capped).toHaveLength(20)
    expect(capped[19]).toContain("more notes omitted")
    expect(capped[0]).toBe("Note 1.")
  })
})

describe("the control commits nudge the changed event", () => {
  /** A handler table over the fake provider, with a bus that records every nudge. */
  function wired() {
    const { deps: d } = deps()
    ;(d as unknown as { options: ReturnType<typeof loadOptions> }).options = loadOptions({ accounts: { work: {} }, resultsDir: RESULTS_DIR })
    d.databricks.listCatalogs = async () => ({ items: [] })
    d.databricks.listSchemas = async () => ({ items: [] })
    d.databricks.listTables = async () => ({ items: [] })
    d.databricks.listFunctions = async () => ({ items: [] })
    d.databricks.listVolumes = async () => ({ items: [] })
    d.databricks.listModels = async () => []
    d.databricks.listTagAssignments = async () => []
    d.databricks.effectivePermissions = async () => []
    d.databricks.getTable = async () => ({ fullName: "main.default.orders", tableType: "MANAGED", columns: [] })
    d.databricks.getFunction = async () => ({ fullName: "main.default.f", routineBody: "SQL", isTableFunction: false })
    const handlers = createHandlers({ deps: d, manifest, version, hostVersion: "2.6.7", accountProblems: [] })
    const events: { event: string; data: unknown }[] = []
    const bus = { name: "databricks", async emit(event: string, data: unknown) { events.push({ event, data }); return { ok: true as const } } }
    const methodCall = (account = "work") => ({
      sessionID: "s",
      agent: "a",
      messageID: "m",
      id: "c",
      signal: new AbortController().signal,
      account,
      progress: async () => undefined,
      traceparent: "00-0-0-01",
      bus,
      unguardedAgents: async () => ({ ok: true as const, agents: [] }),
      door: "rpc" as const,
    })
    return { handlers, events, methodCall }
  }

  /** One method's handler, or a failure that names the missing method rather than a non-null assertion. */
  function method(handlers: ReturnType<typeof wired>["handlers"], name: string) {
    const handler = handlers[name]
    if (handler === undefined) throw new Error(`no handler for ${name}`)
    return handler
  }

  it("nudges once on a stop commit, and never on its plan", async () => {
    const { handlers, events, methodCall } = wired()
    const planned = (await method(handlers, "plan_stop").run({ account: "work", warehouse: "wh-small" }, methodCall())) as { plan: unknown }
    expect(events, "a plan nudges nothing").toEqual([])
    await method(handlers, "stop").run({ planId: "plan-stop" }, { ...methodCall(), plan: planned })
    expect(events).toHaveLength(1)
    expect(events[0]?.event).toBe("changed")
    expect(events[0]?.data).toMatchObject({ capability: "databricks.queries", account: "work", reason: "write" })
  })

  it("nudges once on a start commit, and never on its plan", async () => {
    const { handlers, events, methodCall } = wired()
    const planned = (await method(handlers, "plan_start").run({ account: "work", warehouse: "wh-small" }, methodCall())) as { plan: unknown }
    expect(events, "a plan nudges nothing").toEqual([])
    // The fake provider reports the same RUNNING warehouse, so a start of a running warehouse is a no-op that still
    // nudges, because `start` is a write.
    await method(handlers, "start").run({ planId: "plan-start" }, { ...methodCall(), plan: planned })
    expect(events).toHaveLength(1)
    expect(events[0]?.event).toBe("changed")
    expect(events[0]?.data).toMatchObject({ capability: "databricks.queries", account: "work", reason: "write" })
  })

  it("nudges nothing on a save commit, which writes a local file only", async () => {
    const { handlers, events, methodCall } = wired()
    const planned = (await method(handlers, "plan_save").run({ account: "work", sql: "SELECT 1", warehouse: "wh-small" }, methodCall())) as { plan: unknown }
    await method(handlers, "save").run({ planId: "plan-save" }, { ...methodCall(), plan: planned }).catch(() => undefined)
    expect(events).toEqual([])
  })
})
