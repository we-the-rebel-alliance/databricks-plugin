/**
 * Stock OpenCode spend checks: the unknown-price spend shape is used without zero USD for a
 * charged call; a hosted or signed-grant authority still gets exact USD bounds; and every configured option limit
 * still refuses before the work it guards.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { parseUnknownUnitCost } from "@we-the-rebel-alliance/plugin-contract/execution"
import { loadOptions } from "../../src/options.js"
import { planCostFor, startPreviewCost, statementPreviewCost, unpricedPreviewCost, warehouseEditPreviewCost } from "../../src/provider/guards/spend.js"
import query from "../../src/handlers/reads/query.js"
import { planSave } from "../../src/handlers/changes/control-plans.js"
import save from "../../src/handlers/save/index.js"
import type { Deps } from "../../src/handlers/deps.js"
import type { Warehouse } from "../../src/ports.js"

const warehouse: Warehouse = { id: "wh-small", name: "small", state: "RUNNING", warehouseType: "PRO", serverless: true, clusterSize: "Small", autoStopMins: 5, minNumClusters: 1, maxNumClusters: 4 }
const call = { sessionID: "s", agent: "a", messageID: "m", id: "c", signal: new AbortController().signal, account: "work" }
const dirs: string[] = []
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "databricks-unblocked-"))
  dirs.push(dir)
  return dir
}
process.on("exit", () => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function baseDeps(options: Record<string, unknown> = {}, submits?: { count: number }): { deps: Deps; results: string } {
  const results = tempDir()
  const loaded = loadOptions({ accounts: { work: {} }, resultsDir: results, ...options })
  const base = {
    options: loaded,
    access: "all",
    auth: {
      account: () => ({ alias: "work", mode: "pat", host: "https://example.cloud.databricks.com", cloud: "aws", features: [], enforcement: "identity" }),
      accounts: () => [],
      token: async () => ({ accessToken: "x", expiresAt: 0, scopes: [], host: "https://example.cloud.databricks.com" }),
    },
    databricks: {
      submit: async () => {
        if (submits !== undefined) submits.count += 1
        return {
          statementId: "stmt-save",
          state: "SUCCEEDED" as const,
          manifest: { columns: [{ name: "value", typeName: "INT", typeText: "int", position: 0 }], totalRowCount: 2 },
          rows: [["1"], ["2"]],
        }
      },
      getWarehouse: async () => warehouse,
    },
    reads: {
      prepare: async (request: { sql: string; warehouse?: string }) => ({
        sent: request.sql,
        warehouseId: request.warehouse ?? "wh-small",
        catalog: "main",
        schema: "default",
        warehouse,
        tables: [],
        enforcement: "identity" as const,
        warnings: [],
      }),
    },
    ledger: {
      totals: async () => ({ startsToday: 0, dbuHoursToday: 0, startsSession: 0, dbuHoursSession: 0, estimate: true }),
      charge: async () => ({ recorded: true, totals: { startsToday: 0, dbuHoursToday: 0, startsSession: 0, dbuHoursSession: 0, estimate: true } }),
      starts: async () => [],
    },
    clock: { now: () => 1_000_000, uuid: () => "tmp-id" },
  }
  return { deps: base as unknown as Deps, results }
}

describe("the unhosted unknown-price spend shape", () => {
  it("uses vendor units for every plan cost on stock OpenCode, accepts the contract shape and renders it", () => {
    const options = loadOptions({})
    const cases = [
      { name: "statement", preview: statementPreviewCost(warehouse, options, 60_000), unit: "DBU", hasLimit: true },
      { name: "start", preview: startPreviewCost({ ...warehouse, state: "STOPPED" }, options), unit: "DBU", hasLimit: true },
      { name: "job", preview: unpricedPreviewCost("job", []), unit: "seconds", hasLimit: false },
      { name: "notebook", preview: unpricedPreviewCost("notebook", []), unit: "seconds", hasLimit: false },
      { name: "warehouse-edit", preview: warehouseEditPreviewCost(warehouse, warehouse, options), unit: "DBU", hasLimit: false },
    ]
    for (const entry of cases) {
      const cost = planCostFor(entry.preview, "plugin-local", entry.name === "notebook" ? { limit: 3600 } : {})
      expect(cost.kind, entry.name).toBe("unknown")
      expect(cost, entry.name).not.toHaveProperty("usd_micros")
      expect(cost, entry.name).not.toHaveProperty("usd")
      if (cost.kind !== "unknown") continue
      expect(cost.unit, entry.name).toBe(entry.unit)
      if (entry.hasLimit) expect(cost.limit, entry.name).toBeGreaterThan(0)
      expect(cost.note, entry.name).toBeDefined()
      expect(cost.note!.length, entry.name).toBeLessThanOrEqual(160)
      const parsed = parseUnknownUnitCost(cost)
      expect(parsed.ok, entry.name).toBe(true)
    }
    const notebook = planCostFor(unpricedPreviewCost("notebook", []), "plugin-local", { limit: 3600 })
    expect(notebook).toMatchObject({ kind: "unknown", unit: "seconds", limit: 3600 })
  })

  it("keeps a hosted or signed-grant authority strictly in exact USD bounds", () => {
    const options = loadOptions({})
    const statement = statementPreviewCost(warehouse, options, 60_000)
    expect(planCostFor(statement, "host")).toEqual({ kind: "bound", usd_micros: statement.boundUsdMicros })
    expect(planCostFor(warehouseEditPreviewCost(warehouse, warehouse, options), "host")).toEqual({ kind: "bound", usd_micros: 0 })
    // An unpriced job or notebook has no USD bound: the hosted guard refuses the unknown shape rather than inventing 0.
    expect(planCostFor(unpricedPreviewCost("job", []), "host").kind).toBe("unknown")
  })
})

describe("configured option limits still refuse on stock OpenCode", () => {
  it("refuses maxRows above the option and wait above maxRunSeconds before any read", async () => {
    const submits = { count: 0 }
    const { deps } = baseDeps({ maxRows: 3, maxRunSeconds: 60 }, submits)
    let prepared = 0
    ;(deps.reads as unknown as { prepare: () => Promise<never> }).prepare = async () => {
      prepared += 1
      throw new Error("not reached")
    }
    const rows = (await query({ account: "work", sql: "SELECT 1", wait: 10, maxRows: 4 }, call, deps).catch((caught: unknown) => caught)) as { code: string }
    expect(rows.code).toBe("INPUT_INVALID")
    const wait = (await query({ account: "work", sql: "SELECT 1", wait: 61 }, call, deps).catch((caught: unknown) => caught)) as { code: string }
    expect(wait.code).toBe("INPUT_INVALID")
    expect(prepared).toBe(0)
    expect(submits.count).toBe(0)
  })

  it("refuses a save result over maxSaveRows and removes the partial file", async () => {
    const submits = { count: 0 }
    const { deps, results } = baseDeps({ maxSaveRows: 1 }, submits)
    const target = join(results, "over-rows.csv")
    const planned = (await planSave({ account: "work", sql: "SELECT 1", warehouse: "wh-small", path: target }, call, deps)) as { plan: Record<string, unknown> }
    const error = (await save({ planId: "plan-save" }, { ...call, plan: { plan: { ...planned.plan, account: "work" } } }, deps).catch((caught: unknown) => caught)) as { code: string }
    expect(error.code).toBe("SAVE_LIMIT")
    expect(existsSync(target)).toBe(false)
  })

  it("refuses a save result over maxSaveBytes and removes the partial file", async () => {
    const submits = { count: 0 }
    const { deps, results } = baseDeps({ maxSaveBytes: 1 }, submits)
    const target = join(results, "over-bytes.csv")
    const planned = (await planSave({ account: "work", sql: "SELECT 1", warehouse: "wh-small", path: target }, call, deps)) as { plan: Record<string, unknown> }
    const error = (await save({ planId: "plan-save" }, { ...call, plan: { plan: { ...planned.plan, account: "work" } } }, deps).catch((caught: unknown) => caught)) as { code: string }
    expect(error.code).toBe("SAVE_LIMIT")
    expect(existsSync(target)).toBe(false)
  })
})
