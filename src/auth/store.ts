/**
 * The non-secret summary of each sign-in, so status can name an account's workspace and role at startup (design §3.1).
 *
 * The credentials live in OpenCode's credential store, which this plugin reads asynchronously. `AuthPort.accounts()` is
 * synchronous, and resolving a credential at setup could refresh an expired token, which is a network call setup must
 * not make. So the summary is kept beside it in OpenCode's storage: the workspace host, the bound role group, and the
 * verified lasting provider id (`userId` / `userName`) once read. No token or secret ever goes here.
 *
 * A stale summary can only mislead a display: every token call re-reads the credential's own metadata and compares it,
 * so a host or role that no longer matches answers `AUTH_REQUIRED` rather than being used. A storage failure is
 * ignored: the plugin stays correct, it just cannot show the account before its first call.
 */
import { normalizeHost, parseWorkspaceHost } from "./host.js"

export const SIGN_INS_KEY = "sign-ins"

export interface SignInSummary {
  readonly host: string
  readonly roleGroupId?: string
  readonly userId?: string
  readonly userName?: string
}

/** What OpenCode's storage offers; the plugin passes `ctx.storage`, a test a Map. */
export interface SummaryStorage {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
}

interface Stored {
  readonly version: 1
  readonly accounts: Readonly<Record<string, SignInSummary>>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function cleanString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined
  const clean = value.replace(/\p{Cc}+/gu, "").trim()
  return clean.length > 0 && clean.length <= maxLength ? clean : undefined
}

function read(value: unknown): Readonly<Record<string, SignInSummary>> {
  if (!isRecord(value) || value["version"] !== 1 || !isRecord(value["accounts"])) return {}
  const accounts: Record<string, SignInSummary> = {}
  for (const [alias, entry] of Object.entries(value["accounts"])) {
    if (!isRecord(entry) || typeof entry["host"] !== "string" || entry["host"] === "") continue
    const role = typeof entry["roleGroupId"] === "string" && /^\d{1,40}$/u.test(entry["roleGroupId"]) ? entry["roleGroupId"] : undefined
    const userId = cleanString(entry["userId"], 256)
    const userName = cleanString(entry["userName"], 320)
    accounts[alias] = {
      host: entry["host"],
      ...(role !== undefined ? { roleGroupId: role } : {}),
      ...(userId !== undefined ? { userId } : {}),
      ...(userName !== undefined ? { userName } : {}),
    }
  }
  return accounts
}

export class SignInSummaries {
  private accounts: Record<string, SignInSummary> = {}
  private readonly storage: SummaryStorage | undefined
  private queue: Promise<void> = Promise.resolve()

  constructor(storage: SummaryStorage | undefined) {
    this.storage = storage
  }

  private enqueue(work: () => Promise<void>): Promise<void> {
    const next = this.queue.then(work, work)
    this.queue = next.then(() => undefined, () => undefined)
    return next
  }

  /** Load the stored summary, normalising hosts and dropping any entry that names a host this plugin would refuse. */
  async load(): Promise<void> {
    if (!this.storage) return
    let value: unknown
    try {
      value = await this.storage.get(SIGN_INS_KEY)
    } catch {
      return
    }
    const parsed = read(value)
    const valid: Record<string, SignInSummary> = {}
    for (const [alias, summary] of Object.entries(parsed)) {
      try {
        const normalized = parseWorkspaceHost(summary.host, true).host
        valid[alias] = { ...summary, host: normalized }
      } catch {
        // A summary this plugin would refuse is not a workspace; drop it.
      }
    }
    this.accounts = valid
  }

  get(alias: string): SignInSummary | undefined {
    return Object.hasOwn(this.accounts, alias) ? this.accounts[alias] : undefined
  }

  private async writeSummary(alias: string, summary: SignInSummary, preserveIdentity: boolean): Promise<void> {
    const before = Object.hasOwn(this.accounts, alias) ? this.accounts[alias] : undefined
    const host = normalizeHost(summary.host)
    const beforeHost = before !== undefined ? normalizeHost(before.host) : undefined
    const sameBinding = preserveIdentity && before !== undefined && beforeHost === host && before.roleGroupId === summary.roleGroupId
    const incomingUserId = cleanString(summary.userId, 256)
    const userId = incomingUserId ?? (sameBinding ? before.userId : undefined)
    const incomingUserName = cleanString(summary.userName, 320)
    const userName = incomingUserName ?? (sameBinding && userId !== undefined && before.userId === userId ? before.userName : undefined)
    const next: SignInSummary = {
      host,
      ...(summary.roleGroupId !== undefined ? { roleGroupId: summary.roleGroupId } : {}),
      ...(userId !== undefined ? { userId } : {}),
      ...(userName !== undefined ? { userName } : {}),
    }
    if (
      before?.host === next.host &&
      before.roleGroupId === next.roleGroupId &&
      before.userId === next.userId &&
      before.userName === next.userName
    ) return
    this.accounts = { ...this.accounts, [alias]: next }
    if (!this.storage) return
    const value: Stored = { version: 1, accounts: this.accounts }
    try {
      await this.storage.set(SIGN_INS_KEY, value)
    } catch {
      // Display only; a failed write changes no decision.
    }
  }

  /**
   * Record what a sign-in, token call, or verified SCIM Me read proved, and persist it in strict call order.
   *
   * Fresh sign-ins pass `preserveIdentity: false` so a previous user's `userId`/`userName` are cleared even on the
   * same workspace host and role group. Non-identity refreshes pass `preserveIdentity: true` to retain the bound
   * identity while updating host/role. A changed `userId` without a new valid `userName` clears any stale `userName`.
   */
  async remember(
    alias: string,
    summary: SignInSummary,
    options?: { readonly preserveIdentity?: boolean; readonly isCurrent?: () => boolean },
  ): Promise<void> {
    await this.enqueue(async () => {
      if (options?.isCurrent !== undefined && !options.isCurrent()) return
      await this.writeSummary(alias, summary, options?.preserveIdentity === true)
    })
  }

  /** Attach a verified lasting provider identity to the stored summary for this alias and host. */
  async rememberIdentity(
    alias: string,
    identity: { readonly host: string; readonly userId: string; readonly userName?: string; readonly roleGroupId?: string },
    options?: { readonly isCurrent?: () => boolean },
  ): Promise<void> {
    await this.enqueue(async () => {
      if (options?.isCurrent !== undefined && !options.isCurrent()) return
      const before = Object.hasOwn(this.accounts, alias) ? this.accounts[alias] : undefined
      const host = normalizeHost(identity.host)
      const roleGroupId = identity.roleGroupId ?? (before !== undefined && normalizeHost(before.host) === host ? before.roleGroupId : undefined)
      await this.writeSummary(
        alias,
        {
          host,
          ...(roleGroupId !== undefined ? { roleGroupId } : {}),
          userId: identity.userId,
          ...(identity.userName !== undefined ? { userName: identity.userName } : {}),
        },
        false,
      )
    })
  }

  /** Forget one alias's persisted workspace summary without touching any other alias. */
  async forget(alias: string): Promise<void> {
    await this.enqueue(async () => {
      if (Object.hasOwn(this.accounts, alias)) {
        this.accounts = Object.fromEntries(Object.entries(this.accounts).filter(([key]) => key !== alias))
      }
      if (!this.storage) return
      const value: Stored = { version: 1, accounts: this.accounts }
      try {
        await this.storage.set(SIGN_INS_KEY, value)
      } catch {
        // Display only; a failed write changes no decision.
      }
    })
  }
}
