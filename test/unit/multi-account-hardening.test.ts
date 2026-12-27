import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { encodeBoundCursor } from "@we-the-rebel-alliance/plugin-contract/cursor"
import { accountSettings, settingsOf } from "../../src/auth/accounts.js"
import { readSignIn, signInMetadata } from "../../src/auth/credential.js"
import { cliToken, m2mToken, tokenCache } from "../../src/auth/headless.js"
import { AuthCore, createAuth } from "../../src/auth/index.js"
import { manifest } from "../../src/manifest.js"
import type { AuthContext, MethodRegistration } from "../../src/auth/types.js"
import { authorizeDatabricks } from "../../src/auth/oauth.js"
import { refreshKey, refreshSignIn, refreshState } from "../../src/auth/refresh.js"
import { SIGN_INS_KEY, SignInSummaries } from "../../src/auth/store.js"
import type { HostCredential } from "../../src/auth/types.js"
import type { Deps } from "../../src/handlers/deps.js"
import { accountOf } from "../../src/handlers/reads/context.js"
import { bindingOf, decodeState, encodeState } from "../../src/handlers/sources/cursor.js"
import { sourceAccountOf } from "../../src/handlers/sources/errors.js"
import { eventsPage } from "../../src/handlers/sources/events.js"
import { eventsList } from "../../src/handlers/sources/index.js"
import probe from "../../src/handlers/sources/probe.js"
import { fileRecords, memoryRecords, recordsOf, useRecords } from "../../src/handlers/sources/records.js"
import { savedList } from "../../src/handlers/sources/saved.js"
import { loadOptions } from "../../src/options.js"
import type { DatabricksPort, HistoryQuery, TableInfo } from "../../src/ports.js"
import { summaryUserId } from "../../src/auth/host.js"
import { addressOf } from "../../src/handlers/sources/owner.js"
import { resolveRead } from "../../src/provider/guards/dependencies.js"
import { sessionPath } from "../../src/provider/guards/path.js"
import { createLedger } from "../../src/provider/ledger.js"
import { analyzeRead } from "../../src/provider/sql/analyze.js"

const HOST_A = "https://dbc-alpha.cloud.databricks.com"
const HOST_B = "https://dbc-beta.cloud.databricks.com"
const NOW = Date.UTC(2026, 11, 27, 12, 0, 0)
const END = NOW - 60 * 60_000
const SIGNAL = new AbortController().signal

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

const multiOptions = () =>
  loadOptions({
    accounts: {
      work: { host: HOST_A },
      personal: { host: HOST_B },
    },
  })

const singleOptions = () =>
  loadOptions({
    accounts: {
      work: { host: HOST_A },
    },
  })

const emptyOptions = () => loadOptions({})

const baseCall = { sessionID: "s", agent: "a", messageID: "m", id: "c", signal: SIGNAL, account: "work" }

describe("multi-account selection without hardcoded default", () => {
  it("returns empty settings when unconfigured and refuses ambiguous omitted aliases", () => {
    expect(accountSettings(emptyOptions())).toEqual([])
    expect(settingsOf(emptyOptions(), undefined)).toBeUndefined()
    expect(settingsOf(multiOptions(), undefined)).toBeUndefined()
    expect(settingsOf(singleOptions(), undefined)?.alias).toBe("work")
  })

  it("refuses omitted account in accountOf and sourceAccountOf when zero or multiple accounts are configured", () => {
    expect(accountOf({}, { options: singleOptions() } as Deps)).toBe("work")
    expect(() => accountOf({}, { options: multiOptions() } as Deps)).toThrow(/Pass account, one of: work, personal/)
    expect(() => accountOf({}, { options: emptyOptions() } as Deps)).toThrow(/No Databricks account is configured/)

    expect(sourceAccountOf(singleOptions().accounts, undefined)).toBe("work")
    try {
      sourceAccountOf(multiOptions().accounts, undefined)
      expect.unreachable("expected ACCOUNT_REQUIRED")
    } catch (error) {
      expect(error).toMatchObject({ code: "ACCOUNT_REQUIRED" })
    }
    try {
      sourceAccountOf(emptyOptions().accounts, undefined)
      expect.unreachable("expected ACCOUNT_MISMATCH")
    } catch (error) {
      expect(error).toMatchObject({ code: "ACCOUNT_MISMATCH" })
    }
  })

  it("refuses omitted account across eventsList, probe, savedList and AuthCore.account", async () => {
    const multiDeps = { options: multiOptions() } as unknown as Deps
    await expect(eventsList({ source: "queries" } as never, baseCall, multiDeps)).rejects.toMatchObject({ code: "ACCOUNT_REQUIRED" })
    await expect(savedList(multiDeps, {}, baseCall)).rejects.toMatchObject({ code: "ACCOUNT_REQUIRED" })
    await expect(probe({ source: "queries" } as never, baseCall, multiDeps)).rejects.toMatchObject({ refusal: { code: "ACCOUNT_REQUIRED" } })

    const core = new AuthCore({
      options: multiOptions(),
      credentials: { read: async () => undefined },
      summaries: new SignInSummaries(undefined),
      env: {},
      now: () => NOW,
      fetch: globalThis.fetch,
    })
    expect(() => core.account(undefined)).toThrow(/2 Databricks accounts are configured/)
  })

  it("renders sign-in instructions uniformly across aliases without omitting default", async () => {
    const auth = await authorizeDatabricks({
      alias: "default",
      host: HOST_A,
      clientId: "client-id-1234",
      scopes: ["sql", "offline_access"],
      choice: "fine",
      redirect: { uri: "http://localhost:8765/callback", port: 8765, paths: ["/callback"] },
      fetch: globalThis.fetch,
      now: () => NOW,
      timeoutMs: 30_000,
    })
    expect(auth.instructions).toContain("Databricks (default)")
  })
})

describe("cursor binding to workspace host and owner identity", () => {
  it("invalidates a cursor when host, ownerId, or embedded digest changes", () => {
    const original = bindingOf("queries", "work", undefined, { host: HOST_A, ownerId: "mailto:ana@example.com\u000042" })
    const cursor = encodeState(original, { e: END, l: END })
    expect(decodeState(original, cursor).ok).toBe(true)

    const otherHost = bindingOf("queries", "work", undefined, { host: HOST_B, ownerId: "mailto:ana@example.com\u000042" })
    expect(decodeState(otherHost, cursor)).toMatchObject({ ok: false, code: "CURSOR_INVALID" })

    const otherEmail = bindingOf("queries", "work", undefined, { host: HOST_A, ownerId: "mailto:bob@example.com\u000042" })
    expect(decodeState(otherEmail, cursor)).toMatchObject({ ok: false, code: "CURSOR_INVALID" })

    const otherUserId = bindingOf("queries", "work", undefined, { host: HOST_A, ownerId: "mailto:ana@example.com\u000099" })
    expect(decodeState(otherUserId, cursor)).toMatchObject({ ok: false, code: "CURSOR_INVALID" })

    const legacyCursor = encodeBoundCursor({ plugin: "databricks", source: "queries", account: "work" }, { e: END, l: END })
    expect(decodeState(original, legacyCursor)).toMatchObject({ ok: false, code: "CURSOR_INVALID" })
  })

  it("rejects a cursor in eventsList after an alias switches host or userId", async () => {
    const makeDeps = (host: string, userId: string, userName: string): Deps => {
      const historyRow: HistoryQuery = {
        queryId: "q-1",
        status: "FINISHED",
        statementType: "SELECT",
        warehouseId: "wh-1",
        userId: Number(userId),
        userName,
        queryStartTimeMs: END - 1_000,
        queryEndTimeMs: END,
        isFinal: true,
        rowsProduced: 1,
      }
      const base = {
        options: singleOptions(),
        auth: {
          account: () => ({ alias: "work", mode: "pat", host, cloud: "aws", features: [], enforcement: "identity" }),
          accounts: () => [],
          token: async () => ({ accessToken: "tok", expiresAt: NOW + 3_600_000, scopes: ["sql"], host }),
        },
        databricks: {
          me: async () => ({ id: userId, userName, displayName: "User" }),
          history: async () => ({ items: [historyRow] }),
        },
        reads: { prepare: async () => { throw new Error("unused") } },
        ledger: { totals: async () => ({ startsToday: 0, dbuHoursToday: 0, startsSession: 0, dbuHoursSession: 0, estimate: true }), charge: async () => ({ recorded: true, totals: { startsToday: 0, dbuHoursToday: 0, startsSession: 0, dbuHoursSession: 0, estimate: true } }), starts: async () => [] },
        clock: { now: () => NOW, uuid: () => "id" },
      }
      useRecords(base, memoryRecords([{ account: "work", host, record: { userId, userName, at: NOW } }]))
      return base as unknown as Deps
    }

    const page1 = (await eventsList({ source: "queries", account: "work" }, baseCall, makeDeps(HOST_A, "42", "ana@example.com"))) as { cursor: string }
    await expect(eventsList({ source: "queries", account: "work", cursor: page1.cursor }, baseCall, makeDeps(HOST_B, "42", "ana@example.com"))).rejects.toMatchObject({ code: "CURSOR_INVALID" })
    await expect(eventsList({ source: "queries", account: "work", cursor: page1.cursor }, baseCall, makeDeps(HOST_A, "99", "ana@example.com"))).rejects.toMatchObject({ code: "CURSOR_INVALID" })
    await expect(eventsList({ source: "queries", account: "work", cursor: page1.cursor }, baseCall, makeDeps(HOST_A, "42", "bob@example.com"))).rejects.toMatchObject({ code: "CURSOR_INVALID" })
  })
})

describe("lasting provider identity in sign-in store and credential metadata", () => {
  it("reads v1 records without userId/userName and persists/preserves them once verified", async () => {
    const legacy = readSignIn({
      version: 1,
      host: HOST_A,
      clientId: "client-id-1234",
      scopes: "fine",
      requestedScopes: ["sql"],
      grantedScopes: ["sql"],
      generation: 10,
    })
    expect(legacy?.userId).toBeUndefined()
    expect(legacy?.userName).toBeUndefined()

    const withId = readSignIn(
      signInMetadata({
        host: HOST_A,
        clientId: "client-id-1234",
        scopes: "fine",
        requestedScopes: ["sql"],
        grantedScopes: ["sql"],
        generation: 11,
        userId: "42",
        userName: "ana@example.com",
      }),
    )
    expect(withId?.userId).toBe("42")
    expect(withId?.userName).toBe("ana@example.com")

    const map = new Map<string, unknown>([
      [SIGN_INS_KEY, { version: 1, accounts: { legacy: { host: HOST_A, roleGroupId: "7" } } }],
    ])
    const summaries = new SignInSummaries({
      get: async (key) => map.get(key),
      set: async (key, value) => void map.set(key, value),
    })
    await summaries.load()
    expect(summaries.get("legacy")).toEqual({ host: HOST_A, roleGroupId: "7" })

    await summaries.rememberIdentity("legacy", { host: HOST_A, userId: "42", userName: "ana@example.com" })
    expect(summaries.get("legacy")).toEqual({ host: HOST_A, roleGroupId: "7", userId: "42", userName: "ana@example.com" })

    // Non-identity refresh preserving same host/role keeps stored userId/userName.
    await summaries.remember("legacy", { host: HOST_A, roleGroupId: "7" }, { preserveIdentity: true })
    expect(summaries.get("legacy")?.userId).toBe("42")
    expect(summaries.get("legacy")?.userName).toBe("ana@example.com")

    // Changing userId without userName clears stale userName instead of pairing old name with new id.
    await summaries.remember("legacy", { host: HOST_A, roleGroupId: "7", userId: "99" }, { preserveIdentity: true })
    expect(summaries.get("legacy")).toEqual({ host: HOST_A, roleGroupId: "7", userId: "99" })

    // Fresh sign-in (preserveIdentity: false) clears prior userId/userName even on same host and role.
    await summaries.remember("legacy", { host: HOST_A, roleGroupId: "7" }, { preserveIdentity: false })
    expect(summaries.get("legacy")).toEqual({ host: HOST_A, roleGroupId: "7" })

    // Changing host clears stale userId/userName.
    await summaries.rememberIdentity("legacy", { host: HOST_A, userId: "42", userName: "ana@example.com" })
    await summaries.remember("legacy", { host: HOST_B }, { preserveIdentity: true })
    expect(summaries.get("legacy")).toEqual({ host: HOST_B })
  })

  it("drops stale userId on host or role drift, clears identity on fresh sign-in, and guards recordIdentity with revocationEpoch", async () => {
    const revoked: [string, string | undefined][] = []
    const summaries = new SignInSummaries(undefined)
    const core = new AuthCore({
      options: singleOptions(),
      credentials: { read: async () => undefined },
      summaries,
      env: {},
      now: () => NOW,
      fetch: globalThis.fetch,
      onRevoke: (alias, host) => revoked.push([alias, host]),
    })

    await core.recordIdentity("work", { host: `${HOST_A.toUpperCase()}/`, userId: "42", userName: "ana@example.com" })
    expect(summaryUserId(core, "work", HOST_A)).toBe("42")
    expect(summaryUserId(core, "work", HOST_B)).toBeUndefined()
    expect(summaryUserId(core, "work", HOST_A, "999")).toBeUndefined()

    // Fresh sign-in on same host bumps identityEpoch, invokes onRevoke, and clears previous user's identity.
    const epochBeforeSignIn = core.identityEpoch("work")
    const freshCred: HostCredential = {
      type: "oauth",
      methodID: "databricks",
      access: "new-acc",
      refresh: "new-ref",
      expires: NOW + 3_600_000,
      metadata: signInMetadata({
        host: HOST_A,
        clientId: "client-id-1234",
        scopes: "fine",
        requestedScopes: ["sql"],
        grantedScopes: ["sql"],
        generation: 200,
      }),
    }
    await core.remember("work", freshCred, "sign-in")
    expect(core.identityEpoch("work")).toBe(epochBeforeSignIn + 1)
    expect(revoked).toEqual([["work", undefined]])
    expect(core.summary("work")?.userId).toBeUndefined()
    expect(core.summary("work")?.userName).toBeUndefined()

    // In-flight recordIdentity captured before revoke() is dropped after revoke().
    const epochBefore = core.identityEpoch("work")
    await core.revoke("work")
    expect(revoked).toEqual([["work", undefined], ["work", undefined]])
    await core.recordIdentity("work", { host: HOST_A, userId: "42", userName: "ana@example.com" }, epochBefore)
    expect(core.summary("work")).toBeUndefined()
  })

  it("serializes SignInSummaries writes so stale recordIdentity neither revives after revoke nor wipes User B", async () => {
    let persisted: Record<string, unknown> = {}
    let releaseFirst!: () => void
    let firstStarted!: () => void
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })
    const started = new Promise<void>((resolve) => { firstStarted = resolve })
    let calls = 0

    const summaries = new SignInSummaries({
      get: async () => undefined,
      set: async (_key, value) => {
        calls += 1
        if (calls === 1) {
          firstStarted()
          await firstGate
        }
        persisted = structuredClone(value) as Record<string, unknown>
      },
    })
    const core = new AuthCore({
      options: singleOptions(),
      credentials: { read: async () => undefined },
      summaries,
      env: {},
      now: () => NOW,
      fetch: globalThis.fetch,
    })

    // Start User A's recordIdentity (epoch 0), block inside storage.set.
    const epochA = core.identityEpoch("work")
    const writeA = core.recordIdentity("work", { host: HOST_A, userId: "42", userName: "ana@example.com" }, epochA)
    await started

    // Revoke runs while User A's write is awaiting storage.set, then User B signs in and records identity.
    const revokeDone = core.revoke("work")
    const credB: HostCredential = {
      type: "oauth",
      methodID: "databricks",
      access: "acc-b",
      refresh: "ref-b",
      expires: NOW + 3_600_000,
      metadata: signInMetadata({
        host: HOST_A,
        clientId: "client-id-1234",
        scopes: "fine",
        requestedScopes: ["sql"],
        grantedScopes: ["sql"],
        generation: 300,
      }),
    }
    const signInB = core.remember("work", credB, "sign-in")
    const writeB = core.recordIdentity("work", { host: HOST_A, userId: "99", userName: "bob@example.com" }, core.identityEpoch("work"))

    releaseFirst()
    await Promise.all([writeA, revokeDone, signInB, writeB])

    expect(core.summary("work")).toEqual({ host: HOST_A, userId: "99", userName: "bob@example.com" })
    expect((persisted.accounts as Record<string, unknown>).work).toEqual({ host: HOST_A, userId: "99", userName: "bob@example.com" })
  })

  it("clears the shared fileRecords store on revoke and never revives deleted entries from memory", () => {
    const dir = mkdtempSync(join(tmpdir(), "databricks-records-"))
    tempDirs.push(dir)
    const file = join(dir, "sources.json")
    const storeA = fileRecords(file)
    const storeB = fileRecords(file)
    const deps = {}
    useRecords(deps, storeA)

    storeA.put("work", HOST_A, { userId: "42", userName: "ana@example.com", at: NOW })
    storeA.put("work", HOST_B, { userId: "42", userName: "ana@example.com", at: NOW })
    expect(recordsOf(deps).get("work", HOST_A)?.userId).toBe("42")
    expect(storeB.get("work", HOST_A)?.userId).toBe("42")

    // Deleting via storeA clears all hosts for alias on disk and never falls back to stale in-memory cache on storeB.
    storeA.delete?.("work")
    expect(recordsOf(deps).get("work", HOST_A)).toBeUndefined()
    expect(recordsOf(deps).get("work", HOST_B)).toBeUndefined()
    expect(storeB.get("work", HOST_A)).toBeUndefined()
  })

  it("refuses stale identity if identityEpoch changes during me() in eventsList", async () => {
    let epoch = 0
    const summaries = new SignInSummaries(undefined)
    const records = memoryRecords()
    const deps = {
      options: singleOptions(),
      auth: {
        account: () => ({ alias: "work", mode: "pat", host: HOST_A, cloud: "aws", features: [], enforcement: "identity" }),
        accounts: () => [{ alias: "work", mode: "pat", host: HOST_A, cloud: "aws", features: [], enforcement: "identity" }],
        token: async () => ({ accessToken: "tok", expiresAt: NOW + 3_600_000, scopes: ["sql"], host: HOST_A }),
        summary: (alias: string) => summaries.get(alias),
        identityEpoch: () => epoch,
        recordIdentity: async (alias: string, identity: { host: string; userId: string; userName?: string }) =>
          summaries.rememberIdentity(alias, identity),
      },
      databricks: {
        me: async () => {
          epoch += 1
          return { id: "42", userName: "ana@example.com", displayName: "Ana" }
        },
        history: async () => ({ items: [] }),
      },
      reads: { prepare: async () => { throw new Error("unused") } },
      ledger: { totals: async () => ({ startsToday: 0, dbuHoursToday: 0, startsSession: 0, dbuHoursSession: 0, estimate: true }), charge: async () => ({ recorded: true, totals: { startsToday: 0, dbuHoursToday: 0, startsSession: 0, dbuHoursSession: 0, estimate: true } }), starts: async () => [] },
      clock: { now: () => NOW, uuid: () => "id" },
    } as unknown as Deps
    useRecords(deps, records)

    await expect(eventsList({ source: "queries", account: "work" }, baseCall, deps)).rejects.toMatchObject({ code: "UNAVAILABLE" })
    expect(records.get("work", HOST_A)).toBeUndefined()
  })

  it("returns verified userId for m2m and cli accounts with role on matching host", async () => {
    const summaries = new SignInSummaries(undefined)
    await summaries.rememberIdentity("svc", { host: HOST_A, userId: "sp-1", userName: "svc-principal" })
    const auth = { summary: (alias: string) => summaries.get(alias) }

    expect(summaryUserId(auth, "svc", HOST_A, "123456", "m2m")).toBe("sp-1")
    expect(summaryUserId(auth, "svc", HOST_A, "123456", "cli")).toBe("sp-1")
    expect(summaryUserId(auth, "svc", HOST_B, "123456", "m2m")).toBeUndefined()
    expect(summaryUserId(auth, "svc", HOST_A, "123456", "interactive")).toBeUndefined()
    expect(summaryUserId(auth, "", "", undefined, "pat")).toBeUndefined()
  })

  it("ignores a delayed older sign-in callback without bumping epoch, calling onRevoke, or overwriting the newer summary", async () => {
    const revoked: string[] = []
    const summaries = new SignInSummaries(undefined)
    const core = new AuthCore({
      options: singleOptions(),
      credentials: { read: async () => undefined },
      summaries,
      env: {},
      now: () => NOW,
      fetch: globalThis.fetch,
      onRevoke: (alias) => revoked.push(alias),
    })

    const newerCred: HostCredential = {
      type: "oauth",
      methodID: "databricks",
      access: "new-acc",
      refresh: "new-ref",
      expires: NOW + 3_600_000,
      metadata: signInMetadata({
        host: HOST_A,
        clientId: "client-id-1234",
        scopes: "fine",
        requestedScopes: ["sql"],
        grantedScopes: ["sql"],
        generation: 500,
        userId: "99",
        userName: "bob@example.com",
      }),
    }
    const olderCred: HostCredential = {
      ...newerCred,
      access: "old-acc",
      refresh: "old-ref",
      metadata: signInMetadata({
        host: HOST_A,
        clientId: "client-id-1234",
        scopes: "fine",
        requestedScopes: ["sql"],
        grantedScopes: ["sql"],
        generation: 400,
        userId: "42",
        userName: "ana@example.com",
      }),
    }

    await core.remember("work", newerCred, "sign-in")
    const epochAfterNewer = core.identityEpoch("work")
    const revokesAfterNewer = revoked.length

    await core.remember("work", olderCred, "sign-in")
    expect(core.identityEpoch("work")).toBe(epochAfterNewer)
    expect(revoked.length).toBe(revokesAfterNewer)
    expect(core.summary("work")).toEqual({ host: HOST_A, userId: "99", userName: "bob@example.com" })
  })

  it("fails closed in mode source when summary contradicts host or lacks userId, and re-checks epoch after recordIdentity", async () => {
    const records = memoryRecords([{ account: "work", host: HOST_A, record: { userId: "42", userName: "ana@example.com", at: NOW } }])
    const summaries = new SignInSummaries(undefined)
    const makeDeps = (recordIdentity: Deps["auth"]["recordIdentity"], getEpoch: () => number): Deps => {
      const d = {
        options: singleOptions(),
        auth: {
          account: () => ({ alias: "work", mode: "interactive", host: HOST_A, cloud: "aws", features: [], enforcement: "identity" }),
          accounts: () => [{ alias: "work", mode: "interactive", host: HOST_A, cloud: "aws", features: [], enforcement: "identity" }],
          token: async () => ({ accessToken: "tok", expiresAt: NOW + 3_600_000, scopes: ["sql"], host: HOST_A }),
          summary: (alias: string) => summaries.get(alias),
          identityEpoch: getEpoch,
          recordIdentity,
        },
        databricks: {
          me: async () => ({ id: "42", userName: "ana@example.com", displayName: "Ana" }),
          history: async () => ({ items: [] }),
        },
        reads: { prepare: async () => { throw new Error("unused") } },
        ledger: { totals: async () => ({ startsToday: 0, dbuHoursToday: 0, startsSession: 0, dbuHoursSession: 0, estimate: true }), charge: async () => ({ recorded: true, totals: { startsToday: 0, dbuHoursToday: 0, startsSession: 0, dbuHoursSession: 0, estimate: true } }), starts: async () => [] },
        clock: { now: () => NOW, uuid: () => "id" },
      } as unknown as Deps
      useRecords(d, records)
      return d
    }

    // 1. Fresh sign-in cleared userId on matching host: mode "source" must refuse UNAVAILABLE.
    await summaries.remember("work", { host: HOST_A }, { preserveIdentity: false })
    await expect(eventsPage(makeDeps(async () => {}, () => 0), { account: "work", source: "queries", call: baseCall, mode: "source" })).rejects.toMatchObject({ code: "UNAVAILABLE" })

    // 2. Summary points at a different host than the active account: mode "source" must refuse UNAVAILABLE.
    await summaries.rememberIdentity("work", { host: HOST_B, userId: "42", userName: "ana@example.com" })
    await expect(eventsPage(makeDeps(async () => {}, () => 0), { account: "work", source: "queries", call: baseCall, mode: "source" })).rejects.toMatchObject({ code: "UNAVAILABLE" })

    // 3. Epoch changes during await recordIdentity() in mode "tool": must refuse UNAVAILABLE.
    let epoch = 0
    const racingDeps = makeDeps(async () => { epoch += 1 }, () => epoch)
    await expect(eventsList({ source: "queries", account: "work" }, baseCall, racingDeps)).rejects.toMatchObject({ code: "UNAVAILABLE" })
  })

  it("tracks per-alias generation across hosts, clears prior-host refresh entries on sign-in, and rejects same-ms pre-revoke sign-ins", async () => {
    const revoked: string[] = []
    const summaries = new SignInSummaries(undefined)
    const core = new AuthCore({
      options: singleOptions(),
      credentials: { read: async () => undefined },
      summaries,
      env: {},
      now: () => 500,
      fetch: globalThis.fetch,
      onRevoke: (alias) => revoked.push(alias),
    })

    const credOnB: HostCredential = {
      type: "oauth",
      methodID: "databricks",
      access: "acc-b",
      refresh: "ref-b",
      expires: NOW + 3_600_000,
      metadata: signInMetadata({ host: HOST_B, clientId: "client-id-1234", scopes: "fine", requestedScopes: ["sql"], grantedScopes: ["sql"], generation: 500, userId: "99", userName: "bob@example.com" }),
    }
    const staleOnA: HostCredential = {
      ...credOnB,
      metadata: signInMetadata({ host: HOST_A, clientId: "client-id-1234", scopes: "fine", requestedScopes: ["sql"], grantedScopes: ["sql"], generation: 400, userId: "42", userName: "ana@example.com" }),
    }
    const seedOnA: HostCredential = {
      ...credOnB,
      metadata: signInMetadata({ host: HOST_A, clientId: "client-id-1234", scopes: "fine", requestedScopes: ["sql"], grantedScopes: ["sql"], generation: 300, userId: "42", userName: "ana@example.com" }),
    }

    expect(await core.remember("work", seedOnA, "sign-in")).toBe(true)
    expect(core.refreshes.latest.has(refreshKey("work", HOST_A))).toBe(true)

    // New sign-in on HOST_B clears HOST_A refresh entry.
    expect(await core.remember("work", credOnB, "sign-in")).toBe(true)
    expect(core.refreshes.latest.has(refreshKey("work", HOST_A))).toBe(false)
    expect(core.refreshes.latest.has(refreshKey("work", HOST_B))).toBe(true)

    // Delayed sign-in callback on HOST_A with older generation is rejected (returns false).
    const epochBefore = core.identityEpoch("work")
    const revokesBefore = revoked.length
    expect(await core.remember("work", staleOnA, "sign-in")).toBe(false)
    expect(core.identityEpoch("work")).toBe(epochBefore)
    expect(revoked.length).toBe(revokesBefore)
    expect(core.summary("work")?.host).toBe(HOST_B)

    // After revoke, a same-ms pre-revoke sign-in callback (generation === 500) is rejected.
    await core.revoke("work")
    expect(await core.remember("work", credOnB, "sign-in")).toBe(false)
    expect(core.summary("work")).toBeUndefined()
    // A strictly newer sign-in (generation === 501) succeeds.
    const newerAfterRevoke: HostCredential = {
      ...credOnB,
      metadata: signInMetadata({ host: HOST_B, clientId: "client-id-1234", scopes: "fine", requestedScopes: ["sql"], grantedScopes: ["sql"], generation: 501 }),
    }
    expect(await core.remember("work", newerAfterRevoke, "sign-in")).toBe(true)
    expect(core.summary("work")?.host).toBe(HOST_B)
  })

  it("keeps the newer sign-in's refresh entry when an older refresh finishes after sign-in, and survives a throwing onRevoke hook", async () => {
    const summaries = new SignInSummaries(undefined)
    let releaseRefresh!: () => void
    let refreshStarted!: () => void
    const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve })
    const started = new Promise<void>((resolve) => { refreshStarted = resolve })
    const core = new AuthCore({
      options: singleOptions(),
      credentials: { read: async () => undefined },
      summaries,
      env: {},
      now: () => NOW,
      onRevoke: () => {
        throw new Error("boom")
      },
      fetch: (async () => {
        refreshStarted()
        await refreshGate
        return new Response(JSON.stringify({ access_token: "example-old-access", refresh_token: "example-old-refresh", expires_in: 3600, scope: "sql" }), { status: 200, headers: { "content-type": "application/json" } })
      }) as unknown as typeof globalThis.fetch,
    })

    const oldCred: HostCredential = {
      type: "oauth",
      methodID: "databricks",
      access: "old-a",
      refresh: "old-r",
      expires: NOW + 1_000,
      metadata: signInMetadata({ host: HOST_A, clientId: "client-id-1234", scopes: "fine", requestedScopes: ["sql"], grantedScopes: ["sql"], generation: 100 }),
    }
    const newCred: HostCredential = {
      ...oldCred,
      access: "new-a",
      refresh: "new-r",
      metadata: signInMetadata({ host: HOST_A, clientId: "client-id-1234", scopes: "fine", requestedScopes: ["sql"], grantedScopes: ["sql"], generation: 200, userId: "99", userName: "bob@example.com" }),
    }

    const pendingRefresh = core.refresh("work", oldCred)
    await started

    // Throwing onRevoke must not block the new sign-in state update.
    expect(await core.remember("work", newCred, "sign-in")).toBe(true)
    expect(core.summary("work")?.userId).toBe("99")

    releaseRefresh()
    await expect(pendingRefresh).rejects.toMatchObject({ code: "AUTH_REQUIRED" })

    // New sign-in's refreshes.latest entry and summary must remain intact.
    expect(core.refreshes.latest.get(refreshKey("work", HOST_A))?.generation).toBe(200)
    expect(core.summary("work")?.userId).toBe("99")

    // Throwing onRevoke must not block revoke state cleanup either.
    await core.revoke("work")
    expect(core.summary("work")).toBeUndefined()
    expect(core.refreshes.latest.size).toBe(0)
  })

  it("rejects authorization.callback with AUTH_REQUIRED when superseded by a newer sign-in", async () => {
    const methods = new Map<string, MethodRegistration>()
    const ctx: AuthContext = {
      mcp: { transform: async () => ({ dispose: async () => undefined }) },
      storage: { get: async () => undefined, set: async () => undefined },
      integration: {
        transform: async (cb) => {
          cb({
            list: () => [],
            get: () => undefined,
            update: () => undefined,
            method: { update: (registration) => void methods.set(registration.integrationID, registration) },
          })
          return { dispose: async () => undefined }
        },
        connection: { active: async () => undefined, resolve: async () => undefined },
      },
    }
    let clock = 1_000
    const fetch = (async () =>
      new Response(JSON.stringify({ access_token: "acc", refresh_token: "ref", expires_in: 3600, scope: "sql" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof globalThis.fetch
    const auth = await createAuth({ ctx, manifest, options: singleOptions(), fetch, now: () => clock })
    try {
      const registration = methods.get("databricks-work")
      const authorize = registration?.authorize
      if (!authorize) throw new Error("missing authorize method")
      const older = (await authorize({ host: HOST_A, clientId: "client-id-1234", scopes: "fine" })) as unknown as { url: string; callback: Promise<HostCredential>; submit: (redirect: string) => Promise<void> }
      const newer = (await authorize({ host: HOST_A, clientId: "client-id-1234", scopes: "fine" })) as unknown as { url: string; callback: Promise<HostCredential>; submit: (redirect: string) => Promise<void> }
      const newerState = new URL(newer.url).searchParams.get("state") ?? ""
      const olderState = new URL(older.url).searchParams.get("state") ?? ""

      clock = 2_000
      await newer.submit(`http://localhost:8765/callback?state=${encodeURIComponent(newerState)}&code=c-new`)
      await expect(newer.callback).resolves.toMatchObject({ access: "acc" })

      clock = 1_500
      await older.submit(`http://localhost:8765/callback?state=${encodeURIComponent(olderState)}&code=c-old`)
      await expect(older.callback).rejects.toMatchObject({ code: "AUTH_REQUIRED" })
    } finally {
      await auth.dispose?.()
    }
  })

  it("populates summaries and latestGeneration on fresh-process refresh()", async () => {
    const summaries = new SignInSummaries(undefined)
    const core = new AuthCore({
      options: singleOptions(),
      credentials: { read: async () => undefined },
      summaries,
      env: {},
      now: () => 1_000,
      fetch: (async () =>
        new Response(JSON.stringify({ access_token: "example-fresh-access", refresh_token: "example-fresh-refresh", expires_in: 3600, scope: "sql" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as unknown as typeof globalThis.fetch,
    })
    const cred: HostCredential = {
      type: "oauth",
      methodID: "databricks",
      access: "example-old",
      refresh: "example-ref",
      expires: 500,
      metadata: signInMetadata({ host: HOST_A, clientId: "client-id-1234", scopes: "fine", requestedScopes: ["sql"], grantedScopes: ["sql"], generation: 1_000, userId: "42", userName: "ana@example.com" }),
    }

    await core.refresh("work", cred)
    expect(core.summary("work")).toEqual({ host: HOST_A, userId: "42", userName: "ana@example.com" })
    // Verify latestGeneration floor was recorded by revoking and rejecting a same-ms pre-revoke sign-in.
    await core.revoke("work")
    expect(await core.remember("work", cred, "sign-in")).toBe(false)
  })

  it("prevents in-flight refresh from resurrecting revoked, cross-host, or same-ms superseded credentials in refreshes.latest", async () => {
    const runCase = async (mode: "revoke" | "cross-host" | "same-ms") => {
      let releaseRefresh!: () => void
      let refreshStarted!: () => void
      const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve })
      const started = new Promise<void>((resolve) => { refreshStarted = resolve })
      const core = new AuthCore({
        options: singleOptions(),
        credentials: { read: async () => undefined },
        summaries: new SignInSummaries(undefined),
        env: {},
        now: () => 1_000,
        fetch: (async () => {
          refreshStarted()
          await refreshGate
          return new Response(JSON.stringify({ access_token: "example-stale-access", refresh_token: "example-stale-refresh", expires_in: 3600, scope: "sql" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })
        }) as unknown as typeof globalThis.fetch,
      })

      const credA: HostCredential = {
        type: "oauth",
        methodID: "databricks",
        access: "example-a",
        refresh: "example-ra",
        expires: 500,
        metadata: signInMetadata({ host: HOST_A, clientId: "client-id-1234", scopes: "fine", requestedScopes: ["sql"], grantedScopes: ["sql"], generation: 1_000, userId: "42", userName: "ana@example.com" }),
      }
      await core.remember("work", credA, "sign-in")
      const pending = core.refresh("work", credA)
      await started

      if (mode === "revoke") {
        await core.revoke("work")
      } else if (mode === "cross-host") {
        const credB: HostCredential = {
          ...credA,
          access: "example-b",
          refresh: "example-rb",
          metadata: signInMetadata({ host: HOST_B, clientId: "client-id-1234", scopes: "fine", requestedScopes: ["sql"], grantedScopes: ["sql"], generation: 2_000, userId: "99", userName: "bob@example.com" }),
        }
        await core.remember("work", credB, "sign-in")
      } else {
        const credBSameMs: HostCredential = {
          ...credA,
          access: "example-b-same-ms",
          refresh: "example-rb-same-ms",
          metadata: signInMetadata({ host: HOST_A, clientId: "client-id-other", scopes: "fine", requestedScopes: ["sql"], grantedScopes: ["sql"], generation: 1_000, userId: "99", userName: "bob@example.com" }),
        }
        await core.remember("work", credBSameMs, "sign-in")
      }

      releaseRefresh()
      await expect(pending).rejects.toMatchObject({ code: "AUTH_REQUIRED" })

      if (mode === "revoke") {
        expect(core.refreshes.latest.size).toBe(0)
        expect(core.summary("work")).toBeUndefined()
      } else if (mode === "cross-host") {
        expect(core.refreshes.latest.has(refreshKey("work", HOST_A))).toBe(false)
        expect(core.refreshes.latest.has(refreshKey("work", HOST_B))).toBe(true)
        expect(core.summary("work")?.host).toBe(HOST_B)
      } else {
        expect(core.refreshes.latest.get(refreshKey("work", HOST_A))?.credential.access).toBe("example-b-same-ms")
        expect(core.summary("work")?.userId).toBe("99")
      }
    }

    await runCase("revoke")
    await runCase("cross-host")
    await runCase("same-ms")
  })

  it("rejects delayed pre-revoke sign-in callback on cold-process revoke() while allowing a new sign-in on a frozen clock", async () => {
    const methods = new Map<string, MethodRegistration>()
    const ctx: AuthContext = {
      mcp: { transform: async () => ({ dispose: async () => undefined }) },
      storage: { get: async () => undefined, set: async () => undefined },
      integration: {
        transform: async (cb) => {
          cb({
            list: () => [],
            get: () => undefined,
            update: () => undefined,
            method: { update: (registration) => void methods.set(registration.integrationID, registration) },
          })
          return { dispose: async () => undefined }
        },
        connection: { active: async () => undefined, resolve: async () => undefined },
      },
    }
    let clock = 1_000
    const fetch = (async () =>
      new Response(JSON.stringify({ access_token: "example-pre-revoke", refresh_token: "example-pre-ref", expires_in: 3600, scope: "sql" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof globalThis.fetch
    const auth = await createAuth({ ctx, manifest, options: singleOptions(), fetch, now: () => clock })
    try {
      const registration = methods.get("databricks-work")
      const authorize = registration?.authorize
      if (!authorize) throw new Error("missing authorize method")
      const preRevoke = (await authorize({ host: HOST_A, clientId: "client-id-1234", scopes: "fine" })) as unknown as { url: string; callback: Promise<HostCredential>; submit: (redirect: string) => Promise<void> }
      const preState = new URL(preRevoke.url).searchParams.get("state") ?? ""

      // Cold-process revoke() runs before any remember() call.
      await auth.revoke?.("work")

      // Delayed pre-revoke sign-in completes even after the clock advances: rejected via authEpoch!
      clock = 2_000
      await preRevoke.submit(`http://localhost:8765/callback?state=${encodeURIComponent(preState)}&code=c-pre`)
      await expect(preRevoke.callback).rejects.toMatchObject({ code: "AUTH_REQUIRED" })

      // A brand-new sign-in started after cold revoke() succeeds even on a frozen clock.
      clock = 1_000
      const postRevoke = (await authorize({ host: HOST_A, clientId: "client-id-1234", scopes: "fine" })) as unknown as { url: string; callback: Promise<HostCredential>; submit: (redirect: string) => Promise<void> }
      const postState = new URL(postRevoke.url).searchParams.get("state") ?? ""
      await postRevoke.submit(`http://localhost:8765/callback?state=${encodeURIComponent(postState)}&code=c-post`)
      await expect(postRevoke.callback).resolves.toMatchObject({ access: "example-pre-revoke" })

      // Warm-process sign-in -> revoke() -> brand-new authorize on the SAME frozen clock (1_000) succeeds.
      await auth.revoke?.("work")
      const afterWarmRevoke = (await authorize({ host: HOST_A, clientId: "client-id-1234", scopes: "fine" })) as unknown as { url: string; callback: Promise<HostCredential>; submit: (redirect: string) => Promise<void> }
      const warmState = new URL(afterWarmRevoke.url).searchParams.get("state") ?? ""
      await afterWarmRevoke.submit(`http://localhost:8765/callback?state=${encodeURIComponent(warmState)}&code=c-warm`)
      await expect(afterWarmRevoke.callback).resolves.toMatchObject({ access: "example-pre-revoke" })
    } finally {
      await auth.dispose?.()
    }
  })

  it("rejects lagging un-epoched remember() calls after a cold-process revoke() on the same clock", async () => {
    const core = new AuthCore({
      options: singleOptions(),
      credentials: { read: async () => undefined },
      summaries: new SignInSummaries(undefined),
      env: {},
      now: () => 1_000,
      fetch: globalThis.fetch,
    })
    await core.revoke("work")
    const lagging: HostCredential = {
      type: "oauth",
      methodID: "databricks",
      access: "example-lagging",
      refresh: "example-lagging-ref",
      expires: 5_000,
      metadata: signInMetadata({ host: HOST_A, clientId: "client-id-1234", scopes: "fine", requestedScopes: ["sql"], grantedScopes: ["sql"], generation: 1_000 }),
    }
    expect(await core.remember("work", lagging, "sign-in")).toBe(false)
    expect(await core.remember("work", lagging, "read")).toBe(false)
    expect(await core.remember("work", lagging, "read", core.identityEpoch("work"))).toBe(false)
    expect(core.summary("work")).toBeUndefined()
  })

  it("rejects stale core.refresh() before calling fetch after revoke or newer cross-host sign-in", async () => {
    let fetches = 0
    const core = new AuthCore({
      options: singleOptions(),
      credentials: { read: async () => undefined },
      summaries: new SignInSummaries(undefined),
      env: {},
      now: () => 2_000,
      fetch: (async () => {
        fetches += 1
        throw new Error("should not call fetch")
      }) as unknown as typeof globalThis.fetch,
    })
    const credA: HostCredential = {
      type: "oauth",
      methodID: "databricks",
      access: "example-a",
      refresh: "example-ra",
      expires: 500,
      metadata: signInMetadata({ host: HOST_A, clientId: "client-id-1234", scopes: "fine", requestedScopes: ["sql"], grantedScopes: ["sql"], generation: 1_000 }),
    }
    const credB: HostCredential = {
      ...credA,
      metadata: signInMetadata({ host: HOST_B, clientId: "client-id-1234", scopes: "fine", requestedScopes: ["sql"], grantedScopes: ["sql"], generation: 2_000 }),
    }

    expect(await core.remember("work", credB, "sign-in")).toBe(true)
    await expect(core.refresh("work", credA)).rejects.toMatchObject({ code: "AUTH_REQUIRED" })
    expect(fetches).toBe(0)
    expect(core.refreshes.latest.has(refreshKey("work", HOST_A))).toBe(false)

    await core.revoke("work")
    await expect(core.refresh("work", credB)).rejects.toMatchObject({ code: "AUTH_REQUIRED" })
    expect(fetches).toBe(0)
    expect(core.refreshes.latest.size).toBe(0)
  })

  it("refuses same-ms refreshSignIn overwrite when userId or scopes differ", async () => {
    const state = refreshState()
    const key = refreshKey("work", HOST_A)
    let releaseRefresh!: () => void
    let refreshStarted!: () => void
    const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve })
    const started = new Promise<void>((resolve) => { refreshStarted = resolve })

    const credA: HostCredential = {
      type: "oauth",
      methodID: "databricks",
      access: "example-a",
      refresh: "example-ra",
      expires: 500,
      metadata: signInMetadata({ host: HOST_A, clientId: "client-id-1234", scopes: "fine", requestedScopes: ["sql"], grantedScopes: ["sql"], generation: 1_000, userId: "42", userName: "ana@example.com" }),
    }
    const credB: HostCredential = {
      type: "oauth",
      methodID: "databricks",
      access: "example-b",
      refresh: "example-rb",
      expires: 500,
      metadata: signInMetadata({ host: HOST_A, clientId: "client-id-1234", scopes: "all-apis", requestedScopes: ["all-apis"], grantedScopes: ["all-apis"], generation: 1_000, userId: "99", userName: "bob@example.com" }),
    }

    const pending = refreshSignIn({
      alias: "work",
      name: "Databricks (work)",
      credential: credA,
      state,
      now: () => 1_000,
      fetch: (async () => {
        refreshStarted()
        await refreshGate
        return new Response(JSON.stringify({ access_token: "example-a-rot", refresh_token: "example-ra-rot", expires_in: 3600, scope: "sql" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }) as unknown as typeof globalThis.fetch,
    })
    await started

    // Same-ms credential B with different userId and scope replaces state.latest while refresh(credA) is in flight.
    state.latest.set(key, { credential: credB, generation: 1_000 })
    releaseRefresh()
    await pending

    expect(state.latest.get(key)?.credential).toBe(credB)
  })

  it("rejects same-ms foreign/cross-host core.refresh() without calling fetch, mutating refreshes.latest, or overwriting summary", async () => {
    let fetches = 0
    const core = new AuthCore({
      options: singleOptions(),
      credentials: { read: async () => undefined },
      summaries: new SignInSummaries(undefined),
      env: {},
      now: () => 1_000,
      fetch: (async () => {
        fetches += 1
        throw new Error("should not call fetch")
      }) as unknown as typeof globalThis.fetch,
    })
    const credA: HostCredential = {
      type: "oauth",
      methodID: "databricks",
      access: "example-a",
      refresh: "example-ra",
      expires: 500,
      metadata: signInMetadata({ host: HOST_A, clientId: "client-id-1234", scopes: "fine", requestedScopes: ["sql"], grantedScopes: ["sql"], generation: 1_000, userId: "42", userName: "ana@example.com" }),
    }
    const credOtherHost: HostCredential = {
      ...credA,
      metadata: signInMetadata({ host: HOST_B, clientId: "client-id-1234", scopes: "fine", requestedScopes: ["sql"], grantedScopes: ["sql"], generation: 1_000, userId: "99", userName: "bob@example.com" }),
    }
    const credOtherUser: HostCredential = {
      ...credA,
      metadata: signInMetadata({ host: HOST_A, clientId: "client-id-1234", scopes: "all-apis", requestedScopes: ["all-apis"], grantedScopes: ["all-apis"], generation: 1_000, userId: "99", userName: "bob@example.com" }),
    }

    expect(await core.remember("work", credA, "sign-in")).toBe(true)
    await expect(core.refresh("work", credOtherHost)).rejects.toMatchObject({ code: "AUTH_REQUIRED" })
    await expect(core.refresh("work", credOtherUser)).rejects.toMatchObject({ code: "AUTH_REQUIRED" })
    expect(fetches).toBe(0)
    expect(core.refreshes.latest.has(refreshKey("work", HOST_B))).toBe(false)
    expect(core.summary("work")).toEqual({ host: HOST_A, userId: "42", userName: "ana@example.com" })
  })

  it("rejects a second queued core.refresh() without calling fetch a second time when epoch changes mid-flight", async () => {
    let fetches = 0
    let releaseFirst!: () => void
    let firstStarted!: () => void
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })
    const started = new Promise<void>((resolve) => { firstStarted = resolve })
    const core = new AuthCore({
      options: singleOptions(),
      credentials: { read: async () => undefined },
      summaries: new SignInSummaries(undefined),
      env: {},
      now: () => 1_000,
      fetch: (async () => {
        fetches += 1
        firstStarted()
        await firstGate
        return new Response(JSON.stringify({ access_token: "example-rot", refresh_token: "example-rot-ref", expires_in: 3600, scope: "sql" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }) as unknown as typeof globalThis.fetch,
    })
    const credA: HostCredential = {
      type: "oauth",
      methodID: "databricks",
      access: "example-a",
      refresh: "example-ra",
      expires: 500,
      metadata: signInMetadata({ host: HOST_A, clientId: "client-id-1234", scopes: "fine", requestedScopes: ["sql"], grantedScopes: ["sql"], generation: 1_000 }),
    }
    expect(await core.remember("work", credA, "sign-in")).toBe(true)
    const first = core.refresh("work", credA)
    await started
    const second = core.refresh("work", credA)
    await core.revoke("work")
    releaseFirst()

    await expect(first).rejects.toMatchObject({ code: "AUTH_REQUIRED" })
    await expect(second).rejects.toMatchObject({ code: "AUTH_REQUIRED" })
    expect(fetches).toBe(1)
    expect(core.refreshes.latest.size).toBe(0)
  })

  it("does not overwrite a corrupt sources.json during fileRecords.put()", () => {
    const dir = mkdtempSync(join(tmpdir(), "databricks-records-corrupt-"))
    tempDirs.push(dir)
    const file = join(dir, "sources.json")
    const corrupt = "{not valid json"
    writeFileSync(file, corrupt)
    const store = fileRecords(file)
    store.put("work", HOST_A, { userId: "42", userName: "ana@example.com", at: NOW })
    expect(readFileSync(file, "utf8")).toBe(corrupt)
    expect(store.get("work", HOST_A)?.userId).toBe("42")
  })

  it("returns false from AuthCore.remember() when revocationEpoch changes while summaries.remember() is awaiting", async () => {
    let releaseSet!: () => void
    let setStarted!: () => void
    const setGate = new Promise<void>((resolve) => { releaseSet = resolve })
    const started = new Promise<void>((resolve) => { setStarted = resolve })
    const summaries = new SignInSummaries({
      get: async () => undefined,
      set: async () => {
        setStarted()
        await setGate
      },
    })
    const core = new AuthCore({
      options: singleOptions(),
      credentials: { read: async () => undefined },
      summaries,
      env: {},
      now: () => 1_000,
      fetch: globalThis.fetch,
    })
    const cred: HostCredential = {
      type: "oauth",
      methodID: "databricks",
      access: "example-a",
      refresh: "example-ra",
      expires: 5_000,
      metadata: signInMetadata({ host: HOST_A, clientId: "client-id-1234", scopes: "fine", requestedScopes: ["sql"], grantedScopes: ["sql"], generation: 1_000 }),
    }
    const pendingRemember = core.remember("work", cred, "sign-in")
    await started
    const pendingRevoke = core.revoke("work")
    releaseSet()
    expect(await pendingRemember).toBe(false)
    await pendingRevoke
    expect(core.summary("work")).toBeUndefined()
  })

  it("treats strictly newer generation on kind read as a sign-in replacement", async () => {
    const revoked: string[] = []
    const summaries = new SignInSummaries(undefined)
    const core = new AuthCore({
      options: singleOptions(),
      credentials: { read: async () => undefined },
      summaries,
      env: {},
      now: () => 1_000,
      fetch: globalThis.fetch,
      onRevoke: (alias) => revoked.push(alias),
    })
    const credA: HostCredential = {
      type: "oauth",
      methodID: "databricks",
      access: "example-a",
      refresh: "example-ra",
      expires: 5_000,
      metadata: signInMetadata({ host: HOST_A, clientId: "client-id-1234", scopes: "fine", requestedScopes: ["sql"], grantedScopes: ["sql"], generation: 1_000 }),
    }
    const credB: HostCredential = {
      ...credA,
      access: "example-b",
      refresh: "example-rb",
      metadata: signInMetadata({ host: HOST_A, clientId: "client-id-1234", scopes: "fine", requestedScopes: ["sql"], grantedScopes: ["sql"], generation: 2_000 }),
    }

    expect(await core.remember("work", credA, "sign-in")).toBe(true)
    await core.recordIdentity("work", { host: HOST_A, userId: "42", userName: "ana@example.com" })
    const epochBefore = core.identityEpoch("work")
    const revokesBefore = revoked.length

    expect(await core.remember("work", credB, "read")).toBe(true)
    expect(core.identityEpoch("work")).toBe(epochBefore + 1)
    expect(revoked.length).toBe(revokesBefore + 1)
    expect(core.summary("work")).toEqual({ host: HOST_A })
  })

  it("rejects AuthCore.interactive() when revoke races with credentials.read() or credential is stale", async () => {
    let releaseRead!: () => void
    let readStarted!: () => void
    const readGate = new Promise<void>((resolve) => { releaseRead = resolve })
    const started = new Promise<void>((resolve) => { readStarted = resolve })
    const credA: HostCredential = {
      type: "oauth",
      methodID: "databricks",
      access: "example-a",
      refresh: "example-ra",
      expires: 5_000,
      metadata: signInMetadata({ host: HOST_A, clientId: "client-id-1234", scopes: "fine", requestedScopes: ["sql"], grantedScopes: ["sql"], generation: 1_000 }),
    }
    let nextRead: HostCredential = credA
    let blockNextRead = false
    const core = new AuthCore({
      options: singleOptions(),
      credentials: {
        read: async () => {
          if (blockNextRead) {
            blockNextRead = false
            readStarted()
            await readGate
          }
          return { ...nextRead }
        },
      },
      summaries: new SignInSummaries(undefined),
      env: {},
      now: () => 2_000,
      fetch: globalThis.fetch,
    })

    // Repeated reads of the same active sign-in (cloned objects) succeed.
    expect(await core.remember("work", credA, "sign-in")).toBe(true)
    expect((await core.token("work", ["sql"], SIGNAL)).accessToken).toBe("example-a")
    expect((await core.token("work", ["sql"], SIGNAL)).accessToken).toBe("example-a")

    // Revoke during credentials.read() rejects with AUTH_REQUIRED.
    blockNextRead = true
    const pendingToken = core.token("work", ["sql"], SIGNAL)
    await started
    await core.revoke("work")
    releaseRead()
    await expect(pendingToken).rejects.toMatchObject({ code: "AUTH_REQUIRED" })

    // Stale credential returned after revoke also rejects with AUTH_REQUIRED.
    nextRead = credA
    await expect(core.token("work", ["sql"], SIGNAL)).rejects.toMatchObject({ code: "AUTH_REQUIRED" })
  })

  it("rejects AuthCore.interactive() when revoke runs while summaries.remember() is pending", async () => {
    let releaseSet!: () => void
    let setStarted!: () => void
    const setGate = new Promise<void>((resolve) => { releaseSet = resolve })
    const started = new Promise<void>((resolve) => { setStarted = resolve })
    const summaries = new SignInSummaries({
      get: async () => undefined,
      set: async () => {
        setStarted()
        await setGate
      },
    })
    const credA: HostCredential = {
      type: "oauth",
      methodID: "databricks",
      access: "example-a",
      refresh: "example-ra",
      expires: 5_000,
      metadata: signInMetadata({ host: HOST_A, clientId: "client-id-1234", scopes: "fine", requestedScopes: ["sql"], grantedScopes: ["sql"], generation: 1_000 }),
    }
    const core = new AuthCore({
      options: singleOptions(),
      credentials: { read: async () => ({ ...credA }) },
      summaries,
      env: {},
      now: () => 1_000,
      fetch: globalThis.fetch,
    })

    const pendingToken = core.token("work", ["sql"], SIGNAL)
    await started
    const pendingRevoke = core.revoke("work")
    releaseSet()
    await expect(pendingToken).rejects.toMatchObject({ code: "AUTH_REQUIRED" })
    await pendingRevoke
    expect(core.summary("work")).toBeUndefined()
  })

  it("detects cold-process userId/roleGroupId replacement and clears other hosts on replacedSignIn && isOwnRotation", async () => {
    // 1. Cold-process userId change on same host bumps epoch, calls onRevoke, clears old userName.
    {
      const revoked: string[] = []
      const map = new Map<string, unknown>([
        [SIGN_INS_KEY, { version: 1, accounts: { work: { host: HOST_A, userId: "42", userName: "ana@example.com" } } }],
      ])
      const summaries = new SignInSummaries({ get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) })
      await summaries.load()
      const core = new AuthCore({
        options: singleOptions(),
        credentials: { read: async () => undefined },
        summaries,
        env: {},
        now: () => 1_000,
        fetch: globalThis.fetch,
        onRevoke: (alias) => revoked.push(alias),
      })
      const credB: HostCredential = {
        type: "oauth",
        methodID: "databricks",
        access: "example-b",
        refresh: "example-rb",
        expires: 5_000,
        metadata: signInMetadata({ host: HOST_A, clientId: "client-id-1234", scopes: "fine", requestedScopes: ["sql"], grantedScopes: ["sql"], generation: 1_000, userId: "99" }),
      }
      expect(await core.remember("work", credB, "read")).toBe(true)
      expect(core.identityEpoch("work")).toBe(1)
      expect(revoked).toEqual(["work"])
      expect(core.summary("work")).toEqual({ host: HOST_A, userId: "99" })
    }

    // 2. Cold-process roleGroupId change on same host (no userId in metadata) clears old identity.
    {
      const revoked: string[] = []
      const map = new Map<string, unknown>([
        [SIGN_INS_KEY, { version: 1, accounts: { work: { host: HOST_A, roleGroupId: "111", userId: "42", userName: "ana@example.com" } } }],
      ])
      const summaries = new SignInSummaries({ get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) })
      await summaries.load()
      const core = new AuthCore({
        options: singleOptions(),
        credentials: { read: async () => undefined },
        summaries,
        env: {},
        now: () => 1_000,
        fetch: globalThis.fetch,
        onRevoke: (alias) => revoked.push(alias),
      })
      const credRoleB: HostCredential = {
        type: "oauth",
        methodID: "databricks",
        access: "example-role-b",
        refresh: "example-role-rb",
        expires: 5_000,
        metadata: signInMetadata({ host: HOST_A, clientId: "client-id-1234", scopes: "fine", requestedScopes: ["sql"], grantedScopes: ["sql"], generation: 1_000, roleGroupId: "222" }),
      }
      expect(await core.remember("work", credRoleB, "read")).toBe(true)
      expect(core.identityEpoch("work")).toBe(1)
      expect(revoked).toEqual(["work"])
      expect(core.summary("work")).toEqual({ host: HOST_A, roleGroupId: "222" })
    }

    // 3. replacedSignIn && isOwnRotation clears another host's refresh entry while keeping key.
    {
      const staleHostCred: HostCredential = {
        type: "oauth",
        methodID: "databricks",
        access: "example-a",
        refresh: "example-ra",
        expires: 500,
        metadata: signInMetadata({ host: HOST_A, clientId: "client-id-1234", scopes: "fine", requestedScopes: ["sql"], grantedScopes: ["sql"], generation: 1_000 }),
      }
      const newHostCred: HostCredential = {
        ...staleHostCred,
        metadata: signInMetadata({ host: HOST_B, clientId: "client-id-1234", scopes: "fine", requestedScopes: ["sql"], grantedScopes: ["sql"], generation: 2_000 }),
      }
      // Seed HOST_A entry and summary (simulating a stale cross-host state) before rotating HOST_B.
      const summaries = new SignInSummaries(undefined)
      await summaries.remember("work", { host: HOST_A })
      const core = new AuthCore({
        options: singleOptions(),
        credentials: { read: async () => undefined },
        summaries,
        env: {},
        now: () => 1_000,
        fetch: (async () =>
          new Response(JSON.stringify({ access_token: "example-rot-b", refresh_token: "example-rot-rb", expires_in: 3600, scope: "sql" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })) as unknown as typeof globalThis.fetch,
      })
      core.refreshes.latest.set(refreshKey("work", HOST_A), { credential: staleHostCred, generation: 1_000 })
      await core.refresh("work", newHostCred)
      expect(core.refreshes.latest.has(refreshKey("work", HOST_A))).toBe(false)
      expect(core.refreshes.latest.has(refreshKey("work", HOST_B))).toBe(true)
    }
  })

  it("re-fetches /Me in eventsList when cached sources.json disagrees with SignInSummaries and rejects old user's cursor", async () => {
    let meCalls = 0
    const summaries = new SignInSummaries(undefined)
    await summaries.rememberIdentity("work", { host: HOST_A, userId: "42", userName: "ana@example.com" })
    const records = memoryRecords([{ account: "work", host: HOST_A, record: { userId: "42", userName: "ana@example.com", at: NOW } }])
    const historyFor = (userId: number): HistoryQuery => ({
      queryId: "q-1",
      status: "FINISHED",
      statementType: "SELECT",
      warehouseId: "wh-1",
      userId,
      userName: userId === 42 ? "ana@example.com" : "bob@example.com",
      queryStartTimeMs: END - 1_000,
      queryEndTimeMs: END,
      isFinal: true,
      rowsProduced: 1,
    })
    let activeUser = { id: "42", userName: "ana@example.com" }
    const deps = {
      options: singleOptions(),
      auth: {
        account: () => ({ alias: "work", mode: "pat", host: HOST_A, cloud: "aws", features: [], enforcement: "identity" }),
        accounts: () => [{ alias: "work", mode: "pat", host: HOST_A, cloud: "aws", features: [], enforcement: "identity" }],
        token: async () => ({ accessToken: "tok", expiresAt: NOW + 3_600_000, scopes: ["sql"], host: HOST_A }),
        summary: (alias: string) => summaries.get(alias),
        identityEpoch: () => 0,
        recordIdentity: async (alias: string, identity: { host: string; userId: string; userName?: string }) =>
          summaries.rememberIdentity(alias, identity),
      },
      databricks: {
        me: async () => {
          meCalls += 1
          return { ...activeUser, displayName: "User" }
        },
        history: async () => ({ items: [historyFor(Number(activeUser.id))] }),
      },
      reads: { prepare: async () => { throw new Error("unused") } },
      ledger: { totals: async () => ({ startsToday: 0, dbuHoursToday: 0, startsSession: 0, dbuHoursSession: 0, estimate: true }), charge: async () => ({ recorded: true, totals: { startsToday: 0, dbuHoursToday: 0, startsSession: 0, dbuHoursSession: 0, estimate: true } }), starts: async () => [] },
      clock: { now: () => NOW, uuid: () => "id" },
    } as unknown as Deps
    useRecords(deps, records)

    const pageA = (await eventsList({ source: "queries", account: "work" }, baseCall, deps)) as { cursor: string }
    expect(meCalls).toBe(0)

    // User B takes over the same host; summary updates, while sources.json still has User A.
    activeUser = { id: "99", userName: "bob@example.com" }
    await summaries.rememberIdentity("work", { host: HOST_A, userId: "99", userName: "bob@example.com" })

    await expect(eventsList({ source: "queries", account: "work", cursor: pageA.cursor }, baseCall, deps)).rejects.toMatchObject({ code: "CURSOR_INVALID" })
    expect(meCalls).toBe(1)
    expect(records.get("work", HOST_A)?.userId).toBe("99")
  })

  it("prevents delimiter collision in dependency/path cache keys, owner addresses, and CLI config file keys", async () => {
    expect(addressOf("a@b\u00001")).toBeUndefined()

    let tableReads = 0
    const databricks = {
      getTable: async (_account: string, fullName: string) => {
        tableReads += 1
        return { fullName, tableType: "MANAGED", columns: [] } as TableInfo
      },
    } as unknown as DatabricksPort
    const a1 = analyzeRead("SELECT 1 FROM main.a.b")
    const a2 = analyzeRead("SELECT 1 FROM main.`a|b`.c")
    if (!a1.ok || !a2.ok) throw new Error("expected valid reads")
    const ports = { options: singleOptions(), databricks, now: () => NOW }

    await resolveRead({ ports, account: "work", host: HOST_A, userId: "42|main.a", analysis: a1, depth: 2 }, SIGNAL)
    await resolveRead({ ports, account: "work", host: HOST_A, userId: "42", analysis: a2, depth: 2 }, SIGNAL)
    expect(tableReads).toBe(2)

    const cache = tokenCache()
    let cliCalls = 0
    const runCli = async () => ({
      code: 0,
      stdout: JSON.stringify({ access_token: `cli-${++cliCalls}`, expiry: new Date(NOW + 3_600_000).toISOString() }),
      stderr: "",
    })
    const c1 = await cliToken({
      alias: "work",
      settings: { alias: "work", mode: "cli", host: HOST_A, profile: "p1", features: [], scopes: "fine" },
      env: { DATABRICKS_CONFIG_FILE: "/tmp/cfg-a" },
      now: () => NOW,
      signal: SIGNAL,
      cache,
      run: runCli,
    })
    const c2 = await cliToken({
      alias: "work",
      settings: { alias: "work", mode: "cli", host: HOST_A, profile: "p1", features: [], scopes: "fine" },
      env: { DATABRICKS_CONFIG_FILE: "/tmp/cfg-b" },
      now: () => NOW,
      signal: SIGNAL,
      cache,
      run: runCli,
    })
    expect([c1.accessToken, c2.accessToken]).toEqual(["cli-1", "cli-2"])
  })

  it("resolves omitted account from sole active fallback account when options.accounts is absent", () => {
    const soleAuth = {
      accounts: () => [{ alias: "solo", mode: "interactive" as const, host: HOST_A, cloud: "aws" as const, features: [], enforcement: "identity" as const }],
    }
    expect(accountOf({}, { options: emptyOptions(), auth: soleAuth } as unknown as Deps)).toBe("solo")
    expect(sourceAccountOf(emptyOptions().accounts, undefined, soleAuth)).toBe("solo")
  })

  it("preserves userId and userName across token refresh and scopes refresh state by alias+host", async () => {
    const state = refreshState()
    const makeCred = (host: string, refresh: string, userId: string, userName: string): HostCredential => ({
      type: "oauth",
      methodID: "databricks",
      refresh,
      access: "old",
      expires: NOW + 60_000,
      metadata: signInMetadata({
        host,
        clientId: "client-id-1234",
        scopes: "fine",
        requestedScopes: ["sql"],
        grantedScopes: ["sql"],
        generation: 100,
        userId,
        userName,
      }),
    })
    let counter = 0
    const fetch = (async () =>
      new Response(
        JSON.stringify({ access_token: `acc-${++counter}`, refresh_token: `ref-${counter}`, expires_in: 3600, scope: "sql" }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as unknown as typeof globalThis.fetch

    const r1 = await refreshSignIn({ alias: "work", name: "Databricks (work)", credential: makeCred(HOST_A, "old-a", "42", "ana@example.com"), fetch, now: () => NOW, state })
    const r2 = await refreshSignIn({ alias: "work", name: "Databricks (work)", credential: makeCred(HOST_B, "old-b", "99", "bob@example.com"), fetch, now: () => NOW, state })

    expect(readSignIn(r1.metadata)?.userId).toBe("42")
    expect(readSignIn(r1.metadata)?.userName).toBe("ana@example.com")
    expect(readSignIn(r2.metadata)?.userId).toBe("99")
    expect(readSignIn(r2.metadata)?.userName).toBe("bob@example.com")
    expect(state.latest.has(refreshKey("work", HOST_A))).toBe(true)
    expect(state.latest.has(refreshKey("work", HOST_B))).toBe(true)
  })
})

describe("host- and identity-scoped caches and spend ledger", () => {
  it("isolates tokenCache across hosts, clientIds and CLI profiles sharing one alias", async () => {
    const cache = tokenCache()
    let m2mCalls = 0
    const fetch = (async () =>
      new Response(JSON.stringify({ access_token: `m2m-${++m2mCalls}`, expires_in: 3600, scope: "sql" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof globalThis.fetch

    const t1 = await m2mToken({
      alias: "work",
      settings: { alias: "work", mode: "m2m", host: HOST_A, clientId: "client-aaaa", clientSecretEnv: "SEC", features: [], scopes: "fine" },
      env: { SEC: "secret" },
      scopes: ["sql"],
      fetch,
      now: () => NOW,
      signal: SIGNAL,
      cache,
    })
    const t2 = await m2mToken({
      alias: "work",
      settings: { alias: "work", mode: "m2m", host: HOST_B, clientId: "client-aaaa", clientSecretEnv: "SEC", features: [], scopes: "fine" },
      env: { SEC: "secret" },
      scopes: ["sql"],
      fetch,
      now: () => NOW,
      signal: SIGNAL,
      cache,
    })
    const t3 = await m2mToken({
      alias: "work",
      settings: { alias: "work", mode: "m2m", host: HOST_A, clientId: "client-bbbb", clientSecretEnv: "SEC", features: [], scopes: "fine" },
      env: { SEC: "secret" },
      scopes: ["sql"],
      fetch,
      now: () => NOW,
      signal: SIGNAL,
      cache,
    })
    expect([t1.accessToken, t2.accessToken, t3.accessToken]).toEqual(["m2m-1", "m2m-2", "m2m-3"])

    let cliCalls = 0
    const runCli = async () => ({
      code: 0,
      stdout: JSON.stringify({ access_token: `cli-${++cliCalls}`, expiry: new Date(NOW + 3_600_000).toISOString() }),
      stderr: "",
    })
    const c1 = await cliToken({
      alias: "work",
      settings: { alias: "work", mode: "cli", host: HOST_A, profile: "p1", features: [], scopes: "fine" },
      env: {},
      now: () => NOW,
      signal: SIGNAL,
      cache,
      run: runCli,
    })
    const c2 = await cliToken({
      alias: "work",
      settings: { alias: "work", mode: "cli", host: HOST_B, profile: "p1", features: [], scopes: "fine" },
      env: {},
      now: () => NOW,
      signal: SIGNAL,
      cache,
      run: runCli,
    })
    const c3 = await cliToken({
      alias: "work",
      settings: { alias: "work", mode: "cli", host: HOST_A, profile: "p2", features: [], scopes: "fine" },
      env: {},
      now: () => NOW,
      signal: SIGNAL,
      cache,
      run: runCli,
    })
    expect([c1.accessToken, c2.accessToken, c3.accessToken]).toEqual(["cli-1", "cli-2", "cli-3"])
  })

  it("isolates dependency and SQL path TTL caches across host, roleGroupId and userId", async () => {
    let tableReads = 0
    let pathReads = 0
    const table: TableInfo = { fullName: "main.sales.orders", tableType: "MANAGED", columns: [] }
    const databricks = {
      getTable: async () => {
        tableReads += 1
        return table
      },
      submit: async () => ({ statementId: `p-${++pathReads}`, state: "SUCCEEDED", rows: [["system.builtin"]] }),
    } as unknown as DatabricksPort

    const analysis = analyzeRead("SELECT 1 FROM main.sales.orders")
    if (!analysis.ok) throw new Error("expected valid read")
    const ports = { options: singleOptions(), databricks, now: () => NOW }

    await resolveRead({ ports, account: "work", host: HOST_A, roleGroupId: "1", userId: "42", analysis, depth: 2 }, SIGNAL)
    await resolveRead({ ports, account: "work", host: HOST_A, roleGroupId: "1", userId: "42", analysis, depth: 2 }, SIGNAL)
    expect(tableReads).toBe(1)

    await resolveRead({ ports, account: "work", host: HOST_B, roleGroupId: "1", userId: "42", analysis, depth: 2 }, SIGNAL)
    await resolveRead({ ports, account: "work", host: HOST_A, roleGroupId: "2", userId: "42", analysis, depth: 2 }, SIGNAL)
    await resolveRead({ ports, account: "work", host: HOST_A, roleGroupId: "1", userId: "99", analysis, depth: 2 }, SIGNAL)
    expect(tableReads).toBe(4)

    const pathPorts = { databricks, now: () => NOW }
    await sessionPath(pathPorts, { account: "work", host: HOST_A, roleGroupId: "1", userId: "42", warehouseId: "wh-1", sessionID: "s" }, SIGNAL)
    await sessionPath(pathPorts, { account: "work", host: HOST_A, roleGroupId: "1", userId: "42", warehouseId: "wh-1", sessionID: "s" }, SIGNAL)
    expect(pathReads).toBe(1)

    await sessionPath(pathPorts, { account: "work", host: HOST_B, roleGroupId: "1", userId: "42", warehouseId: "wh-1", sessionID: "s" }, SIGNAL)
    await sessionPath(pathPorts, { account: "work", host: HOST_A, roleGroupId: "2", userId: "42", warehouseId: "wh-1", sessionID: "s" }, SIGNAL)
    await sessionPath(pathPorts, { account: "work", host: HOST_A, roleGroupId: "1", userId: "99", warehouseId: "wh-1", sessionID: "s" }, SIGNAL)
    expect(pathReads).toBe(4)
  })

  it("writes host and userId on spend.jsonl entries and still reads legacy lines without them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "databricks-ledger-"))
    tempDirs.push(dir)
    const file = join(dir, "spend.jsonl")
    writeFileSync(
      file,
      `${JSON.stringify({ at: new Date(NOW).toISOString(), account: "work", warehouseId: "wh-1", kind: "start", dbuHours: 0.5 })}\n`,
    )
    const ledger = createLedger({ path: file, now: () => new Date(NOW) })
    await ledger.reserve!({ account: "work", host: HOST_A, userId: "42", warehouseId: "wh-1", kind: "reservation", dbuHours: 1.0, reservationId: "res-1" })
    await ledger.settle!({ account: "work", warehouseId: "wh-1", reservationId: "res-1", reservedDbuHours: 1.0, dbuHours: 0.4 })

    const lines = readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>)
    expect(lines).toHaveLength(3)
    expect(lines[0]).not.toHaveProperty("host")
    expect(lines[1]).toMatchObject({ kind: "reservation", host: HOST_A, userId: "42" })
    expect(lines[2]).toMatchObject({ kind: "settlement", host: HOST_A, userId: "42" })

    const totals = await ledger.totals("work")
    expect(totals.startsToday).toBe(1)
    expect(totals.dbuHoursToday).toBeCloseTo(0.9, 6)
  })
})
