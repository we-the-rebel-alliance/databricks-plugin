import { describe, expect, it } from "vitest"
import { planStart } from "../../src/handlers/changes/control-plans.js"
import start from "../../src/handlers/start.js"
import type { Deps } from "../../src/handlers/deps.js"
import type { Warehouse } from "../../src/ports.js"

const warehouse: Warehouse = { id: "wh-small", name: "small", state: "STOPPED", warehouseType: "PRO", serverless: true, clusterSize: "Small", autoStopMins: 5, minNumClusters: 1, maxNumClusters: 1 }

function deps(): Deps {
  let started = false
  return {
    options: { accounts: {}, maxStartSize: "Small", maxStartAutoStopMinutes: 15, wait: 1, usdPerDbu: { serverless: 0.7, pro: 0.55, classic: 0.22 } },
    access: "all",
    auth: {
      account: () => ({ alias: "work", mode: "pat", host: "https://example.cloud.databricks.com", cloud: "aws", features: [], enforcement: "identity" }),
      accounts: () => [],
      token: async () => ({ accessToken: "x", expiresAt: 0, scopes: [], host: "https://example.cloud.databricks.com" }),
    },
    databricks: {
      getWarehouse: async () => (started ? { ...warehouse, state: "RUNNING" } : warehouse),
      startWarehouse: async () => { started = true },
    },
    reads: { prepare: async () => { throw new Error("not used") } },
    ledger: {
      totals: async () => ({ startsToday: 0, dbuHoursToday: 0, startsSession: 0, dbuHoursSession: 0, estimate: true }),
      charge: async () => ({ recorded: true, totals: { startsToday: 1, dbuHoursToday: 0, startsSession: 1, dbuHoursSession: 0, estimate: true } }),
      starts: async () => [],
    },
    clock: { now: () => 0, uuid: () => "id" },
  } as unknown as Deps
}

const call = { sessionID: "s", agent: "a", messageID: "m", id: "c", signal: new AbortController().signal, account: "work" }

describe("databricks.start", () => {
  it("previews the start without starting it, then starts it on commit", async () => {
    const d = deps()
    const planned = (await planStart({ account: "work", warehouse: "wh-small" }, call, d)) as {
      method: string
      output: { state: string; kind: string }
      trust: string
      plan: { kind: string; payload: { warehouse: string } }
    }
    expect(planned.method).toBe("start")
    expect(planned.output).toMatchObject({ state: "planned", kind: "start" })
    expect(planned.trust).toBe("untrusted")
    expect(planned.plan.payload.warehouse).toBe("wh-small")

    const answer = (await start({ planId: "plan-1" }, { ...call, plan: planned }, d)) as { state: string; status?: string; trust?: string }
    expect(answer.state).toBe("ok")
    expect(answer.status).toBe("RUNNING")
    expect(answer.trust).toBe("untrusted")
  })

  it("refuses a start the policy forbids at the plan, before anything is committed", async () => {
    const d = deps()
    const forbidden = { ...warehouse, clusterSize: "4X-Large" }
    ;(d.databricks as unknown as { getWarehouse: () => Promise<Warehouse> }).getWarehouse = async () => forbidden
    const error = (await planStart({ account: "work", warehouse: "wh-small" }, call, d).catch((caught: unknown) => caught)) as { code: string }
    expect(error.code).toBe("START_REFUSED")
  })

  it("answers nothing for a start plan committed after the warehouse was resized", async () => {
    const d = deps()
    const planned = await planStart({ account: "work", warehouse: "wh-small" }, call, d)
    ;(d.databricks as unknown as { getWarehouse: () => Promise<Warehouse> }).getWarehouse = async () => ({ ...warehouse, clusterSize: "Medium" })
    const error = (await start({ planId: "plan-1" }, { ...call, plan: planned }, d).catch((caught: unknown) => caught)) as { code: string }
    expect(error.code).toBe("PLAN_CHANGED")
  })
})
