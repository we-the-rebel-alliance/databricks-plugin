/**
 * The free table snapshot sources: `databricks.warehouses`, `databricks.jobs` and `databricks.catalogs`. Each reads an
 * existing free control-plane list, shapes a bounded `table` snapshot the contract's reader accepts and never sends a
 * statement.
 */
import { describe, expect, it } from "vitest"
import { acceptAnswer } from "@we-the-rebel-alliance/plugin-contract/read"
import { catalogsSnapshot, jobsSnapshot, warehousesSnapshot } from "../../src/handlers/sources/index.js"
import probe from "../../src/handlers/sources/probe.js"
import { memoryRecords, useRecords } from "../../src/handlers/sources/records.js"
import { loadOptions } from "../../src/options.js"
import type { Deps } from "../../src/handlers/deps.js"
import type { JobInfo, RunInfo, Warehouse } from "../../src/ports.js"
import { manifest } from "../../src/manifest.js"

const HOST = "https://dbc-1.cloud.databricks.com"
const NOW = Date.UTC(2026, 11, 22, 12, 0, 0)
const call = { sessionID: "s", agent: "a", messageID: "m", id: "c", signal: new AbortController().signal, account: "work" }

const warehouse = (id: string): Warehouse => ({
  id,
  name: `warehouse-${id}`,
  state: "RUNNING",
  warehouseType: "PRO",
  serverless: true,
  clusterSize: "Small",
  autoStopMins: 5,
  minNumClusters: 1,
  maxNumClusters: 1,
})

function deps(over: {
  readonly warehouses?: readonly Warehouse[]
  readonly jobs?: readonly JobInfo[]
  readonly jobsToken?: string
  readonly runs?: readonly RunInfo[]
  readonly catalogs?: readonly { readonly name: string; readonly comment?: string; readonly owner?: string }[]
  readonly jobsNext?: string
  readonly catalogsNext?: string
  readonly features?: readonly ("jobs" | "workspace" | "files")[]
} = {}): Deps {
  const base = {
    options: loadOptions({ accounts: { work: {} } }),
    access: "all",
    auth: {
      account: () => ({ alias: "work", mode: "pat", host: HOST, cloud: "aws", features: over.features ?? ["jobs"], enforcement: "identity" }),
      accounts: () => [],
      token: async () => ({ accessToken: "example", expiresAt: Number.MAX_SAFE_INTEGER, scopes: ["sql", "unity-catalog", "jobs"], host: HOST }),
    },
    databricks: {
      me: async () => ({ id: "42", userName: "ana@example.com", displayName: "Ana" }),
      listWarehouses: async () => over.warehouses ?? [warehouse("wh-small")],
      listJobs: async () => ({ items: over.jobs ?? [{ jobId: 7, name: "nightly", creatorUserName: "Ana Silva", tasks: [] }], ...(over.jobsNext === undefined ? {} : { nextPageToken: over.jobsNext }) }),
      listRuns: async () => ({ items: over.runs ?? [{ runId: 101, jobId: 7, state: { lifeCycleState: "TERMINATED", resultState: "SUCCESS" }, startTime: NOW - 1000, endTime: NOW }] }),
      listCatalogs: async () => ({ items: over.catalogs ?? [{ name: "main", comment: "Main catalog", owner: "Ana Silva" }], ...(over.catalogsNext === undefined ? {} : { nextPageToken: over.catalogsNext }) }),
    },
    reads: {},
    ledger: {},
    clock: { now: () => NOW, uuid: () => "fake-uuid" },
  }
  useRecords(base, memoryRecords())
  return base as unknown as Deps
}

const sourceOf = (id: string) => manifest.sources.find((source) => source.id === id)!

describe("the free snapshot sources", () => {
  it("answers a bounded warehouses table with state, size and estimated hourly rate", async () => {
    const answer = await warehousesSnapshot(deps({ warehouses: Array.from({ length: 105 }, (_, index) => warehouse(`wh-${index}`)) }), { account: "work" }, call)
    expect(answer.trust).toBe("untrusted")
    expect(answer.asOf).toBe(new Date(NOW).toISOString())
    expect(answer.data.columns.map((column) => column.key)).toEqual(["id", "name", "state", "size", "type", "autoStopMinutes", "usdPerHour", "mayStart"])
    expect(answer.data.rows).toHaveLength(100)
    expect(answer.data.truncated).toBe(true)
    expect(answer.data.rows[0]).toMatchObject({ id: "wh-0", state: "RUNNING", size: "Small", type: "serverless", mayStart: true })
    expect(acceptAnswer(sourceOf("databricks.warehouses"), "work", answer).ok).toBe(true)
  })

  it("answers a jobs table with the latest visible run state and reports provider truncation", async () => {
    const answer = await jobsSnapshot(
      deps({
        jobs: [
          { jobId: 7, name: "nightly", creatorUserName: "Ana Silva", tasks: [] },
          { jobId: 9, name: "hourly", tasks: [] },
        ],
        runs: [
          { runId: 101, jobId: 7, state: { lifeCycleState: "TERMINATED", resultState: "SUCCESS" }, startTime: NOW - 1000 },
          { runId: 102, jobId: 7, state: { lifeCycleState: "TERMINATED", resultState: "FAILED" }, startTime: NOW - 2000 },
        ],
        jobsNext: "next-page",
      }),
      { account: "work" },
      call,
    )
    expect(answer.data.columns.map((column) => column.key)).toEqual(["id", "name", "creator", "lastRunState"])
    expect(answer.data.rows).toEqual([
      { id: 7, name: "nightly", creator: "Ana Silva", lastRunState: "SUCCESS" },
      { id: 9, name: "hourly", creator: null, lastRunState: null },
    ])
    expect(answer.data.truncated).toBe(true)
    expect(acceptAnswer(sourceOf("databricks.jobs"), "work", answer).ok).toBe(true)
  })

  it("refuses the jobs snapshot cleanly when the jobs feature is not enabled", async () => {
    const error = (await jobsSnapshot(deps({ features: [] }), { account: "work" }, call).catch((caught: unknown) => caught)) as { code: string; message: string }
    expect(error.code).toBe("SCOPE_MISSING")
    expect(error.message).toContain("jobs")
  })

  it("answers a catalogs table and reports provider truncation", async () => {
    const long = "x".repeat(300)
    const answer = await catalogsSnapshot(deps({ catalogs: [{ name: "main", comment: long, owner: "Ana Silva" }], catalogsNext: "more" }), { account: "work" }, call)
    expect(answer.data.columns.map((column) => column.key)).toEqual(["name", "comment", "owner"])
    expect(answer.data.rows[0]).toMatchObject({ name: "main", owner: "Ana Silva" })
    expect(String(answer.data.rows[0]?.comment)).toHaveLength(200)
    expect(answer.data.truncated).toBe(true)
    expect(acceptAnswer(sourceOf("databricks.catalogs"), "work", answer).ok).toBe(true)
  })

  it("probes each new source with its own declared source name", async () => {
    for (const [source, name] of [
      ["databricks.warehouses", "warehouses"],
      ["databricks.jobs", "jobs"],
      ["databricks.catalogs", "catalogs"],
    ] as const) {
      expect(sourceOf(source).kind).toBe("snapshot")
      expect(sourceOf(source).output).toBe("table")
      expect(sourceOf(source).cost).toEqual({ class: "free" })
      expect((sourceOf(source).input as { source?: string }).source).toBe(name)
      const answer = (await probe({ account: "work", source: name }, call, deps())) as { source: string; trust: string }
      expect(answer).toMatchObject({ source: name, trust: "untrusted" })
    }
  })
})
