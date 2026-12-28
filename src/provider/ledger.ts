/**
 * The spend ledger (design §6.2): a local, append-only JSONL file of estimated DBU-hours, shared by every OpenCode
 * process of this user, behind `LedgerPort`. Each local reservation is an estimate, never billed usage. Settlement needs
 * independently verified measured usage; an uncertain outcome keeps its reservation and records a zero-quantity
 * uncertainty marker. Days are local-midnight days. Budgets are opt-in (OD-29): with none configured the ledger still
 * records local reservations.
 *
 * - Atomic appends: each entry is one line, written with O_APPEND in a single write.
 * - A cross-process lock (an exclusive lock file, broken after `staleMs`) makes "check the budget, then charge" one
 *   step, so two processes cannot both pass a budget with one start left.
 * - Lines that do not parse are skipped, never fatal: a torn line from a crash costs one entry, not the ledger.
 */
import { chmodSync, closeSync, constants, fchmodSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { normalizeHost } from "../auth/host.js"
import type { Budget, Charge, LedgerPort, SavedReadReservationInput, SavedReadReservationResult, SpendTotals } from "../ports.js"

const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0
const LOCK_FLAGS = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | O_NOFOLLOW
const READ_FLAGS = constants.O_RDONLY | O_NOFOLLOW
const APPEND_FLAGS = constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | O_NOFOLLOW

function ensureSafeDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const info = lstatSync(dir)
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error("the spend ledger directory is not a regular directory")
  }
  if ((info.mode & 0o077) !== 0) chmodSync(dir, 0o700)
}

export interface LedgerOptions {
  readonly path?: string
  readonly now?: () => Date
  readonly staleMs?: number
  /** The session the totals call "this session". */
  readonly sessionId?: string
}

/** `$XDG_STATE_HOME/databricks/spend.jsonl`, or `~/.local/state/…` without it. */
export function defaultLedgerPath(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.XDG_STATE_HOME && env.XDG_STATE_HOME.startsWith("/") ? env.XDG_STATE_HOME : join(homedir(), ".local", "state")
  return join(base, "databricks", "spend.jsonl")
}

/** The local calendar day of a time, `YYYY-MM-DD`. */
export function localDay(at: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0")
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`
}

/** The UTC calendar day of a time, `YYYY-MM-DD`. */
export function utcDay(at: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0")
  return `${at.getUTCFullYear()}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())}`
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** The `start` lines of one account at or after `sinceMs`, oldest first (`LedgerPort.starts`). */
export function startsOf(entries: readonly Charge[], account: string, sinceMs: number): { warehouseId: string; atMs: number; sessionId: string }[] {
  return entries
    .filter((entry) => entry.kind === "start" && entry.account === account)
    .map((entry) => ({ warehouseId: entry.warehouseId, atMs: Date.parse(entry.at), sessionId: entry.sessionId ?? "" }))
    .filter((start) => Number.isFinite(start.atMs) && start.atMs >= sinceMs)
    .sort((a, b) => a.atMs - b.atMs)
}

export function createLedger(options: LedgerOptions = {}): LedgerPort {
  const path = options.path ?? defaultLedgerPath()
  const now = options.now ?? (() => new Date())
  const staleMs = options.staleMs ?? 10_000
  const lockPath = `${path}.lock`

  async function locked<T>(work: () => T): Promise<T> {
    ensureSafeDir(dirname(path))
    for (let attempt = 0; ; attempt++) {
      try {
        const fd = openSync(lockPath, LOCK_FLAGS, 0o600)
        try {
          fchmodSync(fd, 0o600)
        } finally {
          closeSync(fd)
        }
        break
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
        try {
          const info = lstatSync(lockPath)
          if (!info.isSymbolicLink() && Date.now() - info.mtimeMs > staleMs) unlinkSync(lockPath)
        } catch {
          // Another process removed it first.
        }
        if (attempt > 400) throw new Error("the spend ledger stayed locked")
        await sleep(5 + Math.random() * 20)
      }
    }
    try {
      return work()
    } finally {
      try {
        unlinkSync(lockPath)
      } catch {
        // Broken as stale by another process; nothing to release.
      }
    }
  }

  function entries(): Charge[] {
    let text: string
    let fd: number | undefined
    try {
      fd = openSync(path, READ_FLAGS)
      text = readFileSync(fd, "utf8")
    } catch (error) {
      // Only ENOENT means no ledger file exists yet; every other read error fails closed.
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") throw error
      return []
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
    const out: Charge[] = []
    for (const line of text.split("\n")) {
      if (!line) continue
      try {
        const value = JSON.parse(line) as Charge
        if (typeof value.dbuHours === "number" && typeof value.at === "string") out.push(value)
      } catch {
        // A torn line.
      }
    }
    return out
  }

  function totals(account: string, sessionId?: string): SpendTotals {
    const today = localDay(now())
    let startsToday = 0
    let dbuHoursToday = 0
    let startsSession = 0
    let dbuHoursSession = 0
    for (const entry of entries()) {
      if (entry.account !== account) continue
      const isToday = localDay(new Date(entry.at)) === today
      const isSession = sessionId !== undefined && entry.sessionId === sessionId
      if (isToday) {
        dbuHoursToday += entry.dbuHours
        if (entry.kind === "start") startsToday++
      }
      if (isSession) {
        dbuHoursSession += entry.dbuHours
        if (entry.kind === "start") startsSession++
      }
    }
    return { startsToday, dbuHoursToday, startsSession, dbuHoursSession, estimate: true }
  }

  function over(budget: Budget | undefined, current: SpendTotals, charge: Omit<Charge, "at">): string | undefined {
    if (!budget) return undefined
    const day = budget.daily
    const session = budget.session
    const starts = charge.kind === "start" ? 1 : 0
    if (day?.starts !== undefined && current.startsToday + starts > day.starts) return "daily starts"
    if (day?.dbuHours !== undefined && current.dbuHoursToday + charge.dbuHours > day.dbuHours) return "daily DBU-hours"
    if (session?.starts !== undefined && current.startsSession + starts > session.starts) return "session starts"
    if (session?.dbuHours !== undefined && current.dbuHoursSession + charge.dbuHours > session.dbuHours) return "session DBU-hours"
    return undefined
  }

  /** Whether stored totals already exceed a limit; used after settlement, when the statement has run. */
  function excess(budget: Budget | undefined, current: SpendTotals): string | undefined {
    if (!budget) return undefined
    const day = budget.daily
    const session = budget.session
    if (day?.dbuHours !== undefined && current.dbuHoursToday > day.dbuHours) return "daily DBU-hours"
    if (session?.dbuHours !== undefined && current.dbuHoursSession > session.dbuHours) return "session DBU-hours"
    return undefined
  }

  function append(entry: Charge): void {
    ensureSafeDir(dirname(path))
    const fd = openSync(path, APPEND_FLAGS, 0o600)
    try {
      fchmodSync(fd, 0o600)
      writeSync(fd, `${JSON.stringify(entry)}\n`)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  }

  return {
    totals: async (account, sessionId) => totals(account, sessionId ?? options.sessionId),
    starts: async (account, sinceMs) => startsOf(entries(), account, sinceMs),
    async charge(charge, budget) {
      return locked(() => {
        const current = totals(charge.account, charge.sessionId)
        const exceeded = over(budget, current, charge)
        if (exceeded && budget?.action === "refuse") return { recorded: false, exceeded, totals: current }
        append({ ...charge, at: now().toISOString() })
        return { recorded: true, ...(exceeded ? { exceeded } : {}), totals: totals(charge.account, charge.sessionId) }
      })
    },
    async reserve(charge, budget) {
      return locked(() => {
        const current = totals(charge.account, charge.sessionId)
        const exceeded = over(budget, current, charge)
        if (exceeded && budget?.action === "refuse") return { reserved: false, exceeded, totals: current }
        const at = now().toISOString()
        append({ ...charge, at })
        return { reserved: true, ...(exceeded ? { exceeded } : {}), totals: totals(charge.account, charge.sessionId), at }
      })
    },
    async reserveSavedRead(input: SavedReadReservationInput): Promise<SavedReadReservationResult> {
      return locked(() => {
        const currentNow = now()
        const today = utcDay(currentNow)
        const normalizedHost = normalizeHost(input.host)
        let count = 0
        for (const entry of entries()) {
          if (entry.kind !== "saved-read" || entry.account !== input.account) continue
          const entryHost = entry.host === undefined ? "" : normalizeHost(entry.host)
          if (entryHost !== normalizedHost) continue
          const parsed = Date.parse(entry.at)
          if (!Number.isFinite(parsed)) continue
          if (utcDay(new Date(parsed)) === today) count += 1
        }
        if (!Number.isSafeInteger(input.limit) || input.limit <= 0 || count >= input.limit) {
          return { allowed: false, count, limit: input.limit, utcDay: today }
        }
        append({
          at: currentNow.toISOString(),
          account: input.account,
          host: normalizedHost,
          ...(input.userId === undefined ? {} : { userId: input.userId }),
          ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
          warehouseId: input.warehouseId,
          kind: "saved-read",
          dbuHours: 0,
        })
        return { allowed: true, count: count + 1, limit: input.limit, utcDay: today }
      })
    },
    async settle(settlement, budget) {
      return locked(() => {
        const delta = settlement.dbuHours - settlement.reservedDbuHours
        if (Number.isFinite(delta) && Math.abs(delta) > 1e-12) {
          // Corrections belong to the reservation's local day: never credit a negative amount to a future day.
          const stored = entries()
          const matchedReservation = stored.find((entry) => entry.kind === "reservation" && entry.account === settlement.account && entry.reservationId === settlement.reservationId)
          const reserved =
            settlement.reservedAt !== undefined && Number.isFinite(Date.parse(settlement.reservedAt))
              ? settlement.reservedAt
              : matchedReservation?.at
          const host = settlement.host ?? matchedReservation?.host
          const userId = settlement.userId ?? matchedReservation?.userId
          let at = reserved !== undefined && Number.isFinite(Date.parse(reserved)) ? reserved : now().toISOString()
          if (delta < 0 && Date.parse(at) > now().getTime()) at = now().toISOString()
          append({
            at,
            account: settlement.account,
            ...(host === undefined ? {} : { host }),
            ...(userId === undefined ? {} : { userId }),
            ...(settlement.sessionId === undefined ? {} : { sessionId: settlement.sessionId }),
            warehouseId: settlement.warehouseId,
            kind: "settlement",
            dbuHours: delta,
            reservationId: settlement.reservationId,
            ...(settlement.statementId === undefined ? {} : { statementId: settlement.statementId }),
          })
        }
        const current = totals(settlement.account, settlement.sessionId)
        const exceeded = excess(budget, current)
        return { ...(exceeded ? { exceeded } : {}), totals: current }
      })
    },
  }
}
