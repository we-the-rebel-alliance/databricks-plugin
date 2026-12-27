/**
 * Host-owned sign-in state: a stored credential is bound to its alias's workspace and role, and the scopes the host
 * actually granted decide access, not the scopes the sign-in form requested.
 */
import { describe, expect, it } from "vitest"
import { signInMetadata } from "../../src/auth/credential.js"
import { AuthCore } from "../../src/auth/index.js"
import { SignInSummaries } from "../../src/auth/store.js"
import type { HostCredential } from "../../src/auth/types.js"
import { loadOptions } from "../../src/options.js"

const NOW = 1_700_000_000_000
const HOST = "https://dbc-work.cloud.databricks.com"

function credential(metadata: Record<string, unknown>): HostCredential {
  return { type: "oauth", methodID: "databricks", access: "fake-access", refresh: "fake-refresh", expires: NOW + 3_600_000, metadata }
}

function core(options: ReturnType<typeof loadOptions>, stored: HostCredential | undefined) {
  return new AuthCore({
    options,
    credentials: { read: async () => stored },
    summaries: new SignInSummaries(undefined),
    env: {},
    now: () => NOW,
    fetch: (async () => {
      throw new Error("no network in this test")
    }) as unknown as typeof globalThis.fetch,
  })
}

const signal = new AbortController().signal

describe("a Databricks alias and its verified scopes", () => {
  it("refuses a stored credential for another workspace after an alias host change", async () => {
    const options = loadOptions({ accounts: { work: { host: "https://dbc-other.cloud.databricks.com" } } })
    const auth = core(
      options,
      credential(signInMetadata({ host: HOST, clientId: "client-id-1234", scopes: "fine", requestedScopes: ["sql"], grantedScopes: ["sql"], generation: 1 })),
    )
    const error = (await auth.token("work", ["sql"], signal).catch((caught: unknown) => caught)) as { code: string; message: string }
    expect(error.code).toBe("AUTH_REQUIRED")
    expect(error.message).toContain("dbc-work.cloud.databricks.com")
    expect(error.message).toContain("dbc-other.cloud.databricks.com")
  })

  it("refuses a stored role that differs from the configured alias role", async () => {
    const options = loadOptions({ accounts: { work: { host: HOST, role: "12345" } } })
    const auth = core(
      options,
      credential(signInMetadata({ host: HOST, clientId: "client-id-1234", scopes: "fine", requestedScopes: ["sql"], grantedScopes: ["sql"], roleGroupId: "99999", generation: 1 })),
    )
    const error = (await auth.token("work", ["sql"], signal).catch((caught: unknown) => caught)) as { code: string; message: string }
    expect(error.code).toBe("AUTH_REQUIRED")
    expect(error.message).toContain("role")
  })

  it("checks granted scopes rather than requested scopes, and names the feature to add", async () => {
    const options = loadOptions({ accounts: { work: { host: HOST, clientId: "client-id-1234", features: [] } } })
    const auth = core(
      options,
      credential(
        signInMetadata({
          host: HOST,
          clientId: "client-id-1234",
          scopes: "fine",
          requestedScopes: ["sql", "jobs", "openid"],
          grantedScopes: ["sql", "openid"],
          generation: 1,
        }),
      ),
    )
    expect((await auth.token("work", ["sql"], signal)).scopes).toEqual(["sql", "openid"])
    const error = (await auth.token("work", ["jobs"], signal).catch((caught: unknown) => caught)) as { code: string; message: string }
    expect(error.code).toBe("AUTH_SCOPE_MISSING")
    expect(error.message).toContain("does not carry the jobs scope")
    expect(error.message).toContain('Add "jobs" to accounts.work.features')
  })

  it("binds each alias to its own integration, so one alias cannot resolve another's credential", async () => {
    const options = loadOptions({
      accounts: {
        work: { host: HOST },
        personal: { host: "https://dbc-personal.cloud.databricks.com" },
      },
    })
    const read: string[] = []
    const auth = new AuthCore({
      options,
      credentials: {
        read: async (alias) => {
          read.push(alias)
          return alias === "work"
            ? credential(signInMetadata({ host: HOST, clientId: "client-id-1234", scopes: "fine", requestedScopes: ["sql"], grantedScopes: ["sql"], generation: 1 }))
            : undefined
        },
      },
      summaries: new SignInSummaries(undefined),
      env: {},
      now: () => NOW,
      fetch: (async () => {
        throw new Error("no network in this test")
      }) as unknown as typeof globalThis.fetch,
    })
    expect((await auth.token("work", ["sql"], signal)).host).toBe(HOST)
    const error = (await auth.token("personal", ["sql"], signal).catch((caught: unknown) => caught)) as { code: string; message: string }
    expect(error.code).toBe("AUTH_REQUIRED")
    expect(error.message).toContain("personal")
    expect(read).toEqual(["work", "personal"])
  })

  it("revoking one alias clears its summary without affecting another alias", async () => {
    const values = new Map<string, unknown>()
    const storage = { get: async (key: string) => values.get(key), set: async (key: string, value: unknown) => void values.set(key, value) }
    const options = loadOptions({ accounts: { work: { host: HOST }, personal: { host: "https://dbc-personal.cloud.databricks.com" } } })
    const summaries = new SignInSummaries(storage)
    const auth = new AuthCore({
      options,
      credentials: {
        read: async (alias) =>
          alias === "work"
            ? credential(signInMetadata({ host: HOST, clientId: "client-id-1234", scopes: "fine", requestedScopes: ["sql"], grantedScopes: ["sql"], generation: 1 }))
            : credential(
                signInMetadata({
                  host: "https://dbc-personal.cloud.databricks.com",
                  clientId: "client-id-1234",
                  scopes: "fine",
                  requestedScopes: ["sql"],
                  grantedScopes: ["sql"],
                  generation: 1,
                }),
              ),
      },
      summaries,
      env: {},
      now: () => NOW,
      fetch: (async () => {
        throw new Error("no network in this test")
      }) as unknown as typeof globalThis.fetch,
    })
    await auth.load()
    await auth.token("work", ["sql"], signal)
    await auth.token("personal", ["sql"], signal)
    expect(summaries.get("work")?.host).toBe(HOST)
    expect(summaries.get("personal")?.host).toBe("https://dbc-personal.cloud.databricks.com")
    await auth.revoke("work")
    expect(summaries.get("work")).toBeUndefined()
    expect(summaries.get("personal")?.host).toBe("https://dbc-personal.cloud.databricks.com")
  })
})
