/**
 * Mandatory user-set daily limits for `databricks.saved`:
 * - no default for `maxSavedReadsPerDay` or `maxRunSize`
 * - per-account own-property overrides disable fallback to top-level options (matching plugin-contract)
 * - persisted `kind: "saved-read"` entries per `(account, host)` and UTC day in `$XDG_STATE_HOME/databricks/spend.jsonl`
 *   with `0700`/`0600` modes and `O_NOFOLLOW`, appended before submit
 * - UTC midnight rollover and fail-closed unknown warehouse size checks
 */
import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { loadOptions, type Options } from "../../src/options.js"
import { createLedger, defaultLedgerPath, utcDay } from "../../src/provider/ledger.js"
import { createReadGuard } from "../../src/provider/guards/read.js"
import { savedRead } from "../../src/handlers/sources/saved.js"
import type { Deps } from "../../src/handlers/deps.js"
import type { Warehouse } from "../../src/ports.js"

const SQL = "SELECT 1"
const SHA = createHash("sha256").update(SQL).digest("hex")
const SCOPE = { queries: [`q1#${SHA}`] }
const HOST_A = "https://dbc-alpha.cloud.databricks.com"
const HOST_B = "https://dbc-beta.cloud.databricks.com"

const smallWarehouse: Warehouse = {
  id: "wh-small",
  name: "small",
  state: "RUNNING",
  warehouseType: "PRO",
  serverless: true,
  clusterSize: "Small",
  autoStopMins: 5,
  minNumClusters: 1,
  maxNumClusters: 1,
}

const call = (account = "work") => ({
  sessionID: "s1",
  agent: "a1",
  messageID: "m1",
  id: "c1",
  signal: new AbortController().signal,
  account,
})

let stateHome = ""
let prevXdg: string | undefined

beforeEach(() => {
  prevXdg = process.env.XDG_STATE_HOME
  stateHome = mkdtempSync(join(tmpdir(), "databricks-saved-limit-"))
  process.env.XDG_STATE_HOME = stateHome
})

afterEach(() => {
  if (prevXdg === undefined) delete process.env.XDG_STATE_HOME
  else process.env.XDG_STATE_HOME = prevXdg
  if (stateHome) rmSync(stateHome, { recursive: true, force: true })
})

function makeDeps(input: {
  readonly options: Options
  readonly account?: string
  readonly host?: string
  readonly nowMs: number
  readonly warehouse?: Warehouse
  readonly onSubmit?: () => Promise<unknown> | unknown
  readonly mockPrepare?: boolean
  readonly ledger?: Deps["ledger"]
}): { readonly deps: Deps; readonly counts: { getQuery: number; getWarehouse: number; submit: number } } {
  const host = input.host ?? HOST_A
  const warehouse = input.warehouse ?? smallWarehouse
  const counts = { getQuery: 0, getWarehouse: 0, submit: 0 }
  const clock = { now: () => input.nowMs, uuid: () => `uuid-${counts.submit + 1}` }
  const ledger = input.ledger ?? createLedger({ now: () => new Date(input.nowMs) })
  const auth: Deps["auth"] = {
    accounts: () => [],
    account: (alias?: string) => ({
      alias: alias ?? input.account ?? "work",
      mode: "pat",
      host,
      cloud: "aws",
      features: [],
      enforcement: "identity",
    }),
    token: async () => ({
      accessToken: "example-token",
      expiresAt: Number.MAX_SAFE_INTEGER,
      scopes: ["sql", "unity-catalog", "openid"],
      host,
    }),
  }
  const databricks = {
    getQuery: async () => {
      counts.getQuery += 1
      return { id: "q1", name: "Orders", warehouseId: warehouse.id, queryText: SQL }
    },
    getWarehouse: async () => {
      counts.getWarehouse += 1
      return warehouse
    },
    submit: async () => {
      counts.submit += 1
      if (input.onSubmit !== undefined) return await input.onSubmit()
      return {
        statementId: `stmt-${counts.submit}`,
        state: "SUCCEEDED" as const,
        manifest: { columns: [{ name: "count", typeName: "BIGINT", typeText: "bigint", position: 0 }], totalRowCount: 1 },
        rows: [["42"]],
      }
    },
    getChunk: async () => ({ chunkIndex: 1 }),
  } as unknown as Deps["databricks"]
  const reads = input.mockPrepare === false
    ? createReadGuard({ options: input.options, auth, databricks, ledger, clock })
    : ({
        prepare: async (request: { sql: string; warehouse?: string }) => ({
          sent: request.sql,
          warehouseId: request.warehouse ?? warehouse.id,
          catalog: "main",
          schema: "default",
          warehouse,
          tables: [],
          enforcement: "identity" as const,
          warnings: [],
        }),
      } as unknown as Deps["reads"])
  const deps: Deps = {
    options: input.options,
    access: input.options.access,
    auth,
    databricks,
    reads,
    ledger,
    clock,
  }
  return { deps, counts }
}

function readLedgerLines(): Record<string, unknown>[] {
  const path = defaultLedgerPath()
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

describe("databricks.saved mandatory user-set daily limits", () => {
  it("refuses immediately without submitting when maxSavedReadsPerDay is unset", async () => {
    const { deps, counts } = makeDeps({
      options: loadOptions({ maxRunSize: "Small", accounts: { work: {} } }),
      nowMs: Date.UTC(2026, 11, 28, 12, 0, 0),
    })
    const error = (await savedRead(deps, { account: "work", scope: SCOPE }, call()).catch((caught: unknown) => caught)) as {
      code: string
      message: string
    }
    expect(error.code).toBe("PERMISSION_DENIED")
    expect(error.message).toContain("maxSavedReadsPerDay")
    expect(error.message).toContain("options.accounts.work")
    expect(counts).toEqual({ getQuery: 0, getWarehouse: 0, submit: 0 })
  })

  it("refuses immediately without submitting when maxRunSize is unset", async () => {
    const { deps, counts } = makeDeps({
      options: loadOptions({ maxSavedReadsPerDay: 5, accounts: { work: {} } }),
      nowMs: Date.UTC(2026, 11, 28, 12, 0, 0),
    })
    const error = (await savedRead(deps, { account: "work", scope: SCOPE }, call()).catch((caught: unknown) => caught)) as {
      code: string
      message: string
    }
    expect(error.code).toBe("PERMISSION_DENIED")
    expect(error.message).toContain("maxRunSize")
    expect(error.message).toContain("options.accounts.work")
    expect(counts).toEqual({ getQuery: 0, getWarehouse: 0, submit: 0 })
  })

  it("accepts explicit top-level values and explicit per-account values", async () => {
    const now = Date.UTC(2026, 11, 28, 12, 0, 0)
    const top = makeDeps({
      options: loadOptions({ maxSavedReadsPerDay: 2, maxRunSize: "Small", accounts: { work: {} } }),
      nowMs: now,
    })
    const topAnswer = await savedRead(top.deps, { account: "work", scope: SCOPE }, call("work"))
    expect(topAnswer.trust).toBe("untrusted")
    expect(top.counts.submit).toBe(1)

    const acct = makeDeps({
      options: loadOptions({ accounts: { analytics: { maxSavedReadsPerDay: 2, maxRunSize: "Small" } } }),
      account: "analytics",
      nowMs: now,
    })
    const acctAnswer = await savedRead(acct.deps, { account: "analytics", scope: SCOPE }, call("analytics"))
    expect(acctAnswer.trust).toBe("untrusted")
    expect(acct.counts.submit).toBe(1)
  })

  it("disables fallback to top-level when accounts.<alias> overrides with 0 or empty string", async () => {
    const now = Date.UTC(2026, 11, 28, 12, 0, 0)

    const zeroOverride = makeDeps({
      options: loadOptions({
        maxSavedReadsPerDay: 10,
        maxRunSize: "Small",
        accounts: { work: { maxSavedReadsPerDay: 0 } },
      }),
      nowMs: now,
    })
    const zeroError = (await savedRead(zeroOverride.deps, { account: "work", scope: SCOPE }, call()).catch((caught: unknown) => caught)) as {
      code: string
      message: string
    }
    expect(zeroError.code).toBe("PERMISSION_DENIED")
    expect(zeroError.message).toContain("maxSavedReadsPerDay")
    expect(zeroOverride.counts.submit).toBe(0)

    const rawEmptySize = {
      ...loadOptions({ maxSavedReadsPerDay: 10, maxRunSize: "Small", accounts: { work: {} } }),
      accounts: { work: { mode: "interactive" as const, scopes: "fine" as const, features: [], maxRunSize: "" } },
    } as unknown as Options
    const emptyOverride = makeDeps({ options: rawEmptySize, nowMs: now })
    const emptyError = (await savedRead(emptyOverride.deps, { account: "work", scope: SCOPE }, call()).catch((caught: unknown) => caught)) as {
      code: string
      message: string
    }
    expect(emptyError.code).toBe("PERMISSION_DENIED")
    expect(emptyError.message).toContain("maxRunSize")
    expect(emptyOverride.counts.submit).toBe(0)

    const rawZeroStr = {
      ...loadOptions({ maxSavedReadsPerDay: 10, maxRunSize: "Small", accounts: { work: {} } }),
      accounts: { work: { mode: "interactive" as const, scopes: "fine" as const, features: [], maxSavedReadsPerDay: "0" } },
    } as unknown as Options
    const strOverride = makeDeps({ options: rawZeroStr, nowMs: now })
    const strError = (await savedRead(strOverride.deps, { account: "work", scope: SCOPE }, call()).catch((caught: unknown) => caught)) as {
      code: string
      message: string
    }
    expect(strError.code).toBe("PERMISSION_DENIED")
    expect(strError.message).toContain("maxSavedReadsPerDay")
    expect(strOverride.counts.submit).toBe(0)
  })

  it("persists saved-read entries before submit across restarts with 0700/0600 permissions", async () => {
    const now = Date.UTC(2026, 11, 28, 12, 0, 0)
    const options = loadOptions({ accounts: { work: { maxSavedReadsPerDay: 2, maxRunSize: "Small" } } })
    let sawPersistedBeforeSubmit = false

    const first = makeDeps({
      options,
      nowMs: now,
      onSubmit: () => {
        const lines = readLedgerLines().filter((entry) => entry.kind === "saved-read")
        sawPersistedBeforeSubmit = lines.length === 1 && lines[0]?.dbuHours === 0
        throw new Error("simulated crash after submit")
      },
    })
    await expect(savedRead(first.deps, { account: "work", scope: SCOPE }, call())).rejects.toBeDefined()
    expect(sawPersistedBeforeSubmit).toBe(true)

    const ledgerPath = defaultLedgerPath()
    expect(statSync(dirname(ledgerPath)).mode & 0o777).toBe(0o700)
    expect(statSync(ledgerPath).mode & 0o777).toBe(0o600)

    // Simulated restart: fresh ledger and deps reading the same isolated XDG_STATE_HOME.
    const second = makeDeps({ options, nowMs: now + 60_000 })
    const secondAnswer = await savedRead(second.deps, { account: "work", scope: SCOPE }, call())
    expect(secondAnswer.trust).toBe("untrusted")

    const third = makeDeps({ options, nowMs: now + 120_000 })
    const thirdError = (await savedRead(third.deps, { account: "work", scope: SCOPE }, call()).catch((caught: unknown) => caught)) as {
      code: string
      message: string
    }
    expect(thirdError.code).toBe("BUDGET_EXCEEDED")
    expect(thirdError.message).toContain("2/2")
    expect(thirdError.message).toContain(utcDay(new Date(now)))
    expect(third.counts.submit).toBe(0)
  })

  it("rolls over on the next UTC day and scopes counts per (account, host)", async () => {
    const endOfDay = Date.UTC(2026, 11, 28, 23, 59, 59)
    const nextDay = Date.UTC(2026, 11, 29, 0, 0, 0)
    const options = loadOptions({ accounts: { work: { maxSavedReadsPerDay: 1, maxRunSize: "Small" } } })

    const first = makeDeps({ options, host: "https://DBC-ALPHA.cloud.databricks.com/", nowMs: endOfDay })
    await savedRead(first.deps, { account: "work", scope: SCOPE }, call("work"))

    const blockedSameHost = makeDeps({ options, host: HOST_A, nowMs: endOfDay })
    const blocked = (await savedRead(blockedSameHost.deps, { account: "work", scope: SCOPE }, call("work")).catch((caught: unknown) => caught)) as {
      code: string
    }
    expect(blocked.code).toBe("BUDGET_EXCEEDED")
    expect(blockedSameHost.counts.submit).toBe(0)

    const otherHost = makeDeps({ options, host: HOST_B, nowMs: endOfDay })
    const otherHostAnswer = await savedRead(otherHost.deps, { account: "work", scope: SCOPE }, call("work"))
    expect(otherHostAnswer.trust).toBe("untrusted")

    const rolled = makeDeps({ options, host: HOST_A, nowMs: nextDay })
    const rolledAnswer = await savedRead(rolled.deps, { account: "work", scope: SCOPE }, call("work"))
    expect(rolledAnswer.trust).toBe("untrusted")
  })

  it("fails closed when warehouse size is unknown or above maxRunSize without consuming quota", async () => {
    const now = Date.UTC(2026, 11, 28, 12, 0, 0)
    const options = loadOptions({ accounts: { work: { maxSavedReadsPerDay: 1, maxRunSize: "Small" } } })
    const unknownWarehouse: Warehouse = { ...smallWarehouse, clusterSize: "Mystery-Size" }
    const largeWarehouse: Warehouse = { ...smallWarehouse, clusterSize: "Large" }

    const unknownSaved = makeDeps({ options, nowMs: now, warehouse: unknownWarehouse })
    const unknownErr = (await savedRead(unknownSaved.deps, { account: "work", scope: SCOPE }, call()).catch((caught: unknown) => caught)) as {
      code: string
      message: string
    }
    expect(unknownErr.code).toBe("PERMISSION_DENIED")
    expect(unknownErr.message).toContain("unknown size")
    expect(unknownSaved.counts.submit).toBe(0)

    // Also verify read guard itself fails closed on unknown size when maxRunSize is set.
    const guardRun = makeDeps({ options, nowMs: now, warehouse: unknownWarehouse, mockPrepare: false })
    await expect(
      guardRun.deps.reads.prepare(
        { account: "work", sql: SQL, warehouse: unknownWarehouse.id, runningOnly: true, tool: "saved_read", sessionID: "s1" },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: "RUN_SIZE_REFUSED" })

    const largeSaved = makeDeps({ options, nowMs: now, warehouse: largeWarehouse })
    const largeErr = (await savedRead(largeSaved.deps, { account: "work", scope: SCOPE }, call()).catch((caught: unknown) => caught)) as {
      code: string
    }
    expect(largeErr.code).toBe("PERMISSION_DENIED")
    expect(largeSaved.counts.submit).toBe(0)

    // Quota must remain unconsumed after both refusals.
    const ok = makeDeps({ options, nowMs: now, warehouse: smallWarehouse })
    const answer = await savedRead(ok.deps, { account: "work", scope: SCOPE }, call())
    expect(answer.trust).toBe("untrusted")
    expect(ok.counts.submit).toBe(1)
  })

  it("refuses a symlinked spend.jsonl via O_NOFOLLOW", async () => {
    const ledgerPath = defaultLedgerPath()
    const target = join(stateHome, "elsewhere.jsonl")
    writeFileSync(target, "")
    mkdirSync(dirname(ledgerPath), { recursive: true, mode: 0o700 })
    chmodSync(dirname(ledgerPath), 0o700)
    symlinkSync(target, ledgerPath)

    const ledger = createLedger({ now: () => new Date(Date.UTC(2026, 11, 28, 12, 0, 0)) })
    await expect(
      ledger.reserveSavedRead!({ account: "work", host: HOST_A, warehouseId: "wh-small", limit: 5 }),
    ).rejects.toMatchObject({ code: "ELOOP" })
  })

  it("fails closed on non-ENOENT read errors for spend.jsonl instead of counting 0 reads", async () => {
    const now = Date.UTC(2026, 11, 28, 12, 0, 0)
    const ledgerPath = defaultLedgerPath()
    // Replacing spend.jsonl with a directory triggers EISDIR even when running as root.
    mkdirSync(ledgerPath, { recursive: true, mode: 0o700 })
    chmodSync(dirname(ledgerPath), 0o700)

    const ledger = createLedger({ now: () => new Date(now) })
    await expect(
      ledger.reserveSavedRead!({ account: "work", host: HOST_A, warehouseId: "wh-small", limit: 5 }),
    ).rejects.toMatchObject({ code: "EISDIR" })

    const options = loadOptions({ accounts: { work: { maxSavedReadsPerDay: 5, maxRunSize: "Small" } } })
    const run = makeDeps({ options, nowMs: now, ledger })
    const error = (await savedRead(run.deps, { account: "work", scope: SCOPE }, call()).catch((caught: unknown) => caught)) as {
      code: string
    }
    expect(error.code).toBe("UNAVAILABLE")
    expect(run.counts.submit).toBe(0)
  })

  it("allows only one concurrent reserveSavedRead call against cap 1", async () => {
    const now = Date.UTC(2026, 11, 28, 12, 0, 0)
    const ledgerA = createLedger({ now: () => new Date(now) })
    const ledgerB = createLedger({ now: () => new Date(now) })
    const [first, second] = await Promise.all([
      ledgerA.reserveSavedRead!({ account: "work", host: HOST_A, warehouseId: "wh-small", limit: 1 }),
      ledgerB.reserveSavedRead!({ account: "work", host: HOST_A, warehouseId: "wh-small", limit: 1 }),
    ])
    const allowedCount = [first.allowed, second.allowed].filter(Boolean).length
    expect(allowedCount).toBe(1)
    expect(readLedgerLines().filter((entry) => entry.kind === "saved-read")).toHaveLength(1)
  })

  it("releases DBU reservation when reserveSavedRead refuses or throws, and retains it if submit throws", async () => {
    const now = Date.UTC(2026, 11, 28, 12, 0, 0)
    const options = loadOptions({ accounts: { work: { maxSavedReadsPerDay: 1, maxRunSize: "Small" } } })

    const ok = makeDeps({ options, nowMs: now })
    await savedRead(ok.deps, { account: "work", scope: SCOPE }, call())
    const afterFirst = await ok.deps.ledger.totals("work")

    const overCap = makeDeps({ options, nowMs: now })
    const err = (await savedRead(overCap.deps, { account: "work", scope: SCOPE }, call()).catch((caught: unknown) => caught)) as {
      code: string
    }
    expect(err.code).toBe("BUDGET_EXCEEDED")
    const afterOverCap = await overCap.deps.ledger.totals("work")
    expect(afterOverCap.dbuHoursToday).toBeCloseTo(afterFirst.dbuHoursToday, 12)
    expect(overCap.counts.submit).toBe(0)

    const throwingLedger = createLedger({ now: () => new Date(now) })
    const failReserve = makeDeps({
      options,
      nowMs: now,
      ledger: {
        ...throwingLedger,
        reserveSavedRead: async () => {
          throw new Error("simulated ledger failure")
        },
      },
    })
    const reserveErr = (await savedRead(failReserve.deps, { account: "work", scope: SCOPE }, call()).catch((caught: unknown) => caught)) as {
      code: string
    }
    expect(reserveErr.code).toBe("UNAVAILABLE")
    const afterReserveErr = await throwingLedger.totals("work")
    expect(afterReserveErr.dbuHoursToday).toBeCloseTo(afterFirst.dbuHoursToday, 12)
    expect(failReserve.counts.submit).toBe(0)

    // When submit throws after the slot is persisted, both the slot and DBU reservation stay recorded.
    const crashOptions = loadOptions({ accounts: { crash: { maxSavedReadsPerDay: 1, maxRunSize: "Small" } } })
    const submitCrash = makeDeps({
      options: crashOptions,
      account: "crash",
      nowMs: now,
      onSubmit: () => {
        throw new Error("simulated network drop after submit")
      },
    })
    await expect(savedRead(submitCrash.deps, { account: "crash", scope: SCOPE }, call("crash"))).rejects.toBeDefined()
    const crashTotals = await submitCrash.deps.ledger.totals("crash")
    expect(crashTotals.dbuHoursToday).toBeGreaterThan(0)
    expect(readLedgerLines().filter((entry) => entry.kind === "saved-read" && entry.account === "crash")).toHaveLength(1)
  })

  it("keeps independent UTC-day caps for two accounts on the same host", async () => {
    const now = Date.UTC(2026, 11, 28, 12, 0, 0)
    const options = loadOptions({
      accounts: {
        work: { maxSavedReadsPerDay: 1, maxRunSize: "Small" },
        personal: { maxSavedReadsPerDay: 1, maxRunSize: "Small" },
      },
    })

    const workFirst = makeDeps({ options, account: "work", host: HOST_A, nowMs: now })
    await savedRead(workFirst.deps, { account: "work", scope: SCOPE }, call("work"))

    const workSecond = makeDeps({ options, account: "work", host: HOST_A, nowMs: now })
    const workBlocked = (await savedRead(workSecond.deps, { account: "work", scope: SCOPE }, call("work")).catch((caught: unknown) => caught)) as {
      code: string
    }
    expect(workBlocked.code).toBe("BUDGET_EXCEEDED")
    expect(workSecond.counts.submit).toBe(0)

    const personalFirst = makeDeps({ options, account: "personal", host: HOST_A, nowMs: now })
    const personalAnswer = await savedRead(personalFirst.deps, { account: "personal", scope: SCOPE }, call("personal"))
    expect(personalAnswer.trust).toBe("untrusted")
    expect(personalFirst.counts.submit).toBe(1)
  })

  it("enforces per-account maxRunSize overrides and fails closed on invalid or empty overrides in createReadGuard", async () => {
    const now = Date.UTC(2026, 11, 28, 12, 0, 0)

    const tighter = loadOptions({
      maxRunSize: "Large",
      accounts: { work: { maxRunSize: "2X-Small" } },
    })
    const tighterRun = makeDeps({ options: tighter, nowMs: now, warehouse: smallWarehouse, mockPrepare: false })
    await expect(
      tighterRun.deps.reads.prepare(
        { account: "work", sql: SQL, warehouse: smallWarehouse.id, runningOnly: true, tool: "saved_read", sessionID: "s1" },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: "RUN_SIZE_REFUSED" })

    for (const badOverride of ["", 0, 123, undefined, null, "__proto__", "constructor", "toString"]) {
      const rawOptions = {
        ...loadOptions({ maxRunSize: "Small", accounts: { work: {} } }),
        accounts: { work: { mode: "interactive" as const, scopes: "fine" as const, features: [], maxRunSize: badOverride } },
      } as unknown as Options
      const run = makeDeps({ options: rawOptions, nowMs: now, warehouse: smallWarehouse, mockPrepare: false })
      await expect(
        run.deps.reads.prepare(
          { account: "work", sql: SQL, warehouse: smallWarehouse.id, runningOnly: true, tool: "saved_read", sessionID: "s1" },
          new AbortController().signal,
        ),
        `override=${String(badOverride)}`,
      ).rejects.toMatchObject({ code: "RUN_SIZE_REFUSED" })
    }
  })

  it("fails closed on negative, float, NaN and prototype-key limit inputs", async () => {
    const now = Date.UTC(2026, 11, 28, 12, 0, 0)
    const ledger = createLedger({ now: () => new Date(now) })

    for (const badLimit of [-1, 0, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const res = await ledger.reserveSavedRead!({ account: "work", host: HOST_A, warehouseId: "wh-small", limit: badLimit })
      expect(res.allowed, `limit=${String(badLimit)}`).toBe(false)
    }
    expect(existsSync(defaultLedgerPath())).toBe(false)

    for (const badReads of [-1, 0, 1.5, Number.NaN, "-1", "1.5", "__proto__", "constructor", "toString"]) {
      const rawOptions = {
        ...loadOptions({ maxSavedReadsPerDay: 5, maxRunSize: "Small", accounts: { work: {} } }),
        accounts: { work: { mode: "interactive" as const, scopes: "fine" as const, features: [], maxSavedReadsPerDay: badReads } },
      } as unknown as Options
      const run = makeDeps({ options: rawOptions, nowMs: now })
      const err = (await savedRead(run.deps, { account: "work", scope: SCOPE }, call()).catch((caught: unknown) => caught)) as {
        code: string
      }
      expect(err.code, `reads=${String(badReads)}`).toBe("PERMISSION_DENIED")
      expect(run.counts.submit).toBe(0)
    }

    for (const badSize of ["__proto__", "constructor", "toString", "Invalid", 42, null]) {
      const rawOptions = {
        ...loadOptions({ maxSavedReadsPerDay: 5, maxRunSize: "Small", accounts: { work: {} } }),
        accounts: { work: { mode: "interactive" as const, scopes: "fine" as const, features: [], maxRunSize: badSize } },
      } as unknown as Options
      const run = makeDeps({ options: rawOptions, nowMs: now })
      const err = (await savedRead(run.deps, { account: "work", scope: SCOPE }, call()).catch((caught: unknown) => caught)) as {
        code: string
      }
      expect(err.code, `size=${String(badSize)}`).toBe("PERMISSION_DENIED")
      expect(run.counts.submit).toBe(0)
    }
  })
})
