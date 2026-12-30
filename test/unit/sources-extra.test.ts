/**
 * Source classification, workspace links, scope filters, probe scopes and snapshot bounds over local synthetic data.
 */
import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"
import { acceptAnswer } from "@we-the-rebel-alliance/plugin-contract/read"
import { manifestHash } from "@we-the-rebel-alliance/plugin-contract/manifest"
import { manifest, version } from "../../src/manifest.js"
import { loadOptions } from "../../src/options.js"
import { createStatusHandler } from "../../src/handlers/status.js"
import { eventsList } from "../../src/handlers/sources/index.js"
import probe from "../../src/handlers/sources/probe.js"
import { savedRead, savedList } from "../../src/handlers/sources/saved.js"
import { memoryRecords, useRecords } from "../../src/handlers/sources/records.js"
import { Inputs } from "../../src/handlers/schemas.js"
import type { Deps } from "../../src/handlers/deps.js"
import type { HistoryQuery, RunInfo, Warehouse } from "../../src/ports.js"
import { DatabricksError } from "../../src/domain/errors.js"
import { requestedScopes } from "../../src/auth/scopes.js"

const HOST = "https://dbc-1.cloud.databricks.com"
const NOW = Date.UTC(2026, 11, 22, 12, 0, 0)
const END = NOW - 60 * 60_000

const warehouse: Warehouse = { id: "wh-small", name: "small", state: "RUNNING", warehouseType: "PRO", serverless: true, clusterSize: "Small", autoStopMins: 5, minNumClusters: 1, maxNumClusters: 1 }

const query = (id: string, warehouseId = "wh-small"): HistoryQuery => ({
  queryId: id,
  status: "FINISHED",
  statementType: "SELECT",
  warehouseId,
  userId: 42,
  userName: "ana@example.com",
  queryStartTimeMs: END - 1000,
  queryEndTimeMs: END,
  isFinal: true,
  rowsProduced: 1,
})

const run = (id: number, jobId = 7): RunInfo => ({
  runId: id,
  jobId,
  runName: "nightly",
  state: { lifeCycleState: "TERMINATED", resultState: "SUCCESS" },
  startTime: END - 1000,
  endTime: END,
  creatorUserName: "ana@example.com",
})

function deps(options: {
  readonly host?: string
  readonly history?: readonly HistoryQuery[]
  readonly runs?: readonly RunInfo[]
  readonly token?: Deps["auth"]["token"]
  readonly queryRows?: unknown[][]
  readonly totalRows?: number
  readonly columns?: { readonly name: string; readonly typeName: string; readonly typeText: string; readonly position: number }[]
  readonly warehouseState?: Warehouse["state"]
  readonly queryText?: string
  readonly calls?: { history?: unknown[]; listRuns?: unknown[] }
} = {}): Deps {
  const host = options.host ?? HOST
  const history = options.history ?? [query("q-small", "wh-small"), query("q-other", "wh-other")]
  const runs = options.runs ?? [run(101, 7), run(102, 9), run(103, 9)]
  const calls = options.calls ?? {}
  const base = {
    options: loadOptions({ accounts: { work: { maxSavedReadsPerDay: 10, maxRunSize: "Small" } } }),
    access: "all",
    auth: {
      account: () => ({ alias: "work", mode: "pat", host, cloud: host.includes("databricks") ? "aws" : "custom", features: [], enforcement: "identity" }),
      accounts: () => [],
      token: options.token ?? (async () => ({ accessToken: "example", expiresAt: Number.MAX_SAFE_INTEGER, scopes: ["sql", "unity-catalog", "openid"], host })),
    },
    databricks: {
      me: async () => ({ id: "42", userName: "ana@example.com", displayName: "Ana" }),
      history: async (_account: string, filter: { startMs?: number; endMs?: number; warehouseIds?: readonly string[] }) => {
        if (calls.history === undefined) calls.history = []
        calls.history.push(filter)
        const rows = history.filter((item) => item.queryStartTimeMs >= (filter.startMs ?? 0) && item.queryStartTimeMs <= (filter.endMs ?? Number.MAX_SAFE_INTEGER) && (filter.warehouseIds === undefined || filter.warehouseIds.includes(item.warehouseId ?? "")))
        return { items: [...rows] }
      },
      listRuns: async (_account: string, filter: { jobId?: number; startTimeFrom?: number; startTimeTo?: number }) => {
        if (calls.listRuns === undefined) calls.listRuns = []
        calls.listRuns.push(filter)
        return { items: runs.filter((item) => item.startTime >= (filter.startTimeFrom ?? 0) && item.startTime <= (filter.startTimeTo ?? Number.MAX_SAFE_INTEGER) && (filter.jobId === undefined || item.jobId === filter.jobId)) }
      },
      getRun: async (_account: string, id: number) => runs.find((item) => item.runId === id)!,
      getQuery: async () => ({ id: "q1", name: "Orders", warehouseId: "wh-small", queryText: options.queryText ?? "SELECT 1" }),
      getWarehouse: async () => ({ ...warehouse, state: options.warehouseState ?? warehouse.state }),
      submit: async () => ({
        statementId: "stmt-saved",
        state: "SUCCEEDED" as const,
        manifest: {
          columns: options.columns ?? [{ name: "count", typeName: "BIGINT", typeText: "bigint", position: 0 }],
          ...(options.totalRows === undefined ? {} : { totalRowCount: options.totalRows }),
        },
        rows: options.queryRows ?? [["42"]],
      }),
      getChunk: async () => ({ chunkIndex: 1 }),
      listQueries: async () => ({ items: [{ id: "q1", name: "Orders", warehouseId: "wh-small", queryText: "SELECT 1" }] }),
    },
    reads: {
      prepare: async (request: { sql: string; warehouse?: string }) => ({
        sent: request.sql,
        warehouseId: request.warehouse ?? "wh-small",
        catalog: "main",
        schema: "default",
        warehouse,
        tables: ["main.default.orders"],
        enforcement: "identity" as const,
        warnings: [],
      }),
    },
    ledger: {
      totals: async () => ({ startsToday: 0, dbuHoursToday: 0, startsSession: 0, dbuHoursSession: 0, estimate: true }),
      charge: async () => ({ recorded: true, totals: { startsToday: 0, dbuHoursToday: 0, startsSession: 0, dbuHoursSession: 0, estimate: true } }),
      reserveSavedRead: async () => ({ allowed: true, count: 1, limit: 10, utcDay: "2026-12-22" }),
      starts: async () => [],
    },
    clock: { now: () => NOW, uuid: () => "fake-uuid" },
  }
  useRecords(base, memoryRecords([{ account: "work", host, record: { userId: "42", userName: "ana@example.com", at: NOW } }]))
  return base as unknown as Deps
}

const call = (account = "work") => ({ sessionID: "s", agent: "a", messageID: "m", id: "c", signal: new AbortController().signal, account })

describe("source declarations and links", () => {
  it("classifies every source explicitly, keeps every source personal and invents no identity service", () => {
    expect(manifest.sources.map((source) => [source.id, source.category, source.private])).toEqual([
      ["databricks.queries", "code", true],
      ["databricks.runs", "work", true],
      ["databricks.saved", "work", true],
      ["databricks.warehouses", "work", true],
      ["databricks.jobs", "work", true],
      ["databricks.catalogs", "work", true],
    ])
    for (const source of manifest.sources) {
      expect(source.identityService).toBeUndefined()
      expect(source.operations.length).toBeGreaterThan(0)
      expect(source.cost).toBeDefined()
      expect(source.maxBytes).toBeLessThanOrEqual(1_048_576)
      for (const operation of source.operations) expect(manifest.methods[source.method].operations).toContain(operation)
    }
    const saved = manifest.sources.find((source) => source.id === "databricks.saved")
    expect(saved?.params).toBeUndefined()
    expect(saved?.signals).toBeUndefined()
    expect(saved?.cost).toEqual({ class: "metered" })
    expect(saved?.dailyLimit).toEqual({ required: true, unit: "read", fields: ["maxSavedReadsPerDay", "maxRunSize"] })
    expect(saved?.operations).toEqual(expect.arrayContaining(["unity-catalog.tables.get", "unity-catalog.functions.get"]))
    expect(manifest.methods.saved_read.operations).toEqual(expect.arrayContaining(["unity-catalog.tables.get", "unity-catalog.functions.get"]))
  })

  it("emits query and run events under their specific kinds with the identifiers their actions need", async () => {
    const queries = (await eventsList({ source: "queries", account: "work" }, call(), deps())) as {
      events: { kind: string; external_id: string; ids?: Record<string, string | number> }[]
    }
    const queryEvents = queries.events.filter((event) => event.external_id.endsWith("q-small"))
    expect(queryEvents).toHaveLength(1)
    expect(queryEvents[0]).toMatchObject({
      kind: "x-databricks/query",
      ids: { queryId: "q-small", statementId: "q-small", warehouseId: "wh-small" },
    })
    const runs = (await eventsList({ source: "runs", account: "work" }, call(), deps())) as {
      events: { kind: string; external_id: string; ids?: Record<string, string | number> }[]
    }
    const runEvents = runs.events.filter((event) => event.external_id.endsWith("101"))
    expect(runEvents).toHaveLength(1)
    expect(runEvents[0]).toMatchObject({ kind: "x-databricks/run", ids: { runId: 101, jobId: 7 } })

    const action = (id: string) => manifest.actions.find((entry) => entry.id === id)
    expect(action("databricks.cancel")?.appliesTo?.events).toEqual([
      { kind: "x-databricks/query", input: { statementId: "ids.statementId" } },
      { kind: "x-databricks/run", input: { runId: "ids.runId" } },
    ])
    for (const id of ["databricks.stop", "databricks.start"]) {
      expect(action(id)?.appliesTo?.events).toEqual([{ kind: "x-databricks/query", input: { warehouse: "ids.warehouseId" } }])
    }
    for (const entry of manifest.actions) {
      for (const binding of entry.appliesTo?.events ?? []) {
        for (const kind of typeof binding.kind === "string" ? [binding.kind] : binding.kind ?? []) expect(kind).not.toBe("event")
      }
    }
  })

  it("links query and run events to the workspace and leaves a custom host unlinked", async () => {
    const queries = (await eventsList({ source: "queries", account: "work" }, call(), deps())) as { events: { external_id: string; url: string | null }[] }
    expect(queries.events.find((event) => event.external_id.endsWith("q-small"))?.url).toBe(`${HOST}/sql/history/q-small`)
    const runs = (await eventsList({ source: "runs", account: "work" }, call(), deps())) as { events: { external_id: string; url: string | null }[] }
    expect(runs.events.find((event) => event.external_id.endsWith("101"))?.url).toBe(`${HOST}/jobs/7/runs/101`)
    const custom = (await eventsList({ source: "queries", account: "work" }, call(), deps({ host: "https://workspace.example.internal" }))) as {
      events: { url: string | null }[]
    }
    expect(custom.events.every((event) => event.url === null)).toBe(true)
  })
})

describe("scope filters and probe scopes", () => {
  it("filters a queries page to the confirmed warehouses and a runs page to the confirmed jobs", async () => {
    const historyCalls: unknown[] = []
    const queryPage = (await eventsList({ source: "queries", account: "work", scope: { warehouses: ["wh-small"] } }, call(), deps({ calls: { history: historyCalls } }))) as {
      events: { external_id: string }[]
      scope: Record<string, string[]>
    }
    expect(queryPage.events.map((event) => event.external_id)).toEqual([`dbc-1.cloud.databricks.com:q-small`])
    expect(queryPage.scope).toEqual({ warehouses: ["wh-small"] })
    expect(historyCalls).toContainEqual(expect.objectContaining({ warehouseIds: ["wh-small"] }))

    const runCalls: unknown[] = []
    const runPage = (await eventsList({ source: "runs", account: "work", scope: { jobs: ["7"] } }, call(), deps({ calls: { listRuns: runCalls } }))) as {
      events: { external_id: string }[]
      scope: Record<string, string[]>
    }
    expect(runPage.events.map((event) => event.external_id)).toEqual([`dbc-1.cloud.databricks.com:101`])
    expect(runCalls).toContainEqual(expect.objectContaining({ jobId: 7 }))
  })

  it("answers the granted scopes from the sign-in, distinct from the scopes requested", async () => {
    const answer = (await probe({ account: "work", source: "queries" }, call(), deps())) as { scopes: string[]; owner: { id: string } }
    expect(answer.scopes).toEqual(["sql", "unity-catalog", "openid"])
    expect(requestedScopes(["jobs", "workspace", "files"], "fine")).toEqual(expect.arrayContaining(["jobs", "workspace", "files", "offline_access"]))
    expect(answer.scopes).not.toContain("jobs")
  })

  it("returns the same signed-in owner across status, probe and events_list for every source", async () => {
    const identities = [
      { id: "42", userName: "ana@example.com", displayName: "Ana", expectedId: "mailto:ana@example.com", expectedLabel: "Ana" },
      {
        id: "99",
        userName: "7f3e2a10-5c4b-4d8e-9a1f-2b6c8d0e4f12",
        displayName: "Refresh SP",
        expectedId: "databricks:7f3e2a10-5c4b-4d8e-9a1f-2b6c8d0e4f12",
        expectedLabel: "Refresh SP",
      },
    ] as const
    for (const identity of identities) {
      const d = deps()
      ;(d.databricks as unknown as { me: () => Promise<{ id: string; userName: string; displayName: string }> }).me = async () => ({
        id: identity.id,
        userName: identity.userName,
        displayName: identity.displayName,
      })
      useRecords(d, memoryRecords([]))

      const statusHandler = createStatusHandler({
        manifest,
        version,
        hostVersion: "2.6.7",
        deps: d,
        accountProblems: [],
        accountEvents: { record: () => {} },
      })
      const status = (await statusHandler.run({}, {
        ...call(),
        progress: async () => {},
        bus: {},
        access: { rules: [] },
        unguardedAgents: async () => ({ ok: true, agents: [] }),
        door: "rpc",
      } as never)) as { accounts: { alias: string; owner?: { id: string; label: string } }[] }
      const expected = { id: identity.expectedId, label: identity.expectedLabel }
      expect(status.accounts[0]?.owner).toEqual(expected)

      for (const source of ["queries", "databricks.queries"] as const) {
        const probed = (await probe({ account: "work", source }, call(), d)) as { source: string; owner: { id: string; label: string } }
        const page = (await eventsList({ source: "queries", account: "work" }, call(), d)) as { owner: { id: string; label: string } }
        expect(probed.source).toBe("queries")
        expect(probed.owner).toEqual(expected)
        expect(page.owner).toEqual(expected)
      }
      for (const source of ["runs", "databricks.runs"] as const) {
        const probed = (await probe({ account: "work", source }, call(), d)) as { source: string; owner: { id: string; label: string } }
        const page = (await eventsList({ source: "runs", account: "work" }, call(), d)) as { owner: { id: string; label: string } }
        expect(probed.source).toBe("runs")
        expect(probed.owner).toEqual(expected)
        expect(page.owner).toEqual(expected)
      }
      const savedProbed = (await probe({ account: "work", source: "databricks.saved" }, call(), d)) as { source: string; owner: { id: string; label: string } }
      expect(savedProbed.source).toBe("saved")
      expect(savedProbed.owner).toEqual(expected)
    }
  })

  it("rejects a runs cursor after an alias switches workspace host or signed-in owner", async () => {
    const makeRunsDeps = (host: string, userId: string, userName: string): Deps => {
      const d = deps({ host })
      ;(d.databricks as unknown as { me: () => Promise<{ id: string; userName: string; displayName: string }> }).me = async () => ({
        id: userId,
        userName,
        displayName: "User",
      })
      useRecords(d, memoryRecords([{ account: "work", host, record: { userId, userName, displayName: "User", at: NOW } }]))
      return d
    }
    const page1 = (await eventsList({ source: "runs", account: "work" }, call(), makeRunsDeps(HOST, "42", "ana@example.com"))) as { cursor: string }
    await expect(eventsList({ source: "runs", account: "work", cursor: page1.cursor }, call(), makeRunsDeps("https://dbc-2.cloud.databricks.com", "42", "ana@example.com"))).rejects.toMatchObject({ code: "CURSOR_INVALID" })
    await expect(eventsList({ source: "runs", account: "work", cursor: page1.cursor }, call(), makeRunsDeps(HOST, "99", "ana@example.com"))).rejects.toMatchObject({ code: "CURSOR_INVALID" })
    await expect(eventsList({ source: "runs", account: "work", cursor: page1.cursor }, call(), makeRunsDeps(HOST, "42", "bob@example.com"))).rejects.toMatchObject({ code: "CURSOR_INVALID" })
  })

  it("advances past a moving retention edge after reporting an expired gap for queries and runs", async () => {
    const day = 24 * 60 * 60_000
    for (const source of ["queries", "runs"] as const) {
      for (const advanceMs of [5, 90_000]) {
        let clockNow = NOW
        const calls: { history: unknown[]; listRuns: unknown[] } = { history: [], listRuns: [] }
        const d = deps({ calls })
        d.clock.now = () => clockNow
        const since = new Date(NOW - 90 * day).toISOString()

        const page1 = (await eventsList({ source, account: "work", since }, call(), d)) as {
          events: unknown[]
          cursor: string
          more: boolean
          gap?: { reason: string; since: string }
        }
        expect(page1.events).toEqual([])
        expect(page1.more).toBe(true)
        expect(page1.gap).toEqual({ reason: "expired", since })
        expect(source === "queries" ? calls.history.length : calls.listRuns.length).toBe(0)

        clockNow += advanceMs
        const page2 = (await eventsList({ source, account: "work", cursor: page1.cursor }, call(), d)) as {
          events: { external_id: string }[]
          cursor: string
          more: boolean
          gap?: { reason: string; since: string }
        }
        expect(source === "queries" ? calls.history.length : calls.listRuns.length).toBeGreaterThan(0)
        expect(page2.events.length).toBeGreaterThan(0)
        expect(page2.gap).toBeUndefined()
        expect(page2.more).toBe(false)
      }
    }
  })

  it("reports one expired gap and recovers when a multi-page backfill sleeps past retention", async () => {
    const day = 24 * 60 * 60_000
    for (const [source, sleepDays] of [["queries", 45], ["runs", 75]] as const) {
      let clockNow = NOW
      const calls: { history: unknown[]; listRuns: unknown[] } = { history: [], listRuns: [] }
      const d = deps({
        calls,
        history: [query("q-old-1", "wh-small"), query("q-old-2", "wh-small")],
        runs: [run(201, 7), run(202, 7)],
      })
      d.clock.now = () => clockNow

      const page1 = (await eventsList({ source, account: "work", limit: 1 }, call(), d)) as {
        events: unknown[]
        cursor: string
        more: boolean
        gap?: { reason: string; since: string }
      }
      expect(page1.events).toHaveLength(1)
      expect(page1.more).toBe(true)
      expect(page1.gap).toBeUndefined()

      clockNow += sleepDays * day
      const callsBeforePage2 = source === "queries" ? calls.history.length : calls.listRuns.length
      const page2 = (await eventsList({ source, account: "work", cursor: page1.cursor }, call(), d)) as {
        events: unknown[]
        cursor: string
        more: boolean
        gap?: { reason: string; since: string }
      }
      expect(page2.events).toEqual([])
      expect(page2.more).toBe(true)
      expect(page2.gap).toEqual({ reason: "expired", since: new Date(END).toISOString() })
      expect(source === "queries" ? calls.history.length : calls.listRuns.length).toBe(callsBeforePage2)

      clockNow += 5
      const page3 = (await eventsList({ source, account: "work", cursor: page2.cursor }, call(), d)) as {
        events: unknown[]
        cursor: string
        more: boolean
        gap?: { reason: string; since: string }
      }
      expect(source === "queries" ? calls.history.length : calls.listRuns.length).toBeGreaterThan(callsBeforePage2)
      expect(page3.gap).toBeUndefined()
      expect(page3.more).toBe(false)
    }
  })

  it("surfaces a revoked account credential as NEEDS_SIGN_IN", async () => {
    const d = deps()
    ;(d.databricks as unknown as { history: () => Promise<never> }).history = async () => {
      throw new DatabricksError("AUTH_REQUIRED", "The sign-in was revoked.")
    }
    const error = (await eventsList({ source: "queries", account: "work" }, call(), d).catch((caught: unknown) => caught)) as { code: string; message: string }
    expect(error.code).toBe("NEEDS_SIGN_IN")
    expect(error.message).toContain("Next step: ")
  })

  it("refuses invalid or non-safe-integer userId values before calling Query History", async () => {
    for (const badUserId of ["", "   ", "abc", "42abc", "-42", "42.5", "0", "1e5", "0x2a", "NaN", "9007199254740992", "9007199254740993", "12345678901234567890"]) {
      const historyCalls: unknown[] = []
      const d = deps({ calls: { history: historyCalls } })
      useRecords(d, memoryRecords([{ account: "work", host: HOST, record: { userId: badUserId, userName: "ana@example.com", at: NOW } }]))
      const error = (await eventsList({ source: "queries", account: "work" }, call(), d).catch((caught: unknown) => caught)) as { code: string; message: string }
      expect(error.code, JSON.stringify(badUserId)).toBe("UNAVAILABLE")
      expect(historyCalls, JSON.stringify(badUserId)).toHaveLength(0)
    }

    const validCalls: unknown[] = []
    const d = deps({ calls: { history: validCalls } })
    useRecords(d, memoryRecords([{ account: "work", host: HOST, record: { userId: String(Number.MAX_SAFE_INTEGER), userName: "ana@example.com", at: NOW } }]))
    await eventsList({ source: "queries", account: "work" }, call(), d)
    expect(validCalls).toContainEqual(expect.objectContaining({ userIds: [Number.MAX_SAFE_INTEGER] }))
  })

  it("shares the page cap round-robin across scoped jobs so a noisy first job cannot starve later jobs", async () => {
    const jobCalls: (number | undefined)[] = []
    const d = deps()
    const since = new Date(NOW - 2 * 60 * 60_000).toISOString()
    ;(d.databricks as unknown as {
      listRuns: (_account: string, filter: { jobId?: number; startTimeFrom?: number; startTimeTo?: number; pageToken?: string }) => Promise<{ items: RunInfo[]; nextPageToken?: string }>
    }).listRuns = async (_account, filter) => {
      if ((filter.startTimeTo ?? 0) < NOW - 2 * 60 * 60_000) return { items: [] }
      jobCalls.push(filter.jobId)
      const page = filter.pageToken === undefined ? 1 : Number(filter.pageToken)
      if (filter.jobId === 1) {
        return {
          items: [{ ...run(1000 + page, 1), startTime: END - page, endTime: END }],
          ...(page < 45 ? { nextPageToken: String(page + 1) } : {}),
        }
      }
      if (filter.jobId === 2) {
        return {
          items: [{ ...run(2000 + page, 2), startTime: END - page, endTime: END }],
          ...(page < 2 ? { nextPageToken: String(page + 1) } : {}),
        }
      }
      return { items: [] }
    }
    const page = (await eventsList({ source: "runs", account: "work", since, scope: { jobs: ["1", "2"] } }, call(), d)) as {
      more: boolean
    }
    expect(page.more).toBe(true)
    expect(jobCalls.slice(0, 4)).toEqual([1, 2, 1, 2])
    expect(jobCalls.filter((id) => id === 2).length).toBeGreaterThanOrEqual(2)
  })
})

describe("snapshot bounds and the saved query binding", () => {
  const sha = createHash("sha256").update("SELECT 1").digest("hex")

  it("runs a saved read on stock OpenCode and still refuses a stopped warehouse, too many columns and too many rows", async () => {
    let providerCalls = 0
    for (const options of [
      { warehouseState: "STOPPED" as const },
      { totalRows: 101 },
      { columns: Array.from({ length: 9 }, (_, index) => ({ name: `c${index}`, typeName: "STRING", typeText: "string", position: index })) },
    ]) {
      const d = deps(options)
      const db = d.databricks as unknown as Record<string, unknown>
      db.getQuery = async () => { providerCalls += 1; return { id: "q1", name: "Orders", warehouseId: "wh-small", queryText: "SELECT 1" } }
      db.getWarehouse = async () => { providerCalls += 1; return { ...warehouse, state: options.warehouseState ?? warehouse.state } }
      db.submit = async () => { providerCalls += 1; return { statementId: "stmt", state: "SUCCEEDED", manifest: { columns: options.columns ?? [{ name: "count", typeName: "BIGINT", typeText: "bigint", position: 0 }], ...(options.totalRows === undefined ? {} : { totalRowCount: options.totalRows }) }, rows: [["1"]] } }
      const error = (await savedRead(d, { account: "work", scope: { queries: [`q1#${sha}`] } }, call()).catch((caught: unknown) => caught)) as { code: string }
      expect(error.code, JSON.stringify(options)).toBe(options.warehouseState === "STOPPED" ? "UNAVAILABLE" : "TOO_LARGE")
    }
    expect(providerCalls, "the paid saved reads ran through the provider").toBeGreaterThan(0)
  })

  it("binds exactly one id#sha256 in scope.queries, with no caller override or mutable SQL", async () => {
    for (const input of [
      { account: "work" },
      { account: "work", scope: {} },
      { account: "work", scope: { queries: ["q1"] } },
      { account: "work", scope: { queries: [`q1#${"0".repeat(64)}`, `q2#${sha}`] } },
      { account: "work", scope: { queries: [`q1#${sha}`], jobs: ["7"] } },
      { account: "work", scope: { queries: [`q1#zzzz`] } },
    ]) {
      const error = (await savedRead(deps(), input as never, call()).catch((caught: unknown) => caught)) as { code: string }
      expect(error.code, JSON.stringify(input)).toBe("INPUT_INVALID")
    }
    for (const input of [
      { account: "work", query: `q1#${sha}` },
      { account: "work", query: "q1", sha },
      { account: "work", sha },
    ]) {
      expect(Inputs.saved_read.safeParse(input).success, JSON.stringify(input)).toBe(false)
    }
    expect(Inputs.saved_read.safeParse({ account: "work", scope: { queries: [`q1#${sha}`] } }).success).toBe(true)
  })

  it("refuses a changed hash before submit and a truncated result without walking chunks", async () => {
    let providerCalls = 0
    const changed = deps()
    const changedDb = changed.databricks as unknown as Record<string, unknown>
    changedDb.getQuery = async () => { providerCalls += 1; return { id: "q1", name: "Other", warehouseId: "wh-small", queryText: "SELECT 2" } }
    const changedError = (await savedRead(changed, { account: "work", scope: { queries: [`q1#${sha}`] } }, call()).catch((caught: unknown) => caught)) as { code: string }
    expect(changedError.code).toBe("INPUT_INVALID")
    expect(providerCalls).toBe(1)

    const d = deps({ totalRows: 101 })
    const db = d.databricks as unknown as Record<string, unknown>
    db.getQuery = async () => { providerCalls += 1; return { id: "q1", name: "Orders", warehouseId: "wh-small", queryText: "SELECT 1" } }
    db.submit = async () => { providerCalls += 1; return { statementId: "stmt-truncated", state: "SUCCEEDED", manifest: { truncated: true }, rows: [["42"]] } }
    db.getChunk = async () => { providerCalls += 1; return { chunkIndex: 1, rows: [["2"]] } }
    const error = (await savedRead(d, { account: "work", scope: { queries: [`q1#${sha}`] } }, call()).catch((caught: unknown) => caught)) as { code: string }
    expect(error.code).toBe("TOO_LARGE")
    expect(providerCalls).toBeGreaterThan(1)
  })

  it("calls the read path and submits the hashed saved query on stock OpenCode, omitting unverified cost", async () => {
    let prepared = 0
    let submitted = 0
    const d = deps()
    ;(d.reads as unknown as { prepare: (request: { sql: string }) => Promise<unknown> }).prepare = async (request) => {
      prepared += 1
      return { sent: request.sql, warehouseId: "wh-small", catalog: "main", schema: "default", warehouse, tables: [], enforcement: "identity", warnings: [] }
    }
    ;(d.databricks as unknown as { submit: () => Promise<unknown> }).submit = async () => {
      submitted += 1
      return { statementId: "stmt-saved", state: "SUCCEEDED", manifest: { columns: [], totalRowCount: 0 }, rows: [] }
    }
    const answer = (await savedRead(d, { account: "work", scope: { queries: [`q1#${sha}`] } }, call())) as { trust: string; cost?: unknown; data: unknown }
    expect(answer.trust).toBe("untrusted")
    expect(answer.cost).toBeUndefined()
    expect(prepared).toBe(1)
    expect(submitted).toBe(1)
  })

  it("records measured DBU and USD usage in the snapshot cost fixture without inventing a zero price", () => {
    const source = manifest.sources.find((item) => item.id === "databricks.saved")
    expect(source?.cost).toEqual({ class: "metered" })
    const answer = {
      data: { columns: [{ key: "count", label: "count" }], rows: [{ count: 42 }] },
      asOf: "2026-11-20T09:00:00.000Z",
      cost: { units: [{ per: "dbu", count: 1 }], usd_micros: 1_250_000 },
      trust: "untrusted" as const,
    }
    const accepted = acceptAnswer(source!, "work", answer)
    expect(accepted.ok, accepted.ok ? "" : JSON.stringify(accepted.failure)).toBe(true)
  })

  it("lists saved queries as id#sha256 bindings", async () => {
    const options = (await savedList(deps(), { account: "work" }, call())) as { options: { id: string; label: string }[] }
    expect(options.options).toEqual([{ id: `q1#${createHash("sha256").update("SELECT 1").digest("hex")}`, label: "Orders" }])
  })

  it("refuses feed-only inputs on the snapshot and keeps its source declaration explicit", () => {
    expect(Inputs.saved_read.safeParse({ account: "work" }).success).toBe(true)
    for (const extra of [{ cursor: "x" }, { since: "2026-01-01" }, { limit: 10 }, { thumbnails: true }]) {
      expect(Inputs.saved_read.safeParse({ account: "work", ...extra }).success).toBe(false)
    }
    const source = manifest.sources.find((item) => item.id === "databricks.saved")
    expect(source).toMatchObject({
      id: "databricks.saved",
      kind: "snapshot",
      private: true,
      cost: { class: "metered" },
      dailyLimit: { required: true, unit: "read", fields: ["maxSavedReadsPerDay", "maxRunSize"] },
    })
    expect(source?.cost).not.toHaveProperty("units")
    expect(manifestHash(manifest)).toMatch(/^sha256:[0-9a-f]{64}$/u)
  })
})
