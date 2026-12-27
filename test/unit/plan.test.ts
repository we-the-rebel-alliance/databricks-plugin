import { describe, expect, it } from "vitest"
import { DatabricksError } from "../../src/domain/errors.js"
import { loadOptions } from "../../src/options.js"
import { planWrite } from "../../src/handlers/changes/plan.js"
import { commitTool } from "../../src/handlers/changes/commit.js"
import type { Deps } from "../../src/handlers/deps.js"
import type { Warehouse } from "../../src/ports.js"

const warehouse: Warehouse = { id: "wh-small", name: "small", state: "RUNNING", warehouseType: "PRO", serverless: true, clusterSize: "Small", autoStopMins: 5, minNumClusters: 1, maxNumClusters: 1 }

function deps(): Deps {
  let submitted: { statement: string; queryTags: Record<string, string> } | undefined
  const base = {
    options: loadOptions({}),
    access: "all",
    auth: {
      account: () => ({ alias: "work", mode: "pat", host: "https://example.cloud.databricks.com", cloud: "aws", features: [], enforcement: "identity" }),
      accounts: () => [],
      token: async () => ({ accessToken: "x", expiresAt: 0, scopes: [], host: "https://example.cloud.databricks.com" }),
    },
    databricks: {
      getWarehouse: async () => warehouse,
      getTable: async () => {
        throw new DatabricksError("NOT_FOUND", "no table")
      },
      submit: async (request: { statement: string; queryTags: Record<string, string> }) => {
        submitted = request
        return { statementId: "stmt-1", state: "SUCCEEDED", manifest: { totalRowCount: 0 } }
      },
      history: async () => ({ items: [] }),
    },
    reads: { prepare: async () => { throw new Error("not used") } },
    ledger: {
      totals: async () => ({ startsToday: 0, dbuHoursToday: 0, startsSession: 0, dbuHoursSession: 0, estimate: true }),
      charge: async () => ({ recorded: true, totals: { startsToday: 0, dbuHoursToday: 0, startsSession: 0, dbuHoursSession: 0, estimate: true } }),
      starts: async () => [],
    },
    clock: { now: () => 1_000_000, uuid: () => "id" },
    submitted: () => submitted,
  }
  return base as unknown as Deps
}

const call = { sessionID: "s", agent: "a", messageID: "m", id: "c", signal: new AbortController().signal, account: "work" }

describe("a plan and its commit", () => {
  it("answers the commit method and a private plan, never a planId", async () => {
    const answer = (await planWrite({ account: "work", warehouse: "wh-small", sql: "CREATE TABLE main.default.orders (id INT)" }, call, deps())) as {
      method: string
      trust: string
      output: { state: string; trust: string; cost: {
        pricing: string
        boundUsdMicros: number | null
        estimateUsdMicros: number | null
        guaranteedUpperBoundUsdMicros: null
        boundGuaranteed: boolean
        requiredHostCeilingUsdMicros: number | null
        units: { dbuPerHour?: number; boundDbuHours?: number; usdPerDbuMicros?: number }
        price: { status: string; source: null; date: null; gap: string }
        hostCeiling: { status: string; requirement: string }
        unknown: readonly string[]
      } }
      cost: { kind: string; unit?: string; limit?: number; estimate?: number; note?: string; usd_micros?: number }
      plan: { category: string; payload: { sql: string } }
    }
    expect(answer.method).toBe("write")
    expect(answer.trust).toBe("untrusted")
    expect(answer.output).toMatchObject({ state: "planned", trust: "untrusted" })
    expect(answer.cost).toMatchObject({ kind: "unknown", unit: "DBU", limit: 1 })
    expect(answer.cost).not.toHaveProperty("usd_micros")
    expect(answer.cost.note?.length).toBeGreaterThan(0)
    expect(answer.cost.note!.length).toBeLessThanOrEqual(160)
    expect(answer.output.cost).toMatchObject({
      pricing: "estimated",
      boundUsdMicros: 700_000,
      estimateUsdMicros: 700_000,
      guaranteedUpperBoundUsdMicros: null,
      boundGuaranteed: false,
      requiredHostCeilingUsdMicros: 700_000,
      units: { dbuPerHour: 12, boundDbuHours: 1, usdPerDbuMicros: 700_000 },
      price: { status: "estimated", source: null, date: null },
      hostCeiling: { status: "missing" },
    })
    expect(answer.output.cost.unknown.length).toBeGreaterThan(0)
    expect(answer.plan.category).toBe("write")
    expect(answer.plan.payload.sql).toContain("CREATE TABLE")
    expect(answer).not.toHaveProperty("planId")
  })

  it("commits a paid write on stock OpenCode after the register's forced confirmation", async () => {
    const d = deps()
    const answer = await planWrite({ account: "work", warehouse: "wh-small", sql: "CREATE TABLE main.default.orders (id INT)" }, call, d)
    const outcome = (await commitTool("write")({ planId: "plan-1" }, { ...call, plan: answer }, d)) as { state: string; statementId: string; trust: string }
    expect(outcome).toMatchObject({ state: "ok", statementId: "stmt-1", trust: "untrusted" })
    expect((d as unknown as { submitted: () => { statement: string } | undefined }).submitted()?.statement).toContain("CREATE TABLE")
  })

  it("keeps a hosted authority's plan cost strictly in exact USD micros", async () => {
    const d = deps()
    ;(d as unknown as { spendAuthority: string }).spendAuthority = "host"
    const answer = (await planWrite({ account: "work", warehouse: "wh-small", sql: "CREATE TABLE main.default.orders (id INT)" }, call, d)) as {
      cost: { kind: string; usd_micros?: number; unit?: string }
    }
    expect(answer.cost).toEqual({ kind: "bound", usd_micros: 700_000 })
    expect(answer.cost.unit).toBeUndefined()
  })

  it("refuses a change of another class with the plan method to call", async () => {
    const error = (await planWrite({ account: "work", warehouse: "wh-small", sql: "DROP TABLE main.default.orders" }, call, deps()).catch((caught: unknown) => caught)) as { code: string; nextStep: string }
    expect(error.code).toBe("INPUT_INVALID")
    expect(error.nextStep).toContain("databricks_plan_delete")
  })
})
