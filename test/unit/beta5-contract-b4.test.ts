import { describe, expect, it } from "vitest"
import { createQuietSurface, hasConnectedAccount } from "@we-the-rebel-alliance/plugin-contract/accounts"
import { createAuth } from "../../src/accounts.js"
import { signInMetadata } from "../../src/auth/credential.js"
import type { AuthContext, HostConnection, HostCredential, MethodRegistration } from "../../src/auth/types.js"
import { DatabricksError } from "../../src/domain/errors.js"
import { createHandlers } from "../../src/handlers/index.js"
import type { Deps } from "../../src/handlers/deps.js"
import { accountOf } from "../../src/handlers/reads/context.js"
import { bindingOf, decodeState, encodeState } from "../../src/handlers/sources/cursor.js"
import { sourceError, sourceErrorOf } from "../../src/handlers/sources/errors.js"
import { manifest, version } from "../../src/manifest.js"
import { loadOptions } from "../../src/options.js"
import { fenceRefusal } from "../../src/provider/guards/fence.js"
import { inlineRefusal } from "../../src/provider/guards/inline.js"

const NOW = 1_700_000_000_000

const credFor = (host: string, access: string, refresh: string, generation = 100): HostCredential => ({
  type: "oauth",
  methodID: "databricks",
  access,
  refresh,
  expires: NOW + 3_600_000,
  metadata: signInMetadata({
    host,
    clientId: "dbc-app-client-1234",
    scopes: "fine",
    requestedScopes: ["sql"],
    grantedScopes: ["sql"],
    generation,
  }),
})

function makeFakeContext(initialConnections: ReadonlyArray<readonly [string, HostConnection, HostCredential]> = []) {
  const integrations = new Map<string, { id: string; name: string }>()
  const methods = new Map<string, MethodRegistration>()
  const connections = new Map<string, { conn: HostConnection; cred: HostCredential }>(
    initialConnections.map(([id, conn, cred]) => [id, { conn, cred }]),
  )
  const storageData = new Map<string, unknown>()
  let reloadCount = 0

  const ctx: AuthContext = {
    mcp: { transform: async () => ({ dispose: async () => undefined }) },
    storage: {
      get: async (key) => storageData.get(key),
      set: async (key, value) => void storageData.set(key, value),
    },
    integration: {
      reload: async () => {
        reloadCount += 1
      },
      transform: async (callback) => {
        callback({
          list: () => [...integrations.values()],
          get: (id) => integrations.get(id),
          update: (id, update) => {
            const entry = integrations.get(id) ?? { id, name: "" }
            update(entry)
            integrations.set(id, entry)
          },
          method: {
            update: (registration) => {
              methods.set(registration.integrationID, registration)
            },
          },
        })
        return { dispose: async () => undefined }
      },
      connection: {
        active: async (integrationID) => connections.get(integrationID)?.conn,
        resolve: async (connection) => {
          for (const entry of connections.values()) {
            if (entry.conn.id === connection.id) return entry.cred
          }
          return undefined
        },
      },
    },
  }

  return { ctx, integrations, methods, connections, storageData, reloads: () => reloadCount }
}

describe("options.oauth validation (no CIMD forwarding)", () => {
  it("accepts valid redirectUri with optional HTTPS clientId and rejects secrets, ports, non-HTTPS and unknown keys", () => {
    expect(loadOptions({ oauth: { redirectUri: "https://app.example/connected" } }).oauth).toEqual({
      redirectUri: "https://app.example/connected",
    })
    expect(
      loadOptions({ oauth: { redirectUri: "https://app.example/connected", clientId: "https://app.example/oauth/client.json" } }).oauth,
    ).toEqual({
      redirectUri: "https://app.example/connected",
      clientId: "https://app.example/oauth/client.json",
    })
    expect(() => loadOptions({ oauth: { redirectUri: "https://app.example/connected", clientSecret: "secret" } })).toThrow(/OPTIONS_INVALID/)
    expect(() => loadOptions({ oauth: { redirectUri: "https://app.example/connected", client_secret: "secret" } })).toThrow(/OPTIONS_INVALID/)
    expect(() => loadOptions({ oauth: { redirectUri: "https://app.example/connected", callbackPort: 4321 } })).toThrow(/OPTIONS_INVALID/)
    expect(() => loadOptions({ oauth: { redirectUri: "https://app.example:8443/connected" } })).toThrow(/OPTIONS_INVALID/)
    expect(() => loadOptions({ oauth: { redirectUri: "http://app.example/connected" } })).toThrow(/OPTIONS_INVALID/)
    expect(() => loadOptions({ oauth: { redirectUri: "https://app.example/connected", extra: true } })).toThrow(/OPTIONS_INVALID/)
  })

  it("does not forward options.oauth.clientId to Databricks workspace OAuth endpoints", async () => {
    const fake = makeFakeContext()
    const options = loadOptions({
      accounts: {
        work: { host: "https://dbc-work.cloud.databricks.com", clientId: "dbc-app-client-1234" },
      },
      oauth: {
        redirectUri: "https://app.example/connected",
        clientId: "https://app.example/oauth/client.json",
      },
    })
    const auth = await createAuth({
      ctx: fake.ctx,
      manifest,
      options,
      now: () => NOW,
      timeoutMs: 500,
      authorizeEndpoint: "https://dbc-work.cloud.databricks.com/oidc/v1/authorize",
      tokenEndpoint: "https://dbc-work.cloud.databricks.com/oidc/v1/token",
    })
    try {
      const reg = fake.methods.get("databricks-work")
      expect(reg).toBeDefined()
      const flow = await reg!.authorize({
        host: "https://dbc-work.cloud.databricks.com",
        clientId: "dbc-app-client-1234",
        scopes: "fine",
        redirect: "http://127.0.0.1:0/callback",
      })
      const url = new URL(flow.url)
      expect(url.searchParams.get("client_id")).toBe("dbc-app-client-1234")
      expect(url.searchParams.get("client_id")).not.toContain("app.example/oauth/client.json")
      await flow.callback.catch(() => undefined)
    } finally {
      await auth.dispose?.()
    }
  })

  it("ignores OAUTH_* environment variables", () => {
    const redirectKey = ["OAUTH", "REDIRECT", "URI"].join("_")
    const clientKey = ["OAUTH", "CLIENT", "SECRET"].join("_")
    const prevRedirect = process.env[redirectKey]
    const prevSecret = process.env[clientKey]
    process.env[redirectKey] = "http://insecure.example/cb"
    process.env[clientKey] = "unused-placeholder"
    try {
      const parsed = loadOptions({})
      expect(parsed.oauth).toBeUndefined()
    } finally {
      if (prevRedirect === undefined) delete process.env[redirectKey]
      else process.env[redirectKey] = prevRedirect
      if (prevSecret === undefined) delete process.env[clientKey]
      else process.env[clientKey] = prevSecret
    }
  })
})

describe("dynamic accounts (accounts_add / accounts_remove) and sibling isolation", () => {
  it("adds, lists, enforces fences/inline, requires account with 2 accounts, refuses bad inputs, and removes cleanly", async () => {
    const fake = makeFakeContext([
      ["databricks-work", { type: "credential", id: "cred_work", label: "Work" }, credFor("https://dbc-work.cloud.databricks.com", "tok-work", "ref-work")],
    ])
    const options = loadOptions({
      accounts: {
        work: { host: "https://dbc-work.cloud.databricks.com" },
      },
    })
    const auth = await createAuth({ ctx: fake.ctx, manifest, options, now: () => NOW })
    try {
      const deps = {
        options,
        auth: auth.port,
        getAccounts: () => auth.profiles!(),
      } as unknown as Deps
      let changeCount = 0
      const handlers = createHandlers({
        deps,
        manifest,
        version,
        hostVersion: "2.6.7",
        accountProblems: auth.problems,
        accountDetails: auth.accountDetails,
        dynamicAccounts: { add: auth.addAccount!, remove: auth.removeAccount! },
        onAccountsChanged: async () => {
          changeCount += 1
        },
      })

      // Sole static account resolves when omitted.
      expect(accountOf({}, deps)).toBe("work")

      // Add a dynamic account using only the closed dynamicProfile fields (`mode`, `features`).
      const added = (await handlers.accounts_add!.run(
        {
          alias: "a0123456789ab",
          profile: {
            mode: "interactive",
            features: [],
          },
          label: "Dynamic workspace",
          ownerId: "databricks:42",
        },
        {} as never,
      )) as { alias: string; name: string; addedAt: string; label?: string; ownerId?: string; problems: string[] }
      expect(added.alias).toBe("a0123456789ab")
      expect(added.name).toBe("databricks-a0123456789ab")
      expect(added.label).toBe("Dynamic workspace")
      expect(added.ownerId).toBe("databricks:42")
      expect(changeCount).toBe(1)
      expect(fake.reloads()).toBeGreaterThanOrEqual(2)

      // Stored under accounts.dynamic.v1.
      const stored = fake.storageData.get("accounts.dynamic.v1") as unknown[]
      expect(Array.isArray(stored)).toBe(true)
      expect(stored.length).toBe(1)

      // Now 1 static + 1 dynamic -> omitting account must fail.
      expect(() => accountOf({}, deps)).toThrow(/2 Databricks accounts/)

      // Dynamic account resolves cleanly once its sign-in supplies a workspace host; static fence/inline helpers still refuse configured rules.
      fake.connections.set("databricks-a0123456789ab", {
        conn: { type: "credential", id: "cred_dyn", label: "Dyn" },
        cred: credFor("https://dbc-dyn.cloud.databricks.com", "tok-dyn", "ref-dyn"),
      })
      const signal = new AbortController().signal
      expect((await auth.port.token("work", ["sql"], signal)).accessToken).toBe("tok-work")
      expect((await auth.port.token("a0123456789ab", ["sql"], signal)).accessToken).toBe("tok-dyn")

      const dynInfo = auth.port.account("a0123456789ab")
      expect(dynInfo.mode).toBe("interactive")
      expect(fenceRefusal(options, dynInfo.alias, ["secret.s.t"], { deny: ["secret.*.*"] })?.code).toBe("FENCED")
      expect(inlineRefusal({ options, account: dynInfo.alias, tool: "query", tables: ["pii.s.t"], inline: { deny: ["pii.*.*"] } })?.code).toBe("INLINE_WITHHELD")

      // Appears immediately in accounts_list.
      const listed = (await handlers.accounts_list!.run({}, {} as never)) as { accounts: { account: string }[] }
      expect(listed.accounts.map((entry) => entry.account)).toEqual(["work", "a0123456789ab"])

      // Duplicate, static, reserved and forbidden-profile adds are refused without touching sibling state.
      await expect(handlers.accounts_add!.run({ alias: "work" }, {} as never)).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } })
      await expect(handlers.accounts_add!.run({ alias: "a0123456789ab" }, {} as never)).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } })
      await expect(handlers.accounts_add!.run({ alias: "default" }, {} as never)).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } })
      for (const profile of [
        { mode: "pat", host: "https://dbc-x.cloud.databricks.com" },
        { host: "https://dbc-x.cloud.databricks.com" },
        { role: "12345" },
        { warehouse: "wh-1" },
        { catalog: "main" },
        { schema: "default" },
        { maxRunSize: "Small" },
        { maxSavedReadsPerDay: 10 },
        { scopes: "fine" },
        { fence: { deny: ["secret.*.*"] } },
        { inline: { deny: ["pii.*.*"] } },
        { tokenEnv: "DATABRICKS_TOKEN" },
        { clientSecretEnv: "DATABRICKS_CLIENT_SECRET" },
        { profile: "DEFAULT" },
        { broker: { endpoint: "http://127.0.0.1:9999/broker" } },
      ]) {
        await expect(handlers.accounts_add!.run({ alias: "b0123456789ab", profile }, {} as never)).rejects.toMatchObject({
          refusal: { code: "INPUT_INVALID" },
        })
      }

      // Static and unknown removes are refused.
      await expect(handlers.accounts_remove!.run({ alias: "work" }, {} as never)).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } })
      await expect(handlers.accounts_remove!.run({ alias: "missing" }, {} as never)).rejects.toMatchObject({ refusal: { code: "ACCOUNT_UNKNOWN" } })

      const removed = (await handlers.accounts_remove!.run({ alias: "a0123456789ab" }, {} as never)) as {
        alias: string
        name: string
        removed: boolean
        problems: string[]
      }
      expect(removed).toMatchObject({ alias: "a0123456789ab", name: "databricks-a0123456789ab", removed: true })
      expect(changeCount).toBe(2)

      // Sibling work account remains untouched and live.
      const storedSummaries = fake.storageData.get("sign-ins") as { accounts: Record<string, unknown> }
      expect(Object.keys(storedSummaries.accounts)).toEqual(["work"])
      expect((await auth.port.token("work", ["sql"], signal)).accessToken).toBe("tok-work")
      const listedAfter = (await handlers.accounts_list!.run({}, {} as never)) as { accounts: { account: string }[] }
      expect(listedAfter.accounts.map((entry) => entry.account)).toEqual(["work"])
    } finally {
      await auth.dispose?.()
    }
  })

  it("declares accounts_add and accounts_remove on the primary manifest with strict schemas", () => {
    const methods = manifest.methods as Record<string, { class: string; effect?: string; accounts: string }>
    expect(methods.accounts_add).toEqual({ class: "admin", effect: "ask", accounts: "none" })
    expect(methods.accounts_remove).toEqual({ class: "admin", effect: "ask", accounts: "none" })
    expect(Object.keys(methods).some((name) => name.includes("."))).toBe(false)
  })

  it("serializes concurrent removeAccount and addAccount so stale cleanup never revokes the new alias", async () => {
    const fake = makeFakeContext()
    const options = loadOptions({
      accounts: {
        work: { host: "https://dbc-work.cloud.databricks.com" },
      },
    })
    const events: string[] = []
    const summaryData = new Map<string, unknown>()
    let blockForget = false
    let notifyForgetStarted: (() => void) | undefined
    const forgetStarted = new Promise<void>((resolve) => {
      notifyForgetStarted = resolve
    })
    let releaseForget: (() => void) | undefined
    const forgetGate = new Promise<void>((resolve) => {
      releaseForget = resolve
    })

    const auth = await createAuth({
      ctx: fake.ctx,
      manifest,
      options,
      now: () => NOW,
      storage: {
        get: async (key) => summaryData.get(key),
        set: async (key, value) => {
          if (blockForget && key === "sign-ins") {
            notifyForgetStarted?.()
            await forgetGate
          }
          summaryData.set(key, value)
        },
      },
      onRevoke: (alias) => {
        events.push(`revoke:${alias}`)
      },
    })
    try {
      const alias = "dyn1"
      const initialAdd = await auth.addAccount!({
        alias,
        profile: { mode: "interactive" },
      })
      expect(initialAdd.ok).toBe(true)

      const signal = new AbortController().signal
      fake.connections.set("databricks-dyn1", {
        conn: { type: "credential", id: "cred_old", label: "Old" },
        cred: credFor("https://dbc-dyn-old.cloud.databricks.com", "tok-old", "ref-old", NOW),
      })
      expect((await auth.port.token(alias, ["sql"], signal)).accessToken).toBe("tok-old")

      blockForget = true
      const removePromise = auth.removeAccount!({ alias })
      await forgetStarted

      // Start re-adding the same alias while removeAccount is paused inside core.revoke().
      let addDone = false
      const addPromise = auth
        .addAccount!({
          alias,
          profile: { mode: "interactive", features: [] },
        })
        .then((result) => {
          if (result.ok) events.push(`add:${result.value.alias}`)
          addDone = true
          return result
        })

      // Flush microtasks: addAccount must wait behind removeAccount's queue slot.
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
      expect(addDone).toBe(false)
      expect(auth.profiles!().map((profile) => profile.alias)).toEqual(["work"])

      releaseForget!()
      const [removed, readded] = await Promise.all([removePromise, addPromise])
      expect(removed.ok).toBe(true)
      expect(readded.ok).toBe(true)
      expect(events).toEqual(["revoke:dyn1", "add:dyn1"])

      // The re-added alias must remain usable with its new credential and profile.
      fake.connections.set("databricks-dyn1", {
        conn: { type: "credential", id: "cred_new", label: "New" },
        cred: credFor("https://dbc-dyn-new.cloud.databricks.com", "tok-new", "ref-new", NOW + 1),
      })
      expect((await auth.port.token(alias, ["sql"], signal)).accessToken).toBe("tok-new")
      expect(auth.port.account(alias).host).toBe("https://dbc-dyn-new.cloud.databricks.com")
      // No additional revoke beyond removeAccount's cleanup before add, plus remember()'s probe-record reset on the new sign-in.
      expect(events.slice(0, 2)).toEqual(["revoke:dyn1", "add:dyn1"])
      expect(events).toEqual(["revoke:dyn1", "add:dyn1", "revoke:dyn1"])
    } finally {
      releaseForget?.()
      await auth.dispose?.()
    }
  })

  it("drops stale in-flight checkAlias results after removeAccount and re-add", async () => {
    const alias = "dyn2"
    const integrationID = `databricks-${alias}`
    const fake = makeFakeContext([
      [
        integrationID,
        { type: "credential", id: "cred_stale", label: "Stale" },
        credFor("https://dbc-dyn-old.cloud.databricks.com", "tok-old", "ref-old", NOW),
      ],
    ])

    let activeCalls = 0
    let notifyFirstActive: (() => void) | undefined
    const firstActiveStarted = new Promise<void>((resolve) => {
      notifyFirstActive = resolve
    })
    let releaseFirstActive: ((conn: HostConnection | undefined) => void) | undefined
    const firstActiveResult = new Promise<HostConnection | undefined>((resolve) => {
      releaseFirstActive = resolve
    })

    const pendingWaiters: Array<() => void> = []
    let waiterCount = 0
    const queuedEvents: string[] = []
    let closed = false
    const waitForNextPull = (target: number) =>
      new Promise<void>((resolve) => {
        const check = () => {
          if (waiterCount >= target) resolve()
          else queueMicrotask(check)
        }
        check()
      })

    const baseActive = fake.ctx.integration.connection.active
    const ctx: AuthContext = {
      ...fake.ctx,
      integration: {
        ...fake.ctx.integration,
        connection: {
          ...fake.ctx.integration.connection,
          active: async (id) => {
            if (id === integrationID) {
              activeCalls += 1
              if (activeCalls === 1) {
                notifyFirstActive?.()
                return firstActiveResult
              }
            }
            return baseActive(id)
          },
        },
      },
      event: {
        subscribe: async function* ({ signal }) {
          while (!closed && !signal?.aborted) {
            if (queuedEvents.length > 0) {
              yield { type: queuedEvents.shift()! }
              continue
            }
            waiterCount += 1
            await new Promise<void>((resolve) => {
              pendingWaiters.push(resolve)
              signal?.addEventListener("abort", () => resolve(), { once: true })
            })
          }
        },
      },
    }

    const options = loadOptions({
      accounts: {
        work: { host: "https://dbc-work.cloud.databricks.com" },
      },
    })
    const revokeCalls: string[] = []
    const auth = await createAuth({
      ctx,
      manifest,
      options,
      now: () => NOW,
      deferSync: true,
      onRevoke: (revokedAlias) => {
        revokeCalls.push(revokedAlias)
      },
    })
    try {
      // Seed the dynamic alias in storage before sync so startWatcher checks it immediately.
      fake.storageData.set("accounts.dynamic.v1", [
        {
          alias,
          addedAt: new Date(NOW).toISOString(),
          profile: { mode: "interactive" },
        },
      ])

      await auth.sync!()
      await firstActiveStarted

      // While the first checkAlias(dyn2) call is pending, remove and re-add dyn2.
      expect((await auth.removeAccount!({ alias })).ok).toBe(true)
      expect(revokeCalls).toEqual([alias])
      expect((await auth.addAccount!({ alias, profile: { mode: "interactive", features: [] } })).ok).toBe(true)

      // Set up the new credential and read it before releasing the stale checkAlias result.
      fake.connections.set(integrationID, {
        conn: { type: "credential", id: "cred_new", label: "New" },
        cred: credFor("https://dbc-dyn-new.cloud.databricks.com", "tok-new", "ref-new", NOW + 1),
      })
      const signal = new AbortController().signal
      expect((await auth.port.token(alias, ["sql"], signal)).accessToken).toBe("tok-new")
      const revokesBeforeStaleRelease = [...revokeCalls]

      // Release the stale active() result from before remove+add; it must be ignored.
      releaseFirstActive!({ type: "credential", id: "cred_stale", label: "Stale" })
      await waitForNextPull(1)

      // Trigger a fresh watcher check seeing cred_new. If cred_stale had been inserted into
      // lastConnections, this check would fire a spurious revoke on dyn2.
      queuedEvents.push("credential.updated")
      pendingWaiters.shift()?.()
      await waitForNextPull(2)

      expect(activeCalls).toBe(3)
      expect(revokeCalls).toEqual(revokesBeforeStaleRelease)
      expect((await auth.port.token(alias, ["sql"], signal)).accessToken).toBe("tok-new")

      // A genuine credential switch after cred_new is recorded still revokes dyn2.
      fake.connections.set(integrationID, {
        conn: { type: "credential", id: "cred_other", label: "Other" },
        cred: credFor("https://dbc-dyn-new.cloud.databricks.com", "tok-other", "ref-other", NOW + 2),
      })
      queuedEvents.push("credential.switched")
      pendingWaiters.shift()?.()
      await waitForNextPull(3)
      expect(revokeCalls.length).toBe(revokesBeforeStaleRelease.length + 1)
    } finally {
      closed = true
      releaseFirstActive?.(undefined)
      for (const resolve of pendingWaiters.splice(0)) resolve()
      await auth.dispose?.()
    }
  })
})

describe("cursor ownerSwap and cross-account refusal", () => {
  it("refuses cursors across accounts and after an owner swap", () => {
    const workBinding = bindingOf("queries", "work", undefined, {
      host: "https://dbc-1.cloud.databricks.com",
      ownerId: "databricks:42",
      userId: "42",
    })
    const cursor = encodeState(workBinding, { e: 100, l: 90 })
    expect(decodeState(workBinding, cursor)).toMatchObject({ ok: true })

    const siblingBinding = bindingOf("queries", "personal", undefined, {
      host: "https://dbc-1.cloud.databricks.com",
      ownerId: "databricks:42",
      userId: "42",
    })
    expect(decodeState(siblingBinding, cursor)).toMatchObject({ ok: false, code: "CURSOR_INVALID" })

    const swappedBinding = bindingOf("queries", "work", undefined, {
      host: "https://dbc-1.cloud.databricks.com",
      ownerId: "databricks:99",
      userId: "99",
    })
    expect(decodeState(swappedBinding, cursor)).toMatchObject({ ok: false, code: "CURSOR_INVALID" })
  })
})

describe("retryAfterSec preservation", () => {
  it("preserves retryAfterSec across SourceError and handler refusal", async () => {
    const converted = sourceErrorOf(new DatabricksError("RATE_LIMITED", "Rate limited.", "Wait.", undefined, { retryAfterSec: 42 }))
    expect(converted.code).toBe("RATE_LIMITED")
    expect(converted.retryAfterSec).toBe(42)

    const deps = {
      options: loadOptions({ accounts: { work: { host: "https://dbc-work.cloud.databricks.com" } } }),
      auth: {
        account: () => ({ alias: "work", mode: "pat", host: "https://dbc-work.cloud.databricks.com", cloud: "aws", features: [], enforcement: "identity" }),
        accounts: () => [],
        token: async () => ({ accessToken: "x", expiresAt: 0, scopes: [], host: "https://dbc-work.cloud.databricks.com" }),
      },
      databricks: {
        listCatalogs: async () => {
          throw new DatabricksError("RATE_LIMITED", "Slow down.", "Retry shortly.", undefined, { retryAfterSec: 17 })
        },
      },
    } as unknown as Deps

    const handlers = createHandlers({ deps, manifest, version, hostVersion: "2.6.7", accountProblems: [] })
    await expect(
      handlers.catalog!.run(
        {},
        {
          sessionID: "s",
          agent: "a",
          messageID: "m",
          id: "c",
          signal: new AbortController().signal,
          account: "work",
          bus: { emit: async () => undefined },
        } as never,
      ),
    ).rejects.toMatchObject({
      refusal: { code: "RATE_LIMITED", retryAfterSec: 17 },
    })

    expect(sourceError("RATE_LIMITED", "Slow down.", "Retry.", { retryAfterSec: 9 }).retryAfterSec).toBe(9)
  })
})

describe("quiet skill surface gating", () => {
  it("keeps skills unregistered while disconnected, registers on connect, and disposes on disconnect", async () => {
    let registrations = 0
    let disposals = 0
    const surface = await createQuietSurface({
      connected: hasConnectedAccount([{ state: "needs_sign_in" }]),
      register: async () => {
        registrations += 1
        return () => {
          disposals += 1
        }
      },
    })
    expect(surface.active).toBe(false)
    expect(registrations).toBe(0)

    await surface.setConnected(hasConnectedAccount([{ state: "ready" }]))
    expect(surface.active).toBe(true)
    expect(registrations).toBe(1)

    await surface.setConnected(hasConnectedAccount([{ state: "needs_sign_in" }]))
    expect(surface.active).toBe(false)
    expect(disposals).toBe(1)

    await surface.setConnected(true)
    expect(surface.active).toBe(true)
    expect(registrations).toBe(2)

    await surface.dispose()
    expect(surface.active).toBe(false)
    expect(disposals).toBe(2)
  })
})
