import { generateKeyPairSync } from "node:crypto"
import { afterEach, describe, expect, it } from "vitest"
import type { GrantClaims } from "@we-the-rebel-alliance/plugin-contract/grant"
import { createGrantStore, grantWiringFor } from "../../src/grant.js"

const HOST_KEY = Symbol.for("metal.action-key")
const FALLBACK_KEY = Symbol.for("opencode.action-key")
const globals = globalThis as Record<PropertyKey, unknown>

afterEach(() => {
  delete globals[HOST_KEY]
  delete globals[FALLBACK_KEY]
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
    if (wiring?.store === undefined) throw new Error("expected a grant store")
    expect(await wiring.store.consume(claims)).toBe(true)
    expect(await wiring.store.consume(claims)).toBe(false)
  })

  it("is absent when the host publishes no key", () => {
    expect(grantWiringFor({ storage: storage() }, "@we-the-rebel-alliance/databricks-plugin")).toBeUndefined()
  })

  it("refuses to spend without durable storage", async () => {
    const store = createGrantStore(undefined)
    await expect(store.consume(claims)).rejects.toThrow("GRANT_STORE_UNAVAILABLE")
  })

  it("reads the fallback host symbol", () => {
    const { publicKey } = generateKeyPairSync("ed25519")
    globals[FALLBACK_KEY] = { kid: "host_2026_12", publicKey: publicKey.export({ type: "spki", format: "pem" }) }
    expect(grantWiringFor({ storage: storage() }, "@we-the-rebel-alliance/databricks-plugin")?.keys.keys["host_2026_12"]).toBeDefined()
  })

  it("keeps a host's revoked key ids", () => {
    const { publicKey } = generateKeyPairSync("ed25519")
    globals[HOST_KEY] = { kid: "host_2026_12", jwk: publicKey.export({ format: "jwk" }), revoked: ["old_1"] }
    expect(grantWiringFor({ storage: storage() }, "@we-the-rebel-alliance/databricks-plugin")?.keys.revoked).toEqual(["old_1"])
  })

  it("refuses a private key where a public key belongs", () => {
    const { privateKey } = generateKeyPairSync("ed25519")
    globals[HOST_KEY] = { kid: "host_2026_12", publicKey: privateKey.export({ type: "pkcs8", format: "pem" }) }
    expect(grantWiringFor({ storage: storage() }, "@we-the-rebel-alliance/databricks-plugin")).toBeUndefined()
  })

  it("refuses a JWK that carries its private half", () => {
    const { privateKey } = generateKeyPairSync("ed25519")
    globals[HOST_KEY] = { kid: "host_2026_12", jwk: privateKey.export({ format: "jwk" }) }
    expect(grantWiringFor({ storage: storage() }, "@we-the-rebel-alliance/databricks-plugin")).toBeUndefined()
  })

  it("refuses a key that is not Ed25519", () => {
    const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" })
    globals[HOST_KEY] = { kid: "host_2026_12", publicKey: publicKey.export({ type: "spki", format: "pem" }) }
    expect(grantWiringFor({ storage: storage() }, "@we-the-rebel-alliance/databricks-plugin")).toBeUndefined()
  })

  it("refuses a second spend of the same jti while the first is in flight", async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const store = createGrantStore({
      async get() {
        await gate
        return undefined
      },
      async set() {},
    })
    const first = store.consume(claims)
    const second = store.consume(claims)
    expect(await second).toBe(false)
    release()
    expect(await first).toBe(true)
  })

  it("shares the in-flight lock across stores over one storage so a grant is consumed once", async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const values = new Map<string, unknown>()
    const shared = {
      async get(key: string) {
        await gate
        return values.get(key)
      },
      async set(key: string, value: unknown) {
        values.set(key, value)
      },
    }
    const first = createGrantStore(shared)
    const second = createGrantStore(shared)
    const one = first.consume(claims)
    const two = second.consume(claims)
    expect(await two).toBe(false)
    release()
    expect(await one).toBe(true)
    expect(values.size).toBe(1)
  })

  it("rejects without accepting the grant when the durable write fails", async () => {
    const values = new Map<string, unknown>()
    const failing = createGrantStore({
      async get(key: string) {
        return values.get(key)
      },
      async set() {
        throw new Error("storage is unavailable")
      },
    })
    await expect(failing.consume(claims)).rejects.toThrow("storage is unavailable")
    const working = createGrantStore({
      async get(key: string) {
        return values.get(key)
      },
      async set(key: string, value: unknown) {
        values.set(key, value)
      },
    })
    expect(await working.consume(claims)).toBe(true)
    expect(await working.consume(claims)).toBe(false)
  })
})
