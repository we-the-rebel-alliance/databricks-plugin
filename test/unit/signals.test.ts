/**
 * The advertised `bus` signal on the sources: a successful free provider write emits one typed `changed` nudge scoped
 * to the capability and account; a plan, a refusal and a local-only save emit none. A paid SQL commit runs on stock
 * OpenCode after the forced confirmation and emits its own nudge.
 */
import { describe, expect, it } from "vitest"
import { manifest, version } from "../../src/manifest.js"
import { createHandlers } from "../../src/handlers/index.js"
import { loadOptions } from "../../src/options.js"
import { DatabricksError } from "../../src/domain/errors.js"
import type { Deps } from "../../src/handlers/deps.js"
import type { Warehouse } from "../../src/ports.js"

const warehouse: Warehouse = { id: "wh-small", name: "small", state: "RUNNING", warehouseType: "PRO", serverless: true, clusterSize: "Small", autoStopMins: 5, minNumClusters: 1, maxNumClusters: 1 }

function wired(options: { readonly failStop?: boolean } = {}) {
  const events: { event: string; data: unknown }[] = []
  let submitted = 0
  let stopped = 0
  let cancelledRuns = 0
  const deps = {
    options: loadOptions({ accounts: { work: {} } }),
    access: "all",
    auth: {
      account: () => ({ alias: "work", mode: "pat", host: "https://example.cloud.databricks.com", cloud: "aws", features: ["jobs"], enforcement: "identity" }),
      accounts: () => [],
      token: async () => ({ accessToken: "example", expiresAt: 0, scopes: [], host: "https://example.cloud.databricks.com" }),
    },
    databricks: {
      me: async () => ({ id: "42", userName: "ana@example.com" }),
      getWarehouse: async () => warehouse,
      stopWarehouse: async () => {
        stopped += 1
        if (options.failStop) throw new DatabricksError("PERMISSION_DENIED", "the warehouse refused the stop")
      },
      getRun: async () => ({ runId: 7, state: { lifeCycleState: "RUNNING" }, startTime: 0, creatorUserName: "ana@example.com" }),
      cancelRun: async () => { cancelledRuns += 1 },
      getTable: async () => {
        throw new DatabricksError("NOT_FOUND", "no table")
      },
      getFunction: async () => {
        throw new DatabricksError("NOT_FOUND", "no function")
      },
      listCatalogs: async () => ({ items: [] }),
      listSchemas: async () => ({ items: [] }),
      listTables: async () => ({ items: [] }),
      listFunctions: async () => ({ items: [] }),
      listVolumes: async () => ({ items: [] }),
      listModels: async () => [],
      listTagAssignments: async () => [],
      effectivePermissions: async () => [],
      history: async () => ({ items: [] }),
      getJob: async () => ({ jobId: 42, name: "nightly", tasks: [] }),
      runNow: async () => ({ runId: 701 }),
      submit: async () => {
        submitted += 1
        return { statementId: "stmt-write", state: "SUCCEEDED" as const, manifest: { columns: [], totalRowCount: 0 } }
      },
    },
    reads: { prepare: async () => Promise.reject(new Error("not used")) },
    ledger: {
      totals: async () => ({ startsToday: 0, dbuHoursToday: 0, startsSession: 0, dbuHoursSession: 0, estimate: true }),
      charge: async () => ({ recorded: true, totals: { startsToday: 0, dbuHoursToday: 0, startsSession: 0, dbuHoursSession: 0, estimate: true } }),
      starts: async () => [],
    },
    clock: { now: () => 1_000_000, uuid: () => "fake-uuid" },
  } as unknown as Deps
  const handlers = createHandlers({ deps, manifest, version, hostVersion: "2.6.7", accountProblems: [] })
  const bus = { name: "databricks", async emit(event: string, data: unknown) { events.push({ event, data }); return { ok: true as const } } }
  const call = (plan?: unknown) => ({
    sessionID: "session-work",
    agent: "build",
    messageID: "message-1",
    id: "call-1",
    signal: new AbortController().signal,
    account: "work",
    progress: async () => undefined,
    traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    bus,
    unguardedAgents: async () => ({ ok: true as const, agents: [] }),
    door: "rpc" as const,
    ...(plan === undefined ? {} : { plan }),
  })
  return { handlers, events, call, submitted: () => submitted, stopped: () => stopped, cancelledRuns: () => cancelledRuns }
}

describe("the advertised changed signal", () => {
  it("nudges databricks.queries once after a free stop commit and never on its preview", async () => {
    const { handlers, events, call } = wired()
    const planned = (await handlers.plan_stop!.run({ account: "work", warehouse: "wh-small" }, call())) as { plan: unknown }
    expect(events).toEqual([])
    await handlers.stop!.run({ planId: "plan-stop" }, call(planned))
    expect(events).toEqual([{ event: "changed", data: { capability: "databricks.queries", account: "work", reason: "write" } }])
  })

  it("nudges databricks.runs after a free cancel-run commit", async () => {
    const { handlers, events, call, cancelledRuns } = wired()
    const planned = (await handlers.plan_cancel!.run({ account: "work", runId: 7 }, call())) as { plan: unknown }
    expect(events).toEqual([])
    await handlers.cancel!.run({ planId: "plan-cancel" }, call(planned))
    expect(cancelledRuns()).toBe(1)
    expect(events).toEqual([{ event: "changed", data: { capability: "databricks.runs", account: "work", reason: "write" } }])
  })

  it("nudges databricks.queries once after a paid SQL write runs on stock OpenCode", async () => {
    const { handlers, events, call, submitted } = wired()
    const planned = (await handlers.plan_write!.run({ account: "work", warehouse: "wh-small", sql: "CREATE TABLE main.default.orders (id INT)" }, call())) as { plan: unknown }
    await handlers.write!.run({ planId: "plan-write" }, call(planned))
    expect(submitted()).toBe(1)
    expect(events).toEqual([{ event: "changed", data: { capability: "databricks.queries", account: "work", reason: "write" } }])
  })

  it("emits no nudge when the free stop fails", async () => {
    const { handlers, events, call } = wired({ failStop: true })
    const planned = (await handlers.plan_stop!.run({ account: "work", warehouse: "wh-small" }, call())) as { plan: unknown }
    await expect(handlers.stop!.run({ planId: "plan-stop" }, call(planned))).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } })
    expect(events).toEqual([])
  })

  it("declares only the changed event, and bus only on sources that have a changed emitter", () => {
    expect(Object.keys(manifest.events)).toEqual(["changed"])
    for (const source of manifest.sources) {
      if (source.id === "databricks.queries" || source.id === "databricks.runs") expect(source.signals).toEqual(["bus"])
      else expect(source.signals).toBeUndefined()
    }
  })
})
