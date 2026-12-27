/**
 * What `probe` learns about an account, kept for the content reads (the source contract's rule: identity reads belong
 * to probe). `databricks.queries` lists only the signed-in person's statements, so it filters Query History by their
 * user id; that id comes from SCIM `Me`, which only `probe` reads. `probe` records it here per account and workspace
 * host; a queries read without a record answers `UNAVAILABLE` ("probe this source first"), which a consumer's bind
 * always does first.
 *
 * The record is the user id, user name and display name `Me` answered, written to
 * `$XDG_STATE_HOME/databricks/sources.json` (or `~/.local/state/…`), mode 0600, atomically (a temporary file
 * renamed into place). It holds no token. Signing in to the same alias as someone else keeps the old record until the
 * next probe; a consumer probes again at every bind.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { normalizeHost } from "../../auth/host.js"

export interface IdentityRecord {
  readonly userId: string
  readonly userName: string
  readonly displayName?: string
  /** When probe recorded it, ms. */
  readonly at: number
}

export interface RecordStore {
  get(account: string, host: string): IdentityRecord | undefined
  put(account: string, host: string, record: IdentityRecord): void
  delete?(account: string, host?: string): void
}

const keyOf = (account: string, host: string) => JSON.stringify([account, normalizeHost(host)])
const legacyKeyOf = (account: string, host: string) => `${account}\u0000${host}`

function matchesAccountAndHost(key: string, account: string, host: string | undefined): boolean {
  if (host !== undefined) {
    const normalized = normalizeHost(host)
    if (key === JSON.stringify([account, normalized]) || key === legacyKeyOf(account, host) || key === legacyKeyOf(account, normalized)) {
      return true
    }
  }
  if (key.startsWith(`${account}\u0000`)) return host === undefined
  try {
    const parsed = JSON.parse(key) as unknown
    if (Array.isArray(parsed) && parsed.length === 2 && parsed[0] === account && typeof parsed[1] === "string") {
      return host === undefined || normalizeHost(parsed[1]) === normalizeHost(host)
    }
  } catch {
    // Ignore non-JSON unrelated keys.
  }
  return false
}

/** A store in memory: tests, and a fallback when the state folder cannot be written. */
export function memoryRecords(seed: readonly { readonly account: string; readonly host: string; readonly record: IdentityRecord }[] = []): RecordStore {
  const map = new Map<string, IdentityRecord>(seed.map((entry) => [keyOf(entry.account, entry.host), entry.record]))
  return {
    get: (account, host) => map.get(keyOf(account, host)),
    put: (account, host, record) => void map.set(keyOf(account, host), record),
    delete: (account, host) => {
      for (const key of map.keys()) {
        if (matchesAccountAndHost(key, account, host)) map.delete(key)
      }
    },
  }
}

/** `$XDG_STATE_HOME/databricks/sources.json`, or `~/.local/state/…` without it (the ledger's folder). */
export function defaultRecordsPath(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.XDG_STATE_HOME && env.XDG_STATE_HOME.startsWith("/") ? env.XDG_STATE_HOME : join(homedir(), ".local", "state")
  return join(base, "databricks", "sources.json")
}

const plainRecord = (value: unknown): IdentityRecord | undefined => {
  if (typeof value !== "object" || value === null) return undefined
  const entry = value as Record<string, unknown>
  if (typeof entry.userId !== "string" || typeof entry.userName !== "string" || typeof entry.at !== "number") return undefined
  return { userId: entry.userId, userName: entry.userName, at: entry.at, ...(typeof entry.displayName === "string" ? { displayName: entry.displayName } : {}) }
}

/** A store in one JSON file, read on every `get` (it is small) so several OpenCode processes see one another's probes. */
export function fileRecords(path: string = defaultRecordsPath()): RecordStore {
  const read = (): { readonly ok: true; readonly data: Record<string, unknown> } | { readonly ok: false } => {
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown
      return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? { ok: true, data: parsed as Record<string, unknown> }
        : { ok: false }
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return { ok: true, data: {} }
      return { ok: false }
    }
  }
  const memory = memoryRecords()
  return {
    get: (account, host) => {
      const loaded = read()
      if (!loaded.ok) return memory.get(account, host)
      return plainRecord(loaded.data[keyOf(account, host)]) ?? plainRecord(loaded.data[legacyKeyOf(account, host)])
    },
    put: (account, host, record) => {
      memory.put(account, host, record)
      try {
        const loaded = read()
        if (!loaded.ok) return
        const all: Record<string, unknown> = { ...loaded.data }
        delete all[legacyKeyOf(account, host)]
        all[keyOf(account, host)] = record
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
        const temporary = `${path}.${process.pid}.tmp`
        writeFileSync(temporary, `${JSON.stringify(all)}\n`, { mode: 0o600 })
        renameSync(temporary, path)
      } catch {
        // An unwritable state folder keeps the record for this process only; the next probe tries again.
      }
    },
    delete: (account, host) => {
      memory.delete?.(account, host)
      try {
        const loaded = read()
        if (!loaded.ok) return
        const next: Record<string, unknown> = {}
        let changed = false
        for (const [key, value] of Object.entries(loaded.data)) {
          if (matchesAccountAndHost(key, account, host)) {
            changed = true
            continue
          }
          next[key] = value
        }
        if (!changed) return
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
        const temporary = `${path}.${process.pid}.tmp`
        writeFileSync(temporary, `${JSON.stringify(next)}\n`, { mode: 0o600 })
        renameSync(temporary, path)
      } catch {
        // An unwritable state folder keeps the deletion in memory only.
      }
    },
  }
}

const injected = new WeakMap<object, RecordStore>()
let fallback: RecordStore | undefined

/** Give one dependency set its own store (tests, the conformance kit). */
export function useRecords(deps: object, store: RecordStore): void {
  injected.set(deps, store)
}

/** The store a dependency set reads: its own, or the state file. */
export function recordsOf(deps: object): RecordStore {
  const store = injected.get(deps)
  if (store !== undefined) return store
  if (fallback === undefined) fallback = fileRecords()
  return fallback
}
