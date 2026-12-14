/**
 * The entry passes the host's grant wiring to `register`: with a published key the fourth argument carries it, and
 * without one it stays absent so the permission-ask path is unchanged. The test mocks the sign-in and the registration
 * boundary only, so dropping `{ grant }` from `src/index.ts` fails here.
 */
import { generateKeyPairSync } from "node:crypto"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { GrantClaims } from "@we-the-rebel-alliance/plugin-contract/grant"

const captured = vi.hoisted(() => ({ wiring: undefined as unknown }))
const HOST_KEY = Symbol.for("metal.action-key")
const FALLBACK_KEY = Symbol.for("opencode.action-key")
const globals = globalThis as Record<PropertyKey, unknown>

vi.mock("../../src/accounts.js", () => ({
  createAuth: async () => ({
    port: {
      account: () => ({ alias: "work", mode: "pat", host: "https://example.cloud.databricks.com", cloud: "aws", features: [], enforcement: "identity" }),
      accounts: () => [],
      token: async () => ({ accessToken: "x", expiresAt: 0, scopes: [], host: "https://example.cloud.databricks.com" }),
    },
    problems: [],
  }),
}))

vi.mock("../../src/skills.js", () => ({
  readSkills: () => [],
  registerSkills: async () => ({ dispose: async () => undefined }),
}))

vi.mock("@we-the-rebel-alliance/plugin-contract/register", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@we-the-rebel-alliance/plugin-contract/register")>()
  return {
    ...actual,
    register: async (_context: unknown, _manifest: unknown, _handlers: unknown, wiring: unknown) => {
      captured.wiring = wiring
      return { bus: { emit: async () => undefined }, dispose: async () => undefined }
    },
  }
})

afterEach(() => {
  delete globals[HOST_KEY]
  delete globals[FALLBACK_KEY]
})

const values = new Map<string, unknown>()
const storage = {
  get: vi.fn(async (key: string) => values.get(key)),
  set: vi.fn(async (key: string, value: unknown) => {
    values.set(key, value)
  }),
}

const context = {
  app: { version: "2.5.1" },
  options: { access: "all", accounts: { work: {} } },
  skill: { transform: async () => ({ dispose: async () => undefined }) },
  storage,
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
  jti: "index-fixture-1",
  cfm: true,
} as GrantClaims

describe("the entry's grant wiring", () => {
  it("passes the host's key to register, and leaves it out when no key is published", async () => {
    const { publicKey } = generateKeyPairSync("ed25519")
    globals[HOST_KEY] = { kid: "host_2026_12", jwk: publicKey.export({ format: "jwk" }) }
    const plugin = (await import("../../src/index.js")).default
    const cleanup = await plugin.setup(context as never)
    expect(captured.wiring).toMatchObject({ grant: { audience: "@we-the-rebel-alliance/databricks-plugin" } })
    const wiring = captured.wiring as { readonly grant: { readonly store: { consume(claims: GrantClaims): Promise<boolean> } } }
    expect(await wiring.grant.store.consume(claims)).toBe(true)
    expect(await wiring.grant.store.consume(claims)).toBe(false)
    expect(storage.get).toHaveBeenCalledWith("grant:jti:index-fixture-1")
    expect(storage.set).toHaveBeenCalledTimes(1)
    await cleanup?.()

    delete globals[HOST_KEY]
    const second = await plugin.setup(context as never)
    expect((captured.wiring as { grant?: unknown } | undefined)?.grant).toBeUndefined()
    await second?.()
  })
})
