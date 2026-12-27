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
import { loadOptions } from "../../src/options.js"
import { requestedScopes } from "../../src/auth/scopes.js"
import { manifest } from "../../src/manifest.js"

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
  it("titles every field and separates requested scopes from what Databricks may grant", () => {
    const options = loadOptions({
      accounts: { work: { host: HOST, clientId: "client-id-1234", features: ["jobs"], scopes: "fine" } },
    })
    const account = accountSettings(options)[0]!
    const form = signInForm(account)
    for (const field of form) {
      expect(field.title.trim().length, field.key).toBeGreaterThan(0)
      expect(field.description ?? "", field.key).not.toBe("")
    }
    const scopes = form.find((field) => field.key === "scopes")
    const scopeOptions = scopes?.type === "string" ? scopes.options : undefined
    expect(scopes?.description).toContain("Databricks decides which scopes it grants")
    expect(scopeOptions?.map((option) => option.value)).toEqual(["fine", "all-apis"])
    expect(scopeOptions?.[0]?.description).toContain("Requests: sql unity-catalog query-history openid email profile offline_access jobs")
    expect(scopeOptions?.[1]?.description).toContain("all-apis offline_access")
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
