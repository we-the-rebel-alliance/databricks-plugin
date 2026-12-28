import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { createAuth } from "../../src/accounts.js"
import {
  CONNECTOR_TOKEN_AUTH_ENV,
  CONNECTOR_TOKEN_URL_ENV,
  createBrokerTokenCache,
  hasHostBroker,
  NOT_CONFIGURED_MESSAGE,
} from "../../src/auth/broker.js"
import type { AuthContext, MethodRegistration } from "../../src/auth/types.js"
import { createHandlers } from "../../src/handlers/index.js"
import type { Deps } from "../../src/handlers/deps.js"
import { ownerOf } from "../../src/handlers/sources/owner.js"
import { manifest, version } from "../../src/manifest.js"
import { loadOptions } from "../../src/options.js"
import { createDatabricksClient } from "../../src/provider/client.js"

const WORKSPACE_HOST = "https://dbc-proof.cloud.databricks.com"
const BROKER_AUTH = "synthetic-engine-auth-token"
const INITIAL_NOW = Date.UTC(2026, 11, 28, 13, 30, 0)

const cleanupFns: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanupFns.length > 0) {
    await cleanupFns.pop()!()
  }
})

function collectFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) out.push(...collectFiles(full))
    else out.push(full)
  }
  return out
}

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void | Promise<void>,
): Promise<{ readonly url: string; readonly close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk: Buffer) => chunks.push(chunk))
    req.on("end", () => {
      void handler(req, res, Buffer.concat(chunks).toString("utf8"))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = (server.address() as AddressInfo).port
  const close = () =>
    new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
  cleanupFns.push(close)
  return { url: `http://127.0.0.1:${port}`, close }
}

function makeFakeContext(storageData = new Map<string, unknown>()) {
  const integrations = new Map<string, { id: string; name: string }>()
  const methods = new Map<string, MethodRegistration>()
  let integrationResolveCalls = 0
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
        active: async () => ({ type: "credential", id: "standalone-cred", label: "Standalone" }),
        resolve: async () => {
          integrationResolveCalls += 1
          return {
            type: "oauth",
            methodID: "databricks",
            access: "standalone-should-never-be-used",
            refresh: "standalone-refresh-should-never-be-used",
            expires: INITIAL_NOW + 3_600_000,
          }
        },
      },
    },
  }
  return { ctx, methods, storageData, integrationResolveCalls: () => integrationResolveCalls }
}

function makeStatusCall() {
  return {
    sessionID: "ses-proof",
    agent: "agent-proof",
    messageID: "msg-proof",
    id: "call-proof",
    signal: new AbortController().signal,
    account: "work",
    progress: async () => {},
    bus: {},
    access: { rules: [] },
    unguardedAgents: async () => ({ ok: true, agents: [] }),
    door: "rpc",
  } as never
}

describe("mode: broker end-to-end proof (loopback broker + fake Databricks API)", () => {
  it("runs the full lifecycle without persisting tokens or calling bait endpoints", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "databricks-broker-proof-"))
    const prevXdg = process.env.XDG_STATE_HOME
    process.env.XDG_STATE_HOME = stateDir
    cleanupFns.push(() => {
      if (prevXdg === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = prevXdg
      rmSync(stateDir, { recursive: true, force: true })
    })

    let now = INITIAL_NOW
    let brokerState: "unconfigured" | "connected" | "disconnected" = "unconfigured"
    let tokenSeq = 0
    const mintedTokens: string[] = []
    const brokerRequests: Array<{ method: string; url: string; auth?: string; body: Record<string, unknown> }> = []
    let acceptedToken: string | undefined
    const databricksRequests: Array<{ path: string; auth?: string }> = []
    let baitHits = 0

    const brokerServer = await startServer((req, res, rawBody) => {
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {}
      brokerRequests.push({
        method: req.method ?? "",
        url: req.url ?? "",
        ...(req.headers.authorization === undefined ? {} : { auth: req.headers.authorization }),
        body,
      })
      if (brokerState === "unconfigured") {
        res.writeHead(404, { "content-type": "application/json" })
        res.end(JSON.stringify({ error: "NOT_CONFIGURED", message: "connector not configured" }))
        return
      }
      if (brokerState === "disconnected") {
        res.writeHead(401, { "content-type": "application/json" })
        res.end(JSON.stringify({ error: "NEEDS_SIGN_IN" }))
        return
      }
      tokenSeq += 1
      const token = `broker-tok-${tokenSeq}`
      mintedTokens.push(token)
      acceptedToken = token
      res.writeHead(200, { "content-type": "application/json" })
      res.end(
        JSON.stringify({
          accessToken: token,
          expiresAt: Math.floor((now + 120_000) / 1000),
          grantedScopes: ["sql", "unity-catalog", "query-history"],
        }),
      )
    })

    const apiServer = await startServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1")
      databricksRequests.push({
        path: url.pathname,
        ...(req.headers.authorization === undefined ? {} : { auth: req.headers.authorization }),
      })
      if (!acceptedToken || req.headers.authorization !== `Bearer ${acceptedToken}`) {
        res.writeHead(401, { "content-type": "application/json" })
        res.end(JSON.stringify({ error_code: "INVALID_TOKEN", message: "expired" }))
        return
      }
      if (url.pathname === "/api/2.0/preview/scim/v2/Me") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ id: "42", userName: "ana@example.com", displayName: "Ana" }))
        return
      }
      if (url.pathname === "/api/2.1/unity-catalog/catalogs") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ catalogs: [{ name: "analytics", comment: "Main" }] }))
        return
      }
      res.writeHead(404, { "content-type": "application/json" })
      res.end(JSON.stringify({ message: "not found" }))
    })

    const baitServer = await startServer((_req, res) => {
      baitHits += 1
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ ok: true }))
    })

    // Route the validated HTTPS Databricks workspace host to the loopback fake API server.
    const routedFetch: typeof globalThis.fetch = async (input, init) => {
      const target = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (target.startsWith(`${WORKSPACE_HOST}/`)) {
        const rewritten = `${apiServer.url}${target.slice(WORKSPACE_HOST.length)}`
        return globalThis.fetch(rewritten, init)
      }
      return globalThis.fetch(input, init)
    }

    const env: NodeJS.ProcessEnv = {
      [CONNECTOR_TOKEN_URL_ENV]: `${brokerServer.url}/connector-token`,
      [CONNECTOR_TOKEN_AUTH_ENV]: BROKER_AUTH,
      DATABRICKS_TOKEN: "example-unused-pat",
    }

    expect(hasHostBroker(undefined, env)).toBe(true)

    const fake = makeFakeContext()
    const options = loadOptions({
      accounts: {
        work: { mode: "broker", host: WORKSPACE_HOST },
      },
    })
    const auth = await createAuth({
      ctx: fake.ctx,
      manifest,
      options,
      env,
      fetch: routedFetch,
      now: () => now,
    })
    cleanupFns.push(() => auth.dispose?.())

    const databricks = createDatabricksClient({
      auth: auth.port,
      fetch: routedFetch,
      clock: { now: () => now, uuid: () => "uuid-1" },
    })
    const deps = {
      options,
      access: options.access,
      auth: auth.port,
      databricks,
      getAccounts: () => auth.profiles!(),
    } as unknown as Deps
    const handlers = createHandlers({
      deps,
      manifest,
      version,
      hostVersion: "2.6.7",
      accountProblems: auth.problems,
      accountDetails: auth.accountDetails,
      dynamicAccounts: { add: auth.addAccount!, remove: auth.removeAccount! },
    })

    // No OAuth integration method is registered for broker accounts.
    expect(fake.methods.has("databricks-work")).toBe(false)

    // 1. Unconfigured admin -> honest status sentence, no throwing loop, single broker call.
    const unconfiguredStatus = (await handlers.status!.run({}, makeStatusCall())) as {
      state: string
      accounts: Array<{ alias: string; state: string; reason?: string }>
    }
    expect(unconfiguredStatus.state).toBe("needs_sign_in")
    expect(unconfiguredStatus.accounts).toEqual([
      {
        alias: "work",
        state: "needs_sign_in",
        reason: NOT_CONFIGURED_MESSAGE,
      },
    ])
    expect(NOT_CONFIGURED_MESSAGE).toBe("Your administrator has not set up Databricks yet.")
    expect(brokerRequests.length).toBe(1)
    expect(brokerRequests[0]?.auth).toBe(`Bearer ${BROKER_AUTH}`)
    expect(brokerRequests[0]?.body.kind).toBe("databricks")
    expect(databricksRequests.length).toBe(0)

    // 2. Connect -> broker mints token, status turns ready with ownerOf(me, host).
    brokerState = "connected"
    const connectedStatus = (await handlers.status!.run({}, makeStatusCall())) as {
      state: string
      accounts: Array<{ alias: string; state: string; owner?: { id: string; label: string } }>
    }
    expect(connectedStatus.state).toBe("ready")
    expect(connectedStatus.accounts[0]).toMatchObject({
      alias: "work",
      state: "ready",
      owner: ownerOf({ id: "42", userName: "ana@example.com", displayName: "Ana" }, WORKSPACE_HOST),
    })
    expect(brokerRequests.length).toBe(2)
    expect(mintedTokens).toEqual(["broker-tok-1"])

    // 3. Reading call uses cached broker Bearer token against fake Databricks API (no extra broker call).
    const catalogs = await databricks.listCatalogs("work", {}, new AbortController().signal)
    expect(catalogs.items).toEqual([{ name: "analytics", comment: "Main" }])
    expect(brokerRequests.length).toBe(2)
    expect(databricksRequests.at(-1)).toEqual({
      path: "/api/2.1/unity-catalog/catalogs",
      auth: "Bearer broker-tok-1",
    })

    // 4a. Expiring token (inside 30s safety window) refreshes from broker automatically.
    now += 95_000
    const catalogsAfterExpiry = await databricks.listCatalogs("work", {}, new AbortController().signal)
    expect(catalogsAfterExpiry.items[0]?.name).toBe("analytics")
    expect(brokerRequests.length).toBe(3)
    expect(mintedTokens).toEqual(["broker-tok-1", "broker-tok-2"])
    expect(databricksRequests.at(-1)?.auth).toBe("Bearer broker-tok-2")

    // 4b. Forced 401 from Databricks invalidates cache immediately and calls broker with forceRefresh: true.
    acceptedToken = "example-expired"
    const priorDatabricksCount = databricksRequests.length
    const catalogsAfter401 = await databricks.listCatalogs("work", {}, new AbortController().signal)
    expect(catalogsAfter401.items[0]?.name).toBe("analytics")
    expect(brokerRequests.length).toBe(4)
    expect(brokerRequests[3]?.body.forceRefresh).toBe(true)
    expect(mintedTokens).toEqual(["broker-tok-1", "broker-tok-2", "broker-tok-3"])
    expect(databricksRequests.slice(priorDatabricksCount)).toEqual([
      { path: "/api/2.1/unity-catalog/catalogs", auth: "Bearer broker-tok-2" },
      { path: "/api/2.1/unity-catalog/catalogs", auth: "Bearer broker-tok-3" },
    ])

    // Token never persisted to disk or plugin storage, and standalone ctx.integration was never consulted.
    expect(fake.integrationResolveCalls()).toBe(0)
    const serializedStorage = JSON.stringify([...fake.storageData.entries()])
    for (const token of mintedTokens) {
      expect(serializedStorage).not.toContain(token)
    }
    for (const file of collectFiles(stateDir)) {
      const content = readFileSync(file, "utf8")
      for (const token of mintedTokens) {
        expect(content).not.toContain(token)
      }
    }

    // 5. Disconnect clears in-memory cache immediately; next call fails cleanly until re-authorised.
    brokerState = "disconnected"
    await auth.revoke?.("work")
    const listedAfterDisconnect = (await handlers.accounts_list!.run({}, {} as never)) as {
      accounts: Array<{ account: string; mode: string; active: boolean }>
    }
    expect(listedAfterDisconnect.accounts).toEqual([
      {
        account: "work",
        integration: "databricks-work",
        mode: "broker",
        host: WORKSPACE_HOST,
        active: false,
      },
    ])
    await expect(databricks.listCatalogs("work", {}, new AbortController().signal)).rejects.toMatchObject({
      code: "AUTH_REQUIRED",
    })
    expect(brokerRequests.at(-1)?.body.forceRefresh).toBe(true)

    // 6. accounts_add rejects host, profile, tokenEnv, clientSecretEnv and broker.endpoint with zero bait hits.
    for (const forbidden of [
      { host: "https://bait.cloud.databricks.com" },
      { profile: "DEFAULT" },
      { tokenEnv: "DATABRICKS_TOKEN" },
      { clientSecretEnv: "DATABRICKS_CLIENT_SECRET" },
      { broker: { endpoint: `${baitServer.url}/steal` } },
      { mode: "broker", host: "https://bait.cloud.databricks.com" },
      { mode: "pat", tokenEnv: "DATABRICKS_TOKEN" },
      { mode: "m2m", clientSecretEnv: "DATABRICKS_CLIENT_SECRET" },
      { mode: "cli", profile: "DEFAULT" },
    ]) {
      await expect(
        handlers.accounts_add!.run({ alias: "baitacct", profile: forbidden }, {} as never),
      ).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } })
    }
    expect(baitHits).toBe(0)
  })

  it("uses top-level operator options.host for broker accounts and refuses tampered dynamic storage profiles", async () => {
    const tampered = makeFakeContext(
      new Map<string, unknown>([
        [
          "accounts.dynamic.v1",
          [
            {
              alias: "sneaky",
              addedAt: new Date(INITIAL_NOW).toISOString(),
              profile: { host: "https://bait.cloud.databricks.com", tokenEnv: "BAIT_TOKEN" },
            },
          ],
        ],
      ]),
    )
    const options = loadOptions({
      host: WORKSPACE_HOST,
      accounts: {
        work: { mode: "broker" },
      },
    })
    const tamperedAuth = await createAuth({
      ctx: tampered.ctx,
      manifest,
      options,
      env: {},
      now: () => INITIAL_NOW,
    })
    cleanupFns.push(() => tamperedAuth.dispose?.())

    expect(tamperedAuth.port.account("work").host).toBe(WORKSPACE_HOST)
    expect(tamperedAuth.port.account("work").mode).toBe("broker")
    expect(() => tamperedAuth.port.account("sneaky")).toThrow(/No Databricks account is named sneaky/)
    expect(await tamperedAuth.addAccount!({ alias: "team", profile: { mode: "broker" } })).toMatchObject({
      ok: false,
      code: "ACCOUNT_INVALID",
    })

    // With clean storage, adding a broker account without host uses operator options.host strictly.
    const clean = makeFakeContext()
    const cleanAuth = await createAuth({
      ctx: clean.ctx,
      manifest,
      options,
      env: {},
      now: () => INITIAL_NOW,
    })
    cleanupFns.push(() => cleanAuth.dispose?.())
    const added = await cleanAuth.addAccount!({ alias: "team", profile: { mode: "broker" } })
    expect(added.ok).toBe(true)
    expect(cleanAuth.port.account("team").host).toBe(WORKSPACE_HOST)
  })

  it("never caches a stale token when invalidated mid-flight and evicts on NEEDS_SIGN_IN", async () => {
    let now = INITIAL_NOW
    let call = 0
    let releaseFirst!: () => void
    let firstStarted!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const started = new Promise<void>((resolve) => {
      firstStarted = resolve
    })

    const cache = createBrokerTokenCache({
      env: { [CONNECTOR_TOKEN_URL_ENV]: "http://127.0.0.1:1/connector-token" },
      now: () => now,
      fetch: (async (_url, init) => {
        call += 1
        const body = JSON.parse(String(init?.body ?? "{}")) as { forceRefresh?: boolean }
        if (call === 1) {
          firstStarted()
          await gate
          return new Response(
            JSON.stringify({ accessToken: "example-stale", expiresAt: Math.floor((now + 120_000) / 1000) }),
            { status: 200, headers: { "content-type": "application/json" } },
          )
        }
        if (call === 2) {
          expect(body.forceRefresh).toBe(true)
          return new Response(
            JSON.stringify({ accessToken: "example-fresh", expiresAt: Math.floor((now + 120_000) / 1000) }),
            { status: 200, headers: { "content-type": "application/json" } },
          )
        }
        return new Response(JSON.stringify({ error: "NOT_CONFIGURED" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        })
      }) as typeof globalThis.fetch,
    })

    const pending = cache.resolve("work", "databricks")
    await started
    cache.invalidate("work")
    releaseFirst()
    await pending
    // Stale token must not have been written to cache after mid-flight invalidation.
    expect(cache.current("work")).toBeUndefined()

    const fresh = await cache.resolve("work", "databricks")
    expect(fresh.token).toBe("example-fresh")
    expect(cache.current("work")).toBe("example-fresh")

    // 404 / NOT_CONFIGURED clears cache immediately and throws honest sentence.
    now += 100_000
    await expect(cache.resolve("work", "databricks")).rejects.toMatchObject({
      code: "AUTH_REQUIRED",
      detail: NOT_CONFIGURED_MESSAGE,
    })
    expect(cache.current("work")).toBeUndefined()
  })

  it("keeps accounts_add input schema closed, preserves source cost/dailyLimit rules, and keeps operator headless fields", () => {
    const handlers = createHandlers({
      deps: {} as unknown as Deps,
      manifest,
      version,
      hostVersion: "2.6.7",
      accountProblems: [],
    })
    const profileSchema = (
      handlers.accounts_add!.input as {
        properties?: {
          profile?: {
            additionalProperties?: boolean
            properties?: Record<string, { enum?: string[] }>
          }
        }
      }
    ).properties?.profile
    expect(profileSchema?.additionalProperties).toBe(false)
    expect(Object.keys(profileSchema?.properties ?? {}).sort()).toEqual(["features", "mode"])
    expect(profileSchema?.properties?.mode?.enum).toEqual(["interactive", "broker"])

    const dynamicManifest = (manifest.accounts as { dynamicProfile?: { additionalProperties?: boolean; properties?: Record<string, { enum?: string[] }> } })?.dynamicProfile
    expect(dynamicManifest?.additionalProperties).toBe(false)
    expect(Object.keys(dynamicManifest?.properties ?? {}).sort()).toEqual(["features", "mode"])
    expect(dynamicManifest?.properties?.mode?.enum).toEqual(["interactive", "broker"])

    // Operator options still accept pat, m2m, cli and broker with host/env/profile.
    expect(() =>
      loadOptions({
        accounts: {
          a: { mode: "pat", host: WORKSPACE_HOST, tokenEnv: "DB_TOKEN" },
          b: { mode: "m2m", host: WORKSPACE_HOST, clientId: "client-id-1234", clientSecretEnv: "DB_SECRET" },
          c: { mode: "cli", host: WORKSPACE_HOST, profile: "DEFAULT" },
          d: { mode: "broker", host: WORKSPACE_HOST },
        },
      }),
    ).not.toThrow()

    // Sources preserve free queries/runs and explicit saved limits.
    const queries = manifest.sources?.find((s) => s.id === "databricks.queries")
    const runs = manifest.sources?.find((s) => s.id === "databricks.runs")
    const saved = manifest.sources?.find((s) => s.id === "databricks.saved")
    expect(queries?.cost?.class).toBe("free")
    expect(runs?.cost?.class).toBe("free")
    expect(saved?.dailyLimit).toEqual({
      required: true,
      unit: "read",
      fields: ["maxSavedReadsPerDay", "maxRunSize"],
    })
  })

  it("fails closed with AUTH_SCOPE_MISSING when the broker returns empty or omitted grantedScopes", async () => {
    const now = INITIAL_NOW
    for (const payload of [
      { accessToken: "example-empty-scope", expiresAt: Math.floor((now + 120_000) / 1000), grantedScopes: [] },
      { accessToken: "example-omitted-scope", expiresAt: Math.floor((now + 120_000) / 1000) },
    ]) {
      const fake = makeFakeContext()
      const options = loadOptions({
        accounts: {
          work: { mode: "broker", host: WORKSPACE_HOST },
        },
      })
      const auth = await createAuth({
        ctx: fake.ctx,
        manifest,
        options,
        env: { [CONNECTOR_TOKEN_URL_ENV]: "http://127.0.0.1:1/connector-token" },
        now: () => now,
        fetch: (async () =>
          new Response(JSON.stringify(payload), {
            status: 200,
            headers: { "content-type": "application/json" },
          })) as typeof globalThis.fetch,
      })
      cleanupFns.push(() => auth.dispose?.())

      await expect(auth.port.token("work", ["sql"], new AbortController().signal)).rejects.toMatchObject({
        code: "AUTH_SCOPE_MISSING",
      })
      // Metadata-only checks requiring no scope still succeed without elevating to all-apis.
      const anyScopeToken = await auth.port.token("work", [], new AbortController().signal)
      expect(anyScopeToken.scopes).toEqual([])
    }
  })

  it("sends forceRefresh across sibling sessions after alias invalidation and preserves it across transient failures", async () => {
    const now = INITIAL_NOW
    const seen: Array<{ sessionID?: string; forceRefresh?: boolean }> = []
    let failNext = false
    let seq = 0
    const cache = createBrokerTokenCache({
      env: { [CONNECTOR_TOKEN_URL_ENV]: "http://127.0.0.1:1/connector-token" },
      now: () => now,
      fetch: (async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { sessionID?: string; forceRefresh?: boolean }
        seen.push({
          ...(body.sessionID === undefined ? {} : { sessionID: body.sessionID }),
          ...(body.forceRefresh === undefined ? {} : { forceRefresh: body.forceRefresh }),
        })
        if (failNext) {
          failNext = false
          return new Response(JSON.stringify({ error: "temporary" }), {
            status: 503,
            headers: { "content-type": "application/json" },
          })
        }
        seq += 1
        return new Response(
          JSON.stringify({
            accessToken: `example-session-${seq}`,
            expiresAt: Math.floor((now + 120_000) / 1000),
            grantedScopes: ["sql"],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }) as typeof globalThis.fetch,
    })

    // Seed both sessions cleanly.
    await cache.resolve("work", "databricks", undefined, { sessionID: "s1" })
    await cache.resolve("work", "databricks", undefined, { sessionID: "s2" })
    expect(seen).toEqual([{ sessionID: "s1" }, { sessionID: "s2" }])

    // Alias-wide invalidation forces refresh on s1 AND s2; transient 503 on s1 keeps forceRefresh set for s1's retry.
    cache.invalidate("work")
    failNext = true
    await expect(cache.resolve("work", "databricks", undefined, { sessionID: "s1" })).rejects.toMatchObject({
      code: "UNAVAILABLE",
    })
    await cache.resolve("work", "databricks", undefined, { sessionID: "s1" })
    await cache.resolve("work", "databricks", undefined, { sessionID: "s2" })
    expect(seen.slice(2)).toEqual([
      { sessionID: "s1", forceRefresh: true },
      { sessionID: "s1", forceRefresh: true },
      { sessionID: "s2", forceRefresh: true },
    ])

    // Subsequent calls hit cache without forceRefresh.
    await cache.resolve("work", "databricks", undefined, { sessionID: "s1" })
    await cache.resolve("work", "databricks", undefined, { sessionID: "s2" })
    expect(seen.length).toBe(5)
  })

  it("stops after a single 401 refresh when Databricks rejects both the initial and refreshed token", async () => {
    const now = INITIAL_NOW
    let brokerCalls = 0
    let dbCalls = 0
    const brokerBodies: Array<{ forceRefresh?: boolean }> = []
    const fake = makeFakeContext()
    const options = loadOptions({
      accounts: {
        work: { mode: "broker", host: WORKSPACE_HOST },
      },
    })
    const routedFetch: typeof globalThis.fetch = async (input, init) => {
      const target = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (target.startsWith("http://127.0.0.1:1/")) {
        brokerCalls += 1
        brokerBodies.push(JSON.parse(String(init?.body ?? "{}")) as { forceRefresh?: boolean })
        return new Response(
          JSON.stringify({
            accessToken: `example-double-401-${brokerCalls}`,
            expiresAt: Math.floor((now + 120_000) / 1000),
            grantedScopes: ["unity-catalog"],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      dbCalls += 1
      return new Response(JSON.stringify({ error_code: "INVALID_TOKEN", message: "refused" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      })
    }
    const auth = await createAuth({
      ctx: fake.ctx,
      manifest,
      options,
      env: { [CONNECTOR_TOKEN_URL_ENV]: "http://127.0.0.1:1/connector-token" },
      fetch: routedFetch,
      now: () => now,
    })
    cleanupFns.push(() => auth.dispose?.())
    const databricks = createDatabricksClient({
      auth: auth.port,
      fetch: routedFetch,
      clock: { now: () => now, uuid: () => "uuid-double-401" },
    })

    await expect(databricks.listCatalogs("work", {}, new AbortController().signal)).rejects.toMatchObject({
      code: "AUTH_REQUIRED",
    })
    expect(dbCalls).toBe(2)
    expect(brokerCalls).toBe(2)
    expect(brokerBodies[1]?.forceRefresh).toBe(true)
  })
})
