// The browser answers to a Databricks sign-in are plugin-contract's one page, in the deployment's brand (D996). The page
// carries the brand's name and both marks, while the plugin keeps its own status codes, titles and sentences.
import { createServer as createNetServer } from "node:net"
import { signInPage } from "@we-the-rebel-alliance/plugin-contract/accounts"
import { describe, expect, it } from "vitest"
import { authorizeDatabricks, type Authorization } from "../../src/auth/oauth.js"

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

function expectSharedPage(text: string, title: string, body: string): void {
  expect(text).toBe(signInPage({ title, body }))
}

describe("the OAuth callback page", () => {
  it("answers each refusal on the shared sign-in page, in the deployment's brand", async () => {
    const { authorization, port } = await start(noNetwork)
    const state = new URL(authorization.url).searchParams.get("state")!

    const waiting = await fetch(`http://127.0.0.1:${port}/callback`)
    const waitingText = await waiting.text()
    expect(waiting.status).toBe(400)
    expect(waiting.headers.get("content-type")).toBe("text/html; charset=utf-8")
    expect(waitingText).toContain("<title>Waiting for the Databricks sign-in</title>")
    expect(waitingText).toContain("Open the sign-in link from OpenCode.")
    expectSharedPage(waitingText, "Waiting for the Databricks sign-in", "Open the sign-in link from OpenCode.")

    const mismatched = await fetch(`http://127.0.0.1:${port}/callback?state=not-the-state`)
    const mismatchedText = await mismatched.text()
    expect(mismatched.status).toBe(400)
    expect(mismatchedText).toContain("<title>Sign-in not accepted</title>")
    expect(mismatchedText).toContain("The OAuth state did not match, so this callback was ignored. The sign-in is still waiting for the browser.")
    expectSharedPage(mismatchedText, "Sign-in not accepted", "The OAuth state did not match, so this callback was ignored. The sign-in is still waiting for the browser.")

    const denied = await fetch(`http://127.0.0.1:${port}/callback?state=${state}&error=access_denied`)
    const deniedText = await denied.text()
    expect(denied.status).toBe(400)
    expect(deniedText).toContain("<title>Sign-in failed</title>")
    expect(deniedText).toContain("Databricks returned: access_denied.")
    expectSharedPage(deniedText, "Sign-in failed", "Databricks returned: access_denied.")
    await expect(authorization.callback).rejects.toThrow("not completed")
  })

  it("ends a completed sign-in on the shared sign-in page, in the deployment's brand", async () => {
    const { authorization, port } = await start(tokenAnswer)
    const state = new URL(authorization.url).searchParams.get("state")!

    const answer = await fetch(`http://127.0.0.1:${port}/callback?code=the-code&state=${state}`)
    const text = await answer.text()
    expect(answer.status).toBe(200)
    expect(text).toContain("<title>Databricks connected</title>")
    expect(text).toContain("Authentication is complete. You can close this window.")
    expectSharedPage(text, "Databricks connected", "Authentication is complete. You can close this window.")

    const credential = await authorization.callback
    expect(credential.refresh).toBe("example-refresh")
  })
})
