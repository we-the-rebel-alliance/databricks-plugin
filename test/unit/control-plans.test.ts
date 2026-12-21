/**
 * The four control plans and their commits: preview purity (a plan sends nothing that changes anything), single-use
 * `planId`, account binding, and the answer's `output` door. Each test drives the real handler with a fake provider, so a
 * plan that quietly acts, or a commit that acts twice, fails here.
 */
import { describe, expect, it } from "vitest"
import { planCancel, planSave, planStart, planStop } from "../../src/handlers/changes/control-plans.js"
import cancel from "../../src/handlers/changes/cancel.js"
import stop from "../../src/handlers/changes/stop.js"
import start from "../../src/handlers/start.js"
import save from "../../src/handlers/save/index.js"
import { DatabricksError } from "../../src/domain/errors.js"
import { loadOptions } from "../../src/options.js"
import { Inputs, Outputs } from "../../src/handlers/schemas.js"
import type { Deps } from "../../src/handlers/deps.js"
import type { Warehouse } from "../../src/ports.js"
import { createHandlers } from "../../src/handlers/index.js"
import { manifest, version } from "../../src/manifest.js"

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
      submit: async () => { recorded.submitted += 1; return { statementId: "stmt-1", state: "SUCCEEDED", manifest: { columns: [], totalRowCount: 0 } } },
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

/** The register's `call.plan`: the planning handler's answer, as the commit receives it. */
function planOf(answer: unknown, account = "work"): { plan: unknown } {
  return { plan: { ...(answer as { plan: Record<string, unknown> }).plan, account } }
}

describe("the control plans", () => {
  it("preview a save without sending a statement, and write only on commit", async () => {
    const { deps: d, recorded } = deps()
    const planned = (await planSave({ account: "work", sql: "SELECT 1", warehouse: "wh-small", path: ".databricks/results/out.csv" }, call(), d)) as {
      method: string
      output: { state: string; kind: string; format: string }
      trust: string
      plan: { kind: string; payload: { sql: string; format: string } }
    }
    expect(planned.method).toBe("save")
    expect(planned.output).toMatchObject({ state: "planned", kind: "save", format: "csv" })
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

  it("preview a start without starting, then start on commit", async () => {
    const { deps: d, recorded } = deps({ warehouse: stopped })
    const planned = (await planStart({ account: "work", warehouse: "wh-small", wait: 0 }, call(), d)) as {
      method: string
      output: { state: string; kind: string; warehouse: { id: string; state: string } }
      plan: unknown
    }
    expect(planned.method).toBe("start")
    expect(planned.output).toMatchObject({ state: "planned", kind: "start" })
    expect(planned.output.warehouse).toMatchObject({ id: "wh-small", state: "STOPPED" })
    expect(recorded.started, "a plan starts nothing").toBe(0)
    // The warehouse is STOPPED when the commit reads it and RUNNING once the start is accepted, as Databricks reports it.
    let accepted = false
    ;(d.databricks as unknown as { getWarehouse: () => Promise<Warehouse>; startWarehouse: () => Promise<void> }).getWarehouse = async () => (accepted ? running : stopped)
    ;(d.databricks as unknown as { startWarehouse: () => Promise<void> }).startWarehouse = async () => { accepted = true; recorded.started += 1 }
    const answer = (await start({ planId: "plan-start" }, { ...call(), plan: planOf(planned) }, d)) as { status: string; output: { status: string } }
    expect(recorded.started).toBe(1)
    expect(answer.status).toBe("RUNNING")
    expect(answer.output.status).toBe("RUNNING")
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

  it("commits a save by running only the planned read, with the one documented fallback", async () => {
    const { deps: d, recorded } = deps()
    const planned = await planSave({ account: "work", sql: "SELECT 1", warehouse: "wh-small" }, call(), d)
    const error = (await save({ planId: "plan-save" }, { ...call(), plan: planOf(planned) }, d).catch((caught: unknown) => caught)) as DatabricksError
    // The fake provider answers no links, so the save falls back to the design's inline read once, then refuses rather
    // than writing an empty file. Two submits are the link attempt and that one fallback, never a retry of a write.
    expect(error).toBeInstanceOf(DatabricksError)
    expect(error.code).toBe("UNAVAILABLE")
    expect(recorded.submitted).toBe(2)
  })

  it("refuses a start plan committed after the warehouse was resized", async () => {
    const { deps: d } = deps({ warehouse: stopped })
    const planned = await planStart({ account: "work", warehouse: "wh-small", wait: 0 }, call(), d)
    ;(d.databricks as unknown as { getWarehouse: () => Promise<Warehouse> }).getWarehouse = async () => ({ ...stopped, clusterSize: "Medium" })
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
})

describe("the control commits nudge the changed event", () => {
  /** A handler table over the fake provider, with a bus that records every nudge. */
  function wired() {
    const { deps: d } = deps()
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
    const handlers = createHandlers({ deps: d, manifest, version, hostVersion: "2.6.4", accountProblems: [] })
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
