import { generateKeyPairSync } from "node:crypto"
import { afterEach, describe, expect, it } from "vitest"
import type { GrantClaims } from "@we-the-rebel-alliance/plugin-contract/grant"
import { createGrantStore, grantWiringFor } from "../../src/grant.js"

const HOST_KEY = Symbol.for("metal.action-key")
const globals = globalThis as Record<PropertyKey, unknown>

afterEach(() => {
  delete globals[HOST_KEY]
})

function storage(): { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void> } {
  const values = new Map<string, unknown>()
  return {
    async get(key) {
      return values.get(key)
    },
    async set(key, value) {
      values.set(key, value)
    },
  }
}

const claims = {
  act: "databricks.write",
  consumer: "consumer:test",
  capability: "databricks.write",
  account: "work",
  scope: {},
  digest: `sha256:${"a".repeat(64)}`,
  manifest: `sha256:${"b".repeat(64)}`,
  iat: 1_799_999_995,
  exp: 1_800_000_055,
  jti: "fixture-grant-1",
  cfm: true,
} as GrantClaims

describe("the action-grant wiring", () => {
  it("reads the host's public key and spends a jti once", async () => {
    const { publicKey } = generateKeyPairSync("ed25519")
    globals[HOST_KEY] = { kid: "host_2026_12", jwk: publicKey.export({ format: "jwk" }) }
    const wiring = grantWiringFor({ storage: storage() }, "@we-the-rebel-alliance/databricks-plugin")
    expect(wiring?.audience).toBe("@we-the-rebel-alliance/databricks-plugin")
    expect(wiring?.keys.keys["host_2026_12"]).toBeDefined()
    expect(await wiring?.store.consume(claims)).toBe(true)
    expect(await wiring?.store.consume(claims)).toBe(false)
  })

  it("is absent when the host publishes no key", () => {
    expect(grantWiringFor({ storage: storage() }, "@we-the-rebel-alliance/databricks-plugin")).toBeUndefined()
  })

  it("refuses to spend without durable storage", async () => {
    const store = createGrantStore(undefined)
    await expect(store.consume(claims)).rejects.toThrow("GRANT_STORE_UNAVAILABLE")
  })
})
