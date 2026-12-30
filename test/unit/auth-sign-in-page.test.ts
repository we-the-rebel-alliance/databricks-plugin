/**
 * Host-owned sign-in: the plugin opens no listener and renders no page. It builds the authorize URL and a paste path
 * for the host UI; a mismatched paste rejects only that paste, a matching one exchanges once, and a token answer that
 * omits the scope list proves no granted scope.
 */
import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { authorizeDatabricks, type Authorization } from "../../src/auth/oauth.js"
import { readSignInAnswer, signInForm } from "../../src/auth/form.js"
import { accountSettings } from "../../src/auth/accounts.js"
import { createAuth } from "../../src/auth/index.js"
import type { AuthContext, MethodRegistration } from "../../src/auth/types.js"
import { createHandlers } from "../../src/handlers/index.js"
import type { Deps } from "../../src/handlers/deps.js"
import { loadOptions } from "../../src/options.js"
import { requestedScopes } from "../../src/auth/scopes.js"
import { manifest, version } from "../../src/manifest.js"

const NOW = 1_700_000_000_000
const HOST = "https://dbc-test.cloud.databricks.com"

const noNetwork = (async () => {
  throw new Error("no network")
}) as unknown as typeof globalThis.fetch

const answerWith = (scope: string | undefined) =>
  (async () =>
    new Response(
      JSON.stringify({
        access_token: "example-access",
        refresh_token: "example-refresh",
        ...(scope === undefined ? {} : { scope }),
        token_type: "Bearer",
        expires_in: 3600,
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as unknown as typeof globalThis.fetch

async function start(fetch: typeof globalThis.fetch, port = 45678): Promise<Authorization> {
  return authorizeDatabricks({
    alias: "default",
    host: HOST,
    clientId: "client-id",
    scopes: ["sql", "offline_access"],
    choice: "fine",
    redirect: { uri: `http://localhost:${port}/callback`, port, paths: ["/callback"] },
    fetch,
    now: () => NOW,
    timeoutMs: 30_000,
  })
}

const redirectUrl = (authorization: Authorization, params: string): string =>
  `http://localhost:45678/callback?state=${encodeURIComponent(new URL(authorization.url).searchParams.get("state") ?? "")}${params}`

describe("the host-owned sign-in form and provider copy", () => {
  it("titles every field, caps scopes options to the account ceiling, and separates requested from granted scopes", () => {
    const fineOptions = loadOptions({
      accounts: { work: { host: HOST, clientId: "client-id-1234", features: ["jobs"], scopes: "fine" } },
    })
    const fineAccount = accountSettings(fineOptions)[0]!
    const form = signInForm(fineAccount)
    for (const field of form) {
      expect(field.title.trim().length, field.key).toBeGreaterThan(0)
      expect(field.description ?? "", field.key).not.toBe("")
    }
    const scopes = form.find((field) => field.key === "scopes")
    const scopeOptions = scopes?.type === "string" ? scopes.options : undefined
    expect(scopes?.description).toContain("Databricks decides which scopes it grants")
    expect(scopeOptions?.map((option) => option.value)).toEqual(["fine"])
    expect(scopeOptions?.[0]?.description).toContain("Requests: sql unity-catalog query-history openid email profile offline_access jobs")
    expect(() =>
      readSignInAnswer({ host: HOST, clientId: "client-id-1234", scopes: "all-apis" }, fineAccount, false),
    ).toThrow(/capped to fine-grained scopes/)

    const allOptions = loadOptions({
      accounts: { work: { host: HOST, clientId: "client-id-1234", features: ["jobs"], scopes: "all-apis" } },
    })
    const allAccount = accountSettings(allOptions)[0]!
    const allForm = signInForm(allAccount)
    const allScopeOptions = allForm.find((field) => field.key === "scopes")
    expect(allScopeOptions?.type === "string" ? allScopeOptions.options?.map((option) => option.value) : undefined).toEqual(["fine", "all-apis"])
    expect(allScopeOptions?.type === "string" ? allScopeOptions.options?.[1]?.description : undefined).toContain("all-apis offline_access")
    const role = form.find((field) => field.key === "role")
    expect(role?.description).toContain("the plugin's access option and confirmation rules also apply")
  })

  it("keeps redirect configuration with the host, not in plugin options or defaults", () => {
    expect(() => loadOptions({ redirectUri: "https://relay.example/callback" })).toThrow(/Invalid plugin option/)
    expect(() => loadOptions({ callbackPort: 8765 })).toThrow(/Invalid plugin option/)
    const options = loadOptions({ accounts: { work: { host: HOST, clientId: "client-id-1234" } } })
    const account = accountSettings(options)[0]!
    const form = signInForm(account)
    const redirect = form.find((field) => field.key === "redirectUri")
    const port = form.find((field) => field.key === "callbackPort")
    expect(redirect?.hidden).toBe(true)
    expect(redirect?.default).toBeUndefined()
    expect(port?.hidden).toBe(true)
    expect(port?.default).toBeUndefined()
    const seen = readSignInAnswer(
      { host: HOST, clientId: "client-id-1234", scopes: "fine", redirectUri: "https://relay.example/connect/callback", callbackPort: 45555 },
      account,
      false,
    )
    expect(seen.redirect.uri).toBe("https://relay.example/connect/callback")
    expect(seen.redirect.port).toBe(45555)
  })

  it("describes every requested and granted scope without promising every requested scope is granted", () => {
    const presentation = JSON.parse(readFileSync(new URL("../../presentation.v1.json", import.meta.url), "utf8"))
    expect(presentation.schemaVersion).toBe(1)
    expect(presentation.provider.id).toBe(manifest.plugin.name)
    expect(presentation.provider.label).toBe(manifest.plugin.title)
    expect(presentation.connection.instructions).toContain("Every change is planned first and runs only after confirmation")
    for (const description of Object.values(presentation.connection.scopeDescriptions) as string[]) {
      expect(description.trim().length).toBeGreaterThan(0)
    }
  })
})

describe("the host-driven OAuth paste path", () => {
  it("explains every configurable API family, identity and refresh scope", () => {
    const descriptions = JSON.parse(readFileSync(new URL("../../presentation.v1.json", import.meta.url), "utf8")).connection.scopeDescriptions
    const scopes = new Set([...requestedScopes(["jobs", "workspace", "files"], "fine"), ...requestedScopes([], "all-apis")])
    expect(Object.keys(descriptions).sort()).toEqual([...scopes].sort())
  })

  it("ignores a mismatched paste without ending the attempt, then accepts the matching redirect once", async () => {
    const authorization = await start(answerWith("sql"))
    expect(authorization.mode).toBe("auto")
    expect(authorization.instructions).toContain("requests these scopes")
    expect(authorization.instructions).toContain("reports the granted scopes after verification")
    expect(authorization.instructions).toContain("paste it into the sign-in prompt")

    await expect(authorization.submit(redirectUrl(authorization, "&code=the-code").replace(/state=[^&]+/u, "state=wrong"))).rejects.toThrow("state mismatch")
    await authorization.submit(redirectUrl(authorization, "&code=the-code"))
    const credential = await authorization.callback
    expect(credential.refresh).toBe("example-refresh")
    expect((credential.metadata as { grantedScopes: string[] }).grantedScopes).toEqual(["sql"])
    await expect(authorization.submit(redirectUrl(authorization, "&code=again"))).rejects.toThrow("already finished")
  })

  it("fails closed when the token answer omits the granted scopes", async () => {
    const authorization = await start(answerWith(undefined))
    await authorization.submit(redirectUrl(authorization, "&code=the-code"))
    const credential = await authorization.callback
    expect((credential.metadata as { requestedScopes: string[] }).requestedScopes).toEqual(["sql", "offline_access"])
    expect((credential.metadata as { grantedScopes: string[] }).grantedScopes).toEqual([])
  })

  it("reports a denied sign-in and never treats a refused scope as granted", async () => {
    const authorization = await start(noNetwork)
    const denied = redirectUrl(authorization, "&error=access_denied")
    await expect(authorization.submit(denied)).rejects.toThrow("not completed")
    await expect(authorization.callback).rejects.toThrow("not completed")
    const invalid = await start(noNetwork)
    await expect(invalid.submit(redirectUrl(invalid, "&error=invalid_scope"))).rejects.toThrow("refused the requested scopes")
  })

  it("rejects another path or a missing code without using the code", async () => {
    const authorization = await start(answerWith("sql"))
    await expect(authorization.submit("https://elsewhere.example/not-callback?state=x&code=y")).rejects.toThrow("not this sign-in's redirect")
    await expect(authorization.submit(redirectUrl(authorization, ""))).rejects.toThrow("no authorization code")
    await expect(authorization.callback).rejects.toThrow("no authorization code")
  })
})

function makeDynamicAuthContext(storageData = new Map<string, unknown>()) {
  const integrations = new Map<string, { id: string; name: string }>()
  const methods = new Map<string, MethodRegistration>()
  const ctx: AuthContext = {
    mcp: { transform: async () => ({ dispose: async () => undefined }) },
    storage: {
      get: async (key) => storageData.get(key),
      set: async (key, value) => void storageData.set(key, value),
    },
    integration: {
      reload: async () => undefined,
      transform: async (cb) => {
        cb({
          list: () => [...integrations.values()],
          get: (id) => integrations.get(id),
          update: (id, update) => {
            const entry = integrations.get(id) ?? { id, name: "" }
            update(entry)
            integrations.set(id, entry)
          },
          method: { update: (reg) => void methods.set(reg.integrationID, reg) },
        })
        return { dispose: async () => undefined }
      },
      connection: {
        active: async () => undefined,
        resolve: async () => undefined,
      },
    },
  }
  return { ctx, methods, storageData }
}

function scopeOptionsOf(registration: MethodRegistration | undefined): readonly string[] | undefined {
  const field = (registration?.method.form as readonly { key?: string; options?: readonly { value: string }[] }[] | undefined)?.find(
    (entry) => entry.key === "scopes",
  )
  return field?.options?.map((option) => option.value)
}

function scopeDescriptionOf(registration: MethodRegistration | undefined, value: string): string | undefined {
  const field = (registration?.method.form as readonly { key?: string; options?: readonly { value: string; description?: string }[] }[] | undefined)?.find(
    (entry) => entry.key === "scopes",
  )
  return field?.options?.find((option) => option.value === value)?.description
}

describe("first-account scope and feature inheritance and ceiling", () => {
  it("caps both default and added accounts to scopes: ['fine'] and refuses widening", async () => {
    const fake = makeDynamicAuthContext(
      new Map<string, unknown>([
        [
          "accounts.dynamic.v1",
          [
            {
              alias: "stored",
              addedAt: new Date(NOW).toISOString(),
              profile: { features: [] },
            },
          ],
        ],
      ]),
    )
    const options = loadOptions({})
    const auth = await createAuth({ ctx: fake.ctx, manifest, options, now: () => NOW })
    try {
      const handlers = createHandlers({
        deps: { options, auth: auth.port, getAccounts: () => auth.profiles!() } as unknown as Deps,
        manifest,
        version,
        hostVersion: "2.6.7",
        accountProblems: auth.problems,
        accountDetails: auth.accountDetails,
        dynamicAccounts: { add: auth.addAccount!, remove: auth.removeAccount! },
      })

      // Dynamically add `second` with empty profile `{}`.
      const added = await handlers.accounts_add!.run({ alias: "second", profile: {} }, {} as never)
      expect(added).toMatchObject({ alias: "second", name: "databricks-second" })

      // Persisted record explicitly records mode and inherited features (scopes stays strictly derived from first account ceiling).
      const saved = fake.storageData.get("accounts.dynamic.v1") as Array<{ alias: string; profile?: { mode?: string; scopes?: string; features?: string[] } }>
      expect(saved.find((entry) => entry.alias === "second")?.profile).toEqual({ mode: "interactive", features: [] })

      // Both default and second sign-in forms offer ONLY `["fine"]` (never `"all-apis"`).
      expect(scopeOptionsOf(fake.methods.get("databricks"))).toEqual(["fine"])
      expect(scopeOptionsOf(fake.methods.get("databricks-second"))).toEqual(["fine"])

      // A stored record inside the first account's ceiling keeps the capped `fine` form and no extra features.
      expect(scopeOptionsOf(fake.methods.get("databricks-stored"))).toEqual(["fine"])
      expect(scopeDescriptionOf(fake.methods.get("databricks-stored"), "fine")).not.toContain("jobs")

      // Attempting to sign in with `scopes: "all-apis"` on a fine-capped account fails before opening any authorize flow.
      await expect(
        fake.methods.get("databricks-second")!.authorize({ host: HOST, clientId: "client-id-1234", scopes: "all-apis" }),
      ).rejects.toMatchObject({ code: "AUTH_CLIENT_INVALID" })
      await expect(
        fake.methods.get("databricks-stored")!.authorize({ host: HOST, clientId: "client-id-1234", scopes: "all-apis" }),
      ).rejects.toMatchObject({ code: "AUTH_CLIENT_INVALID" })

      // Widening via accounts_add is refused (scopes is not in dynamicProfile; jobs exceeds first account's features).
      await expect(
        handlers.accounts_add!.run({ alias: "wider1", profile: { scopes: "all-apis" } }, {} as never),
      ).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } })
      await expect(
        handlers.accounts_add!.run({ alias: "wider2", profile: { features: ["jobs"] } }, {} as never),
      ).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } })
    } finally {
      await auth.dispose?.()
    }

    // A stored record carrying string `scopes: "all-apis"` is also rejected by the contract's dynamicProfile guard.
    const tampered = makeDynamicAuthContext(
      new Map<string, unknown>([
        [
          "accounts.dynamic.v1",
          [
            {
              alias: "stored",
              addedAt: new Date(NOW).toISOString(),
              profile: { scopes: "all-apis", features: ["jobs"] },
            },
          ],
        ],
      ]),
    )
    const tamperedAuth = await createAuth({ ctx: tampered.ctx, manifest, options, now: () => NOW })
    try {
      expect(tampered.methods.get("databricks-stored")).toBeUndefined()
      expect(tamperedAuth.problems.some((problem) => problem.includes("scopes"))).toBe(true)
      await expect(tamperedAuth.addAccount!({ alias: "extra", profile: {} })).resolves.toMatchObject({
        ok: false,
        code: "ACCOUNT_INVALID",
      })
    } finally {
      await tamperedAuth.dispose?.()
    }
  })

  it("rejects a stored dynamic record whose features exceed the first account's ceiling", async () => {
    const fake = makeDynamicAuthContext(
      new Map<string, unknown>([
        [
          "accounts.dynamic.v1",
          [
            {
              alias: "stored",
              addedAt: new Date(NOW).toISOString(),
              profile: { features: ["jobs"] },
            },
          ],
        ],
      ]),
    )
    const options = loadOptions({})
    const auth = await createAuth({ ctx: fake.ctx, manifest, options, now: () => NOW })
    try {
      expect(fake.methods.get("databricks-stored")).toBeUndefined()
      expect(auth.problems.some((problem) => problem.includes("features"))).toBe(true)
      await expect(auth.addAccount!({ alias: "second", profile: {} })).resolves.toMatchObject({
        ok: false,
        code: "ACCOUNT_INVALID",
      })
    } finally {
      await auth.dispose?.()
    }
  })

  it("inherits features from the first account when omitted while keeping scopes capped to ['fine']", async () => {
    const fake = makeDynamicAuthContext()
    const options = loadOptions({
      accounts: {
        default: { host: HOST, scopes: "fine", features: ["jobs"] },
      },
    })
    const auth = await createAuth({ ctx: fake.ctx, manifest, options, now: () => NOW })
    try {
      const added = await auth.addAccount!({ alias: "second", profile: {} })
      expect(added.ok).toBe(true)

      // Persisted record carries mode and inherited `features: ["jobs"]` (no `scopes` in dynamicProfile).
      const saved = fake.storageData.get("accounts.dynamic.v1") as Array<{ alias: string; profile?: { mode?: string; scopes?: string; features?: string[] } }>
      expect(saved.find((entry) => entry.alias === "second")?.profile).toEqual({ mode: "interactive", features: ["jobs"] })

      // Both forms offer only `["fine"]` and include the inherited `jobs` scope.
      expect(scopeOptionsOf(fake.methods.get("databricks"))).toEqual(["fine"])
      expect(scopeOptionsOf(fake.methods.get("databricks-second"))).toEqual(["fine"])
      expect(scopeDescriptionOf(fake.methods.get("databricks-second"), "fine")).toContain("jobs")

      // Narrowing to `[]` is allowed; widening to `["workspace"]` is refused.
      expect((await auth.addAccount!({ alias: "narrow", profile: { features: [] } })).ok).toBe(true)
      expect(await auth.addAccount!({ alias: "wider", profile: { features: ["workspace"] } })).toMatchObject({
        ok: false,
        code: "ACCOUNT_INVALID",
      })
    } finally {
      await auth.dispose?.()
    }
  })
})
