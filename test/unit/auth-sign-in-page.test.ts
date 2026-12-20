import { readFileSync } from "node:fs"
import { createServer as createNetServer } from "node:net"
import { describe, expect, it } from "vitest"
import { authorizeDatabricks, type Authorization } from "../../src/auth/oauth.js"
import { requestedScopes } from "../../src/auth/scopes.js"

const NOW = 1_700_000_000_000
const HOST = "https://dbc-test.cloud.databricks.com"

/** A loopback port nothing is listening on, so the callback can bind it. */
async function freePort(): Promise<number> {
  const server = createNetServer()
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => resolve())
  })
  const address = server.address()
  const port = typeof address === "object" && address !== null ? address.port : 0
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return port
}

const noNetwork = (async () => {
  throw new Error("no network")
}) as unknown as typeof globalThis.fetch

const tokenAnswer = (async () =>
  new Response(
    JSON.stringify({ access_token: "example-access", refresh_token: "example-refresh", scope: "sql", token_type: "Bearer", expires_in: 3600 }),
    { status: 200, headers: { "content-type": "application/json" } },
  )) as unknown as typeof globalThis.fetch

async function start(fetch: typeof globalThis.fetch): Promise<{ authorization: Authorization; port: number }> {
  const port = await freePort()
  const authorization = await authorizeDatabricks({
    alias: "default",
    host: HOST,
    clientId: "client-id",
    scopes: ["sql"],
    choice: "fine",
    redirect: { uri: `http://localhost:${port}/callback`, port, paths: ["/callback"] },
    fetch,
    now: () => NOW,
    timeoutMs: 30_000,
  })
  return { authorization, port }
}

function expectSharedPage(text: string, stage: string): void {
  expect(text).toContain('class="point">Databricks<')
  expect(text).toContain(`data-stage="${stage}"`)
  expect(text).toContain('src="data:image/png;base64,')
  expect(text).not.toMatch(/OpenCode|class="brand"|<script|<form|the-code|example-access|example-refresh|access_denied/)
}

describe("the OAuth callback page", () => {
  it("explains every configurable API family, identity and refresh scope", () => {
    const descriptions = JSON.parse(readFileSync(new URL("../../presentation.v1.json", import.meta.url), "utf8")).connection.scopeDescriptions
    const scopes = new Set([...requestedScopes(["jobs", "workspace", "files"], "fine"), ...requestedScopes([], "all-apis")])
    expect(Object.keys(descriptions).sort()).toEqual([...scopes].sort())
  })

  it("keeps the original request pending after an unrelated callback and shows a cancellation after a refusal", async () => {
    const { authorization, port } = await start(noNetwork)
    const state = new URL(authorization.url).searchParams.get("state")
    if (!state) throw new Error("Missing request state")

    const waiting = await fetch(`http://127.0.0.1:${port}/callback`)
    const waitingText = await waiting.text()
    expect(waiting.status).toBe(400)
    expect(waiting.headers.get("content-type")).toBe("text/html; charset=utf-8")
    expect(waitingText).toContain("<title>Waiting for the Databricks sign-in · Databricks</title>")
    expect(waitingText).toContain("Open the sign-in link from your app.")
    expectSharedPage(waitingText, "waiting")

    const mismatched = await fetch(`http://127.0.0.1:${port}/callback?state=not-the-state`)
    const mismatchedText = await mismatched.text()
    expect(mismatched.status).toBe(400)
    expect(mismatchedText).toContain("<title>Sign-in not accepted · Databricks</title>")
    expect(mismatchedText).toContain("The OAuth state did not match, so this callback was ignored. The sign-in is still waiting for the browser.")
    expectSharedPage(mismatchedText, "waiting")

    const denied = await fetch(`http://127.0.0.1:${port}/callback?state=${state}&error=access_denied`)
    const deniedText = await denied.text()
    expect(denied.status).toBe(400)
    expect(deniedText).toContain("Connection cancelled")
    expectSharedPage(deniedText, "cancelled")
    await expect(authorization.callback).rejects.toThrow("not completed")
  })

  it("returns a receipt on the shared page without claiming the account is ready", async () => {
    const { authorization, port } = await start(tokenAnswer)
    const state = new URL(authorization.url).searchParams.get("state")
    if (!state) throw new Error("Missing request state")

    const answer = await fetch(`http://127.0.0.1:${port}/callback?code=the-code&state=${state}`)
    const text = await answer.text()
    expect(answer.status).toBe(200)
    expect(text).toContain("<title>Approval received · Databricks</title>")
    expect(text).not.toContain("Databricks connected")
    expectSharedPage(text, "received")
    const credential = await authorization.callback
    expect(credential.refresh).toBe("example-refresh")
  })
})
