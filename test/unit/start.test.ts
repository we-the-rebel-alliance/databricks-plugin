import { describe, expect, it } from "vitest"
import { planStart } from "../../src/handlers/changes/control-plans.js"
import start from "../../src/handlers/start.js"
import type { Deps } from "../../src/handlers/deps.js"
import type { Warehouse } from "../../src/ports.js"

const warehouse: Warehouse = { id: "wh-small", name: "small", state: "STOPPED", warehouseType: "PRO", serverless: true, clusterSize: "Small", autoStopMins: 5, minNumClusters: 1, maxNumClusters: 4 }
const running: Warehouse = { ...warehouse, state: "RUNNING", numClusters: 1 }

function deps(target: Warehouse = warehouse): { deps: Deps; counts: { started: number; reads: number } } {
  const counts = { started: 0, reads: 0 }
  let current = target
  const base = {
    options: { accounts: {}, maxStartSize: "Small", maxStartAutoStopMinutes: 15, wait: 1, usdPerDbu: { serverless: 0.7, pro: 0.55, classic: 0.22 } },
    access: "all",
    auth: {
      account: () => ({ alias: "work", mode: "pat", host: "https://example.cloud.databricks.com", cloud: "aws", features: [], enforcement: "identity" }),
      accounts: () => [],
      token: async () => ({ accessToken: "x", expiresAt: 0, scopes: [], host: "https://example.cloud.databricks.com" }),
    },
    databricks: {
      getWarehouse: async () => {
        counts.reads += 1
        return current
      },
      startWarehouse: async () => {
        counts.started += 1
        current = { ...current, state: "RUNNING" }
      },
    },
    reads: { prepare: async () => { throw new Error("not used") } },
    ledger: {
      totals: async () => ({ startsToday: 0, dbuHoursToday: 0, startsSession: 0, dbuHoursSession: 0, estimate: true }),
      charge: async () => ({ recorded: true, totals: { startsToday: 1, dbuHoursToday: 0, startsSession: 1, dbuHoursSession: 0, estimate: true } }),
      starts: async () => [],
    },
    clock: { now: () => 0, uuid: () => "id" },
  }
  return { deps: base as unknown as Deps, counts }
}

const call = { sessionID: "s", agent: "a", messageID: "m", id: "c", signal: new AbortController().signal, account: "work" }

describe("databricks.start", () => {
  it("previews the bounded start cost without starting, then starts and charges the ledger on commit", async () => {
    const { deps: d, counts } = deps()
    const planned = (await planStart({ account: "work", warehouse: "wh-small" }, call, d)) as {
      method: string
      output: { state: string; kind: string; cost: {
        leastUsdMicros?: number
        boundUsdMicros: number | null
        guaranteedUpperBoundUsdMicros: null
        boundGuaranteed: boolean
        requiredHostCeilingUsdMicros: number | null
        units: { leastDbuHours?: number; boundDbuHours?: number; minClusters?: number; maxClusters?: number }
        unknown: readonly string[]
        hostCeiling: { status: string }
      } }
      trust: string
      plan: { kind: string; payload: { warehouse: string } }
    }
    expect(planned.method).toBe("start")
    expect(planned.output).toMatchObject({ state: "planned", kind: "start" })
    expect(planned.trust).toBe("untrusted")
    expect(planned.plan.payload.warehouse).toBe("wh-small")
    expect(planned.output.cost).toMatchObject({
      leastUsdMicros: 700_000,
      boundUsdMicros: 2_800_000,
      guaranteedUpperBoundUsdMicros: null,
      boundGuaranteed: false,
      requiredHostCeilingUsdMicros: 2_800_000,
      units: { leastDbuHours: 1, boundDbuHours: 4, minClusters: 1, maxClusters: 4 },
      hostCeiling: { status: "missing" },
    })
    expect(planned.output.cost.unknown.some((line) => line.includes("inactivity"))).toBe(true)
    expect(counts.started, "a plan starts nothing").toBe(0)
    const answer = (await start({ planId: "plan-1" }, { ...call, plan: planned }, d)) as { state: string; status: string; trust: string }
    expect(answer).toMatchObject({ state: "ok", status: "RUNNING", trust: "untrusted" })
    expect(counts.started).toBe(1)
  })

  it("treats autoStopMins 0 as unbounded and never previews a zero-dollar bound", async () => {
    const { deps: d, counts } = deps({ ...running, autoStopMins: 0 })
    const planned = (await planStart({ account: "work", warehouse: "wh-small", wait: 0 }, call, d)) as {
      output: {
        notes?: readonly string[]
        cost: {
          leastUsdMicros?: number
          estimateUsdMicros: number | null
          boundUsdMicros: number | null
          requiredHostCeilingUsdMicros: number | null
          unknown: readonly string[]
        }
      }
      plan: unknown
    }
    expect(planned.output.cost.leastUsdMicros).toBeUndefined()
    expect(planned.output.cost.estimateUsdMicros).toBeNull()
    expect(planned.output.cost.boundUsdMicros).toBeNull()
    expect(planned.output.cost.requiredHostCeilingUsdMicros).toBeNull()
    expect(planned.output.cost.unknown.some((line) => line.includes("auto-stop"))).toBe(true)
    expect(planned.output.notes?.some((line) => line.includes("no finite start cost bound"))).toBe(true)
    const answer = (await start({ planId: "plan-zero-autostop" }, { ...call, plan: planned }, d)) as { state: string; status: string }
    expect(answer).toMatchObject({ state: "ok", status: "RUNNING" })
    expect(counts.started).toBe(0)
  })

  it("allows a start plan on an already running warehouse as a free no-op commit", async () => {
    const { deps: d, counts } = deps(running)
    const planned = await planStart({ account: "work", warehouse: "wh-small" }, call, d)
    const answer = (await start({ planId: "plan-running" }, { ...call, plan: planned }, d)) as { state: string; status?: string; trust?: string }
    expect(answer.state).toBe("ok")
    expect(answer.status).toBe("RUNNING")
    expect(answer.trust).toBe("untrusted")
    expect(counts.started).toBe(0)
  })

  it("refuses a start the policy forbids at the plan, before anything is committed", async () => {
    const { deps: d } = deps({ ...warehouse, clusterSize: "4X-Large" })
    const error = (await planStart({ account: "work", warehouse: "wh-small" }, call, d).catch((caught: unknown) => caught)) as { code: string }
    expect(error.code).toBe("START_REFUSED")
  })

  it("answers nothing for a free start plan committed after the running warehouse was resized", async () => {
    const { deps: d } = deps(running)
    const planned = await planStart({ account: "work", warehouse: "wh-small" }, call, d)
    ;(d.databricks as unknown as { getWarehouse: () => Promise<Warehouse> }).getWarehouse = async () => ({ ...running, clusterSize: "Medium" })
    const error = (await start({ planId: "plan-1" }, { ...call, plan: planned }, d).catch((caught: unknown) => caught)) as { code: string }
    expect(error.code).toBe("PLAN_CHANGED")
  })
})
