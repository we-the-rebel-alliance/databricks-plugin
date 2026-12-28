import { describe, expect, it } from "vitest"
import { createHash } from "node:crypto"
import { DatabricksError } from "../../src/domain/errors.js"
import { loadOptions } from "../../src/options.js"
import { savedRead } from "../../src/handlers/sources/saved.js"
import type { Deps } from "../../src/handlers/deps.js"
import type { Warehouse } from "../../src/ports.js"

const query = { id: "q1", name: "Revenue", queryText: "SELECT 1", warehouseId: "wh-small" }
const sha = createHash("sha256").update(query.queryText).digest("hex")
const warehouse: Warehouse = { id: "wh-small", name: "small", state: "RUNNING", warehouseType: "PRO", serverless: true, clusterSize: "Small", autoStopMins: 5, minNumClusters: 1, maxNumClusters: 1 }

let readsPrepare = 0
let providerCalls = 0
const deps = {
  options: loadOptions({ maxSavedReadsPerDay: 5, maxRunSize: "Small" }),
  auth: { account: () => ({ alias: "work", mode: "pat", host: "https://example.cloud.databricks.com", cloud: "aws", features: [], enforcement: "identity" }) },
  databricks: {
    getQuery: async () => { providerCalls += 1; return query },
    getWarehouse: async () => { providerCalls += 1; return warehouse },
    submit: async () => { providerCalls += 1; return { statementId: "stmt-1", state: "SUCCEEDED" } },
  },
  reads: {
    prepare: async () => {
      readsPrepare += 1
      throw new DatabricksError("AUTH_REQUIRED", "The stored sign-in is held by the host and cannot be renewed here.", "Sign in again.")
    },
  },
  ledger: {
    totals: async () => ({ startsToday: 0, dbuHoursToday: 0, startsSession: 0, dbuHoursSession: 0, estimate: true }),
    charge: async () => ({ recorded: true, totals: { startsToday: 0, dbuHoursToday: 0, startsSession: 0, dbuHoursSession: 0, estimate: true } }),
    reserveSavedRead: async () => ({ allowed: true, count: 1, limit: 5, utcDay: "1970-01-01" }),
    starts: async () => [],
  },
  clock: { now: () => 0, uuid: () => "id" },
} as unknown as Deps

const call = { sessionID: "s", agent: "a", messageID: "m", id: "c", signal: new AbortController().signal, account: "work" }

describe("the saved snapshot", () => {
  it("reaches the provider on stock OpenCode and surfaces a host-held sign-in refusal from the read path", async () => {
    const error = (await savedRead(deps, { account: "work", scope: { queries: [`${query.id}#${sha}`] } }, call).catch((caught: unknown) => caught)) as { code: string; nextStep?: string }
    expect(error.code).toBe("NEEDS_SIGN_IN")
    expect(readsPrepare).toBe(1)
    expect(providerCalls, "the bound query and warehouse are read before the read path refuses").toBe(2)
  })
})
