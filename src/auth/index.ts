/**
 * Package A's entry point (design §16): the auth port, and the host registration behind it.
 *
 * `createAuth` is what `src/index.ts` calls. It:
 * 1. validates every account's mode-specific options, so a misconfiguration fails at startup (`OPTIONS_INVALID`,
 *    `HOST_INVALID`) rather than on the first tool call;
 * 2. loads the non-secret sign-in summary so status can name a workspace before the first call;
 * 3. registers one integration per alias through the contract's `accounts` module, with the OAuth form and refresh for
 *    an interactive account;
 * 4. returns the `AuthPort` every provider call mints a token through.
 *
 * The token call is the one seat belt every Databricks request passes: a missing sign-in is `AUTH_REQUIRED`, a scope
 * the sign-in does not carry is `AUTH_SCOPE_MISSING` before any fetch, and a configured role that differs from the one
 * bound at sign-in is `AUTH_REQUIRED`. `pat`, `m2m` and `cli` read a secret only from the environment or the CLI's own
 * cache; no option holds one.
 */
import { DISPLAY_NAME } from "../constants.js"
import type { EnforcementKind } from "../handlers/schemas.js"
import { DatabricksError } from "../domain/errors.js"
import type { Options } from "../options.js"
import type { AccountInfo, AuthPort, Token } from "../ports.js"
import { accountSettings, accountInfo, addedSettingsFromProfile, settingsOf, validateAccountSettings, validateAccounts, type AccountBase, type AccountCeiling, type AccountSettings } from "./accounts.js"
import { createBrokerTokenCache, NOT_CONFIGURED_MESSAGE, type BrokerTokenCache } from "./broker.js"
import { readSignIn, type SignIn } from "./credential.js"
import { authorizeDatabricks, OAUTH_METHOD_ID } from "./oauth.js"
import { integrationIdFor, readSignInAnswer, signInForm } from "./form.js"
import { cliToken, m2mToken, patToken, tokenCache, type CliRunner } from "./headless.js"
import { readHostCredential } from "./host-credential.js"
import { normalizeHost, parseWorkspaceHost } from "./host.js"
import { bindingOfSignIn, deleteRefreshAlias, refreshKey, refreshSignIn, refreshState, type RefreshState } from "./refresh.js"
import { featureOfScope, requestedScopes } from "./scopes.js"
import { SignInSummaries, type SummaryStorage } from "./store.js"
import {
  DEFAULT_ALIAS,
  accountsOf,
  createDynamicAccountsManager,
  oauthClientOptions,
  type AccountProfile,
  type AccountStatus,
  type DynamicAccountAddInput,
  type DynamicAccountAddOutput,
  type DynamicAccountRemoveInput,
  type DynamicAccountRemoveOutput,
  type DynamicAccountResult,
  type IntegrationMethodRegistration,
} from "@we-the-rebel-alliance/plugin-contract/accounts"
import type { Manifest } from "@we-the-rebel-alliance/plugin-contract/manifest"
import type { AuthContext, HostCredential } from "./types.js"

/** Where a token comes from in production: the host's credential store, resolved through the integration. */
export interface CredentialsSource {
  read(alias: string, signal: AbortSignal): Promise<HostCredential | undefined>
}

export interface CoreInput {
  readonly options: Options
  readonly credentials: CredentialsSource
  readonly summaries: SignInSummaries
  readonly env: NodeJS.ProcessEnv
  readonly now: () => number
  readonly fetch: typeof globalThis.fetch
  /** Contract-supplied single-account profiles when `options.accounts` is absent or empty. */
  readonly fallbackAccounts?: readonly AccountSettings[]
  /** Optional live merged static + dynamic settings provider (from `createDynamicAccountsManager`). */
  readonly getSettings?: () => readonly AccountSettings[]
  /** Optional callback invoked when an alias is revoked (for example, to clear cached probe records). */
  readonly onRevoke?: (alias: string, host?: string) => void
  readonly runCli?: CliRunner
  readonly cliCommand?: string
  readonly tokenEndpoint?: string
  /** Optional in-memory connector-token broker cache for `mode: "broker"` accounts. */
  readonly broker?: BrokerTokenCache
}

const signInAgain = (alias: string) => `Run /connect and choose ${DISPLAY_NAME}, or run opencode auth login ${integrationIdFor(alias)}.`

/** The auth port over one set of options. Tests build it with fakes; `createAuth` with the host. */
export class AuthCore implements AuthPort {
  readonly port: AuthPort = this
  readonly refreshes: RefreshState = refreshState()
  private readonly input: CoreInput
  private readonly cache = tokenCache()
  private readonly revocationEpoch = new Map<string, number>()
  private readonly revokeCount = new Map<string, number>()
  private readonly latestGeneration = new Map<string, { readonly generation: number; readonly revoked: boolean; readonly binding?: string }>()

  constructor(input: CoreInput) {
    this.input = input
  }

  async load(): Promise<void> {
    await this.input.summaries.load()
  }

  summary(alias: string) {
    return this.input.summaries.get(alias)
  }

  /** Current revocation epoch for `alias`; callers capture this before `me()` and pass it to `recordIdentity()`. */
  identityEpoch(alias: string): number {
    return this.revocationEpoch.get(alias) ?? 0
  }

  /** Record a verified lasting provider identity (`id` / `userName`) beside the alias and normalised workspace host. */
  async recordIdentity(
    alias: string,
    identity: { readonly host: string; readonly userId: string; readonly userName?: string },
    expectedEpoch?: number,
  ): Promise<void> {
    const current = this.revocationEpoch.get(alias) ?? 0
    if (expectedEpoch !== undefined && expectedEpoch !== current) return
    const host = safeHost(identity.host, this.input.options.allowCustomHost) ?? normalizeHost(identity.host)
    const configured = this.allSettings().find((account) => account.alias === alias)
    const roleGroupId = configured !== undefined && configured.mode !== "interactive" ? configured.role : undefined
    await this.input.summaries.rememberIdentity(
      alias,
      {
        host,
        userId: identity.userId,
        ...(identity.userName !== undefined ? { userName: identity.userName } : {}),
        ...(roleGroupId !== undefined ? { roleGroupId } : {}),
      },
      { isCurrent: () => (this.revocationEpoch.get(alias) ?? 0) === current },
    )
  }

  /** Clear only this alias's cached token state, probe records, and persisted workspace summary. */
  async revoke(alias: string, _credential?: HostCredential): Promise<void> {
    this.revocationEpoch.set(alias, (this.revocationEpoch.get(alias) ?? 0) + 1)
    this.revokeCount.set(alias, (this.revokeCount.get(alias) ?? 0) + 1)
    const prev = this.latestGeneration.get(alias)
    const floor = Math.max(prev?.generation ?? Number.NEGATIVE_INFINITY, this.input.now())
    this.latestGeneration.set(alias, {
      generation: floor,
      revoked: true,
      ...(prev?.binding !== undefined ? { binding: prev.binding } : {}),
    })
    deleteRefreshAlias(this.refreshes, alias)
    this.cache.deleteAlias(alias)
    this.input.broker?.invalidate(alias)
    try {
      this.input.onRevoke?.(alias)
    } catch {
      // Probe-record cleanup must not block revocation state updates.
    }
    await this.input.summaries.forget(alias)
  }

  /** Invalidate any in-memory cached token for `alias` (for example after HTTP 401). */
  invalidate(alias: string, sessionID?: string): void {
    this.input.broker?.invalidate(alias, sessionID)
    this.cache.deleteAlias(alias)
  }

  /** Live aliases (static plus dynamic), in order. */
  aliases(): readonly string[] {
    return this.allSettings().map((account) => account.alias)
  }

  /** The account as far as a display goes: only one whose workspace is known (from the options or the summary). */
  accounts(): readonly AccountInfo[] {
    const infos: AccountInfo[] = []
    for (const settings of this.allSettings()) {
      const summary = this.input.summaries.get(settings.alias)
      try {
        const info = accountInfo(settings, summary?.host, this.input.options.allowCustomHost, summary?.roleGroupId)
        if (info) infos.push({ ...info, enforcement: this.enforcementFor(info) })
      } catch {
        // A workspace this plugin would refuse is not an account; account() throws HOST_INVALID for it.
      }
    }
    return infos
  }

  account(alias?: string): AccountInfo {
    const settings = this.settings(alias)
    const summary = this.input.summaries.get(settings.alias)
    const info = accountInfo(settings, summary?.host, this.input.options.allowCustomHost, summary?.roleGroupId)
    if (!info) {
      throw new DatabricksError(
        "AUTH_REQUIRED",
        `No workspace URL is known for ${settings.alias} yet.`,
        `Run /connect and choose ${DISPLAY_NAME} and enter the workspace URL, or set accounts.${settings.alias}.host.`,
      )
    }
    return { ...info, enforcement: this.enforcementFor(info) }
  }

  async token(alias: string, scopes: readonly string[], signal: AbortSignal): Promise<Token> {
    if (signal.aborted) throw new DatabricksError("CANCELLED", "The call was stopped.")
    const settings = this.settings(alias)
    switch (settings.mode) {
      case "interactive":
        return this.interactive(settings, scopes, signal)
      case "pat": {
        const host = this.workspaceOf(settings)
        return this.checked(patToken(alias, settings, this.input.env), scopes, settings, host)
      }
      case "m2m": {
        const host = this.workspaceOf(settings)
        return this.checked(
          await m2mToken({
            alias,
            settings,
            env: this.input.env,
            scopes,
            fetch: this.input.fetch,
            now: this.input.now,
            allowCustomHost: this.input.options.allowCustomHost,
            signal,
            cache: this.cache,
            ...(this.input.tokenEndpoint !== undefined ? { tokenEndpoint: this.input.tokenEndpoint } : {}),
          }),
          scopes,
          settings,
          host,
        )
      }
      case "cli": {
        const host = this.workspaceOf(settings)
        return this.checked(
          await cliToken({
            alias,
            settings,
            env: this.input.env,
            now: this.input.now,
            signal,
            cache: this.cache,
            host,
            ...(this.input.runCli !== undefined ? { run: this.input.runCli } : {}),
            ...(this.input.cliCommand !== undefined ? { command: this.input.cliCommand } : {}),
          }),
          scopes,
          settings,
          host,
        )
      }
      case "broker":
        return this.broker(settings, scopes, signal, false)
    }
  }

  /** Force-refresh a token for `alias` when supported (broker mode after HTTP 401). */
  async refreshToken(alias: string, scopes: readonly string[], signal: AbortSignal): Promise<Token> {
    if (signal.aborted) throw new DatabricksError("CANCELLED", "The call was stopped.")
    const settings = this.settings(alias)
    if (settings.mode === "broker") {
      return this.broker(settings, scopes, signal, true)
    }
    return this.token(alias, scopes, signal)
  }

  private async broker(settings: AccountSettings, scopes: readonly string[], signal: AbortSignal, forceRefresh: boolean): Promise<Token> {
    const host = this.workspaceOf(settings)
    if (this.input.broker === undefined) {
      throw new DatabricksError(
        "AUTH_REQUIRED",
        NOT_CONFIGURED_MESSAGE,
        "Ask your administrator to set up Databricks in your workspace connector settings, then try again.",
      )
    }
    const epoch = this.revocationEpoch.get(settings.alias) ?? 0
    const revokes = this.revokeCount.get(settings.alias) ?? 0
    const requested = scopes.filter((scope) => scope !== "any")
    const fresh = await this.input.broker.resolve(settings.alias, "databricks", signal, {
      ...(requested.length > 0 ? { scopes: requested } : {}),
      ...(forceRefresh ? { forceRefresh: true } : {}),
    })
    if ((this.revocationEpoch.get(settings.alias) ?? 0) !== epoch || (this.revokeCount.get(settings.alias) ?? 0) !== revokes) {
      throw new DatabricksError("AUTH_REQUIRED", "This sign-in was revoked or replaced.", "Sign in again.")
    }
    const expiresAt = fresh.expiresAtMs ?? 0
    // Fail closed when grantedScopes is empty or omitted (matching interactive OAuth).
    const tokenScopes = fresh.grantedScopes ?? []
    return this.checked({ accessToken: fresh.token, expiresAt, scopes: tokenScopes }, scopes, settings, host)
  }

  /** The host's refresh callback: one serialized renewal, and the rotated credential it returns for the host to store. */
  async refresh(alias: string, credential: HostCredential, signal?: AbortSignal): Promise<HostCredential> {
    const stored = readSignIn(credential.metadata)
    const prev = this.latestGeneration.get(alias)
    if (stored !== undefined && prev !== undefined) {
      const gen = stored.generation ?? 0
      const binding = bindingOfSignIn(stored)
      const stale = prev.revoked
        ? gen <= prev.generation
        : gen < prev.generation || (gen === prev.generation && prev.binding !== undefined && prev.binding !== binding)
      if (stale) {
        throw new DatabricksError("AUTH_REQUIRED", "This sign-in was revoked or replaced.", "Sign in again.")
      }
    }
    const epoch = this.revocationEpoch.get(alias) ?? 0
    const isCurrent = () => (this.revocationEpoch.get(alias) ?? 0) === epoch
    const renewed = await refreshSignIn({
      alias,
      name: `${DISPLAY_NAME} (${alias})`,
      credential,
      fetch: this.input.fetch,
      now: this.input.now,
      allowCustomHost: this.input.options.allowCustomHost,
      state: this.refreshes,
      isCurrent,
      ...(signal !== undefined ? { signal } : {}),
      ...(this.input.tokenEndpoint !== undefined ? { tokenEndpoint: this.input.tokenEndpoint } : {}),
    })
    if (!isCurrent() || !(await this.remember(alias, renewed, "read", epoch))) {
      throw new DatabricksError("AUTH_REQUIRED", "This sign-in was revoked or replaced.", "Sign in again.")
    }
    return renewed
  }

  /** Record a completed sign-in or a resolved token's triple. Returns false when rejected as superseded or revoked. */
  async remember(alias: string, credential: HostCredential, kind: "sign-in" | "read" = "read", expectedEpoch?: number): Promise<boolean> {
    const currentEpoch = this.revocationEpoch.get(alias) ?? 0
    if (expectedEpoch !== undefined && currentEpoch !== expectedEpoch) return false
    const stored = readSignIn(credential.metadata)
    if (!stored) return false
    const generation = stored.generation ?? 0
    const host = safeHost(stored.host, this.input.options.allowCustomHost) ?? normalizeHost(stored.host)
    const key = refreshKey(alias, host)
    const latest = this.refreshes.latest.get(key)
    const prev = this.latestGeneration.get(alias)
    const binding = bindingOfSignIn(stored)
    const isOwnRotation = kind === "read" && latest?.credential === credential
    let isNewer: boolean
    if (kind === "sign-in" && expectedEpoch !== undefined) {
      // Matching expectedEpoch proves this sign-in started after every prior revoke and accepted sign-in.
      isNewer = true
    } else if (isOwnRotation) {
      isNewer =
        prev === undefined ||
        (!prev.revoked &&
          (generation > prev.generation ||
            (generation === prev.generation && (prev.binding === undefined || prev.binding === binding))))
    } else {
      const latestFloor = latest?.generation ?? Number.NEGATIVE_INFINITY
      const aliasFloor = prev?.generation ?? Number.NEGATIVE_INFINITY
      const floor = Math.max(latestFloor, aliasFloor)
      isNewer = prev?.revoked
        ? generation > floor
        : generation > floor || (kind === "sign-in" && generation >= floor)
    }
    // A delayed read or sign-in callback from an older generation (or pre-revoke same ms) never replaces a newer one.
    if (!isNewer) return false
    const existingSummary = this.input.summaries.get(alias)
    const replacedSignIn =
      kind === "sign-in" ||
      (prev !== undefined &&
        (generation > prev.generation || (prev.binding !== undefined && prev.binding !== binding))) ||
      (existingSummary !== undefined &&
        (normalizeHost(existingSummary.host) !== host ||
          existingSummary.roleGroupId !== stored.roleGroupId ||
          (stored.userId !== undefined && existingSummary.userId !== undefined && existingSummary.userId !== stored.userId)))
    if (replacedSignIn) {
      this.revocationEpoch.set(alias, (this.revocationEpoch.get(alias) ?? 0) + 1)
      if (isOwnRotation) {
        const current = this.refreshes.latest.get(key)
        deleteRefreshAlias(this.refreshes, alias)
        if (current !== undefined) this.refreshes.latest.set(key, current)
      } else {
        deleteRefreshAlias(this.refreshes, alias)
      }
    }
    const epoch = this.revocationEpoch.get(alias) ?? 0
    this.latestGeneration.set(alias, { generation, revoked: false, binding })
    if (!isOwnRotation) {
      this.refreshes.latest.set(key, { credential, generation })
    }
    if (replacedSignIn) {
      try {
        this.input.onRevoke?.(alias)
      } catch {
        // Probe-record cleanup must not block sign-in state updates.
      }
    }
    await this.input.summaries.remember(
      alias,
      {
        host,
        ...(stored.roleGroupId !== undefined ? { roleGroupId: stored.roleGroupId } : {}),
        ...(stored.userId !== undefined ? { userId: stored.userId } : {}),
        ...(stored.userName !== undefined ? { userName: stored.userName } : {}),
      },
      {
        preserveIdentity: !replacedSignIn,
        isCurrent: () => (this.revocationEpoch.get(alias) ?? 0) === epoch,
      },
    )
    return (this.revocationEpoch.get(alias) ?? 0) === epoch
  }

  private enforcementFor(info: AccountBase): EnforcementKind {
    return info.mode === "m2m" ? "service-principal" : info.role !== undefined ? "role-requested" : "identity"
  }

  private allSettings(): readonly AccountSettings[] {
    if (this.input.getSettings !== undefined) return this.input.getSettings()
    const configured = accountSettings(this.input.options)
    if (configured.length > 0) return configured
    return this.input.fallbackAccounts ?? []
  }

  private settings(alias?: string): AccountSettings {
    const all = this.allSettings()
    if (alias === undefined) {
      const sole = all.length === 1 ? all[0] : undefined
      if (sole !== undefined) return sole
      if (all.length > 1) {
        throw new DatabricksError("AUTH_REQUIRED", `${all.length} Databricks accounts are configured and the call names none.`, `Use one of the configured accounts: ${all.map((account) => account.alias).join(", ")}.`)
      }
      throw new DatabricksError("AUTH_REQUIRED", "No Databricks account is configured.", "Configure an account under options.accounts, or run /connect.")
    }
    const settings = all.find((account) => account.alias === alias)
    if (!settings) {
      throw new DatabricksError(
        "AUTH_REQUIRED",
        `No Databricks account is named ${alias}.`,
        all.length > 0 ? `Use one of the configured accounts: ${all.map((account) => account.alias).join(", ")}.` : "Configure an account under options.accounts, or run /connect.",
      )
    }
    return settings
  }

  private workspaceOf(settings: AccountSettings): string {
    if (!settings.host) {
      throw new DatabricksError("AUTH_REQUIRED", `No workspace URL is configured for ${settings.alias}.`, `Set accounts.${settings.alias}.host.`)
    }
    return parseWorkspaceHost(settings.host, this.input.options.allowCustomHost).host
  }

  private async interactive(settings: AccountSettings, scopes: readonly string[], signal: AbortSignal): Promise<Token> {
    const epoch = this.revocationEpoch.get(settings.alias) ?? 0
    const revokes = this.revokeCount.get(settings.alias) ?? 0
    let credential: HostCredential | undefined
    try {
      credential = await this.input.credentials.read(settings.alias, signal)
    } catch (error) {
      if (error instanceof DatabricksError) throw error
      throw new DatabricksError("AUTH_REQUIRED", `The stored Databricks sign-in for ${settings.alias} could not be read.`, signInAgain(settings.alias))
    }
    if (!credential) throw new DatabricksError("AUTH_REQUIRED", `No Databricks sign-in is stored for ${settings.alias}.`, signInAgain(settings.alias))
    if (!credential.access) throw new DatabricksError("AUTH_REQUIRED", `The stored Databricks sign-in for ${settings.alias} has no access token.`, signInAgain(settings.alias))
    const stored = readSignIn(credential.metadata)
    if (!stored) throw new DatabricksError("AUTH_REQUIRED", `The stored Databricks sign-in for ${settings.alias} has no workspace record.`, signInAgain(settings.alias))
    const host = this.binding(settings, stored)
    const gen = stored.generation ?? 0
    const binding = bindingOfSignIn(stored)
    const prev = this.latestGeneration.get(settings.alias)
    const matchesActive = prev !== undefined && !prev.revoked && prev.generation === gen && prev.binding === binding
    if (
      (this.revokeCount.get(settings.alias) ?? 0) !== revokes ||
      ((this.revocationEpoch.get(settings.alias) ?? 0) !== epoch && !matchesActive)
    ) {
      throw new DatabricksError("AUTH_REQUIRED", "This sign-in was revoked or replaced.", "Sign in again.")
    }
    if (prev !== undefined) {
      const stale = prev.revoked
        ? gen <= prev.generation
        : gen < prev.generation || (gen === prev.generation && prev.binding !== undefined && prev.binding !== binding)
      if (stale) {
        throw new DatabricksError("AUTH_REQUIRED", "This sign-in was revoked or replaced.", "Sign in again.")
      }
    }
    const accepted = await this.remember(settings.alias, credential, "read", epoch)
    const afterEpoch = this.revocationEpoch.get(settings.alias) ?? 0
    const afterRevokes = this.revokeCount.get(settings.alias) ?? 0
    const afterPrev = this.latestGeneration.get(settings.alias)
    const stillMatchesActive =
      afterPrev !== undefined && !afterPrev.revoked && afterPrev.generation === gen && afterPrev.binding === binding
    if (!accepted && (afterRevokes !== revokes || afterPrev?.revoked || (afterEpoch !== epoch && !stillMatchesActive))) {
      throw new DatabricksError("AUTH_REQUIRED", "This sign-in was revoked or replaced.", "Sign in again.")
    }
    return this.checked({ accessToken: credential.access, expiresAt: credential.expires, scopes: stored.grantedScopes }, scopes, settings, host, stored)
  }

  /**
   * The security binding of design §3.1: the token's workspace and role must be the configured ones, so an edit of
   * `opencode.json` can neither redirect the token nor change the identity an agent runs as. Returns the workspace.
   */
  private binding(settings: AccountSettings, stored: SignIn): string {
    const signInHost = parseWorkspaceHost(stored.host, this.input.options.allowCustomHost).host
    if (settings.host !== undefined) {
      const configured = parseWorkspaceHost(settings.host, this.input.options.allowCustomHost)
      if (configured.host !== signInHost) {
        throw new DatabricksError(
          "AUTH_REQUIRED",
          `The stored sign-in for ${settings.alias} is for ${signInHost}, and accounts.${settings.alias}.host is ${configured.host}.`,
          `Sign in to ${configured.host} again, or restore the account's host.`,
        )
      }
    }
    const wanted = settings.role
    // A role chosen on the sign-in form with no `role` option is the bound identity, and stays it. Only a configured
    // role that differs from the bound one is a mismatch: it cannot change the identity until the next browser sign-in.
    if (wanted !== undefined && wanted !== stored.roleGroupId) {
      throw new DatabricksError(
        "AUTH_REQUIRED",
        `accounts.${settings.alias}.role is ${wanted}, and the sign-in is bound to ${stored.roleGroupId !== undefined ? `role ${stored.roleGroupId}` : "no role"}.`,
        "A config change cannot change the identity a token runs as: sign in again with the role you want.",
      )
    }
    return signInHost
  }

  /** The scope check before any call (design §3.3): a missing scope is `AUTH_SCOPE_MISSING`, and nothing is fetched. */
  private checked(token: Omit<Token, "host">, needed: readonly string[], settings: AccountSettings, host: string, stored?: SignIn): Token {
    const granted = stored?.grantedScopes ?? token.scopes
    const missing = needed.filter((scope) => scope !== "any" && !granted.includes(scope) && !granted.includes("all-apis"))
    if (missing.length === 0) return { ...token, scopes: granted, host }
    const next = missing
      .map((scope) => {
        const feature = featureOfScope(scope)
        return feature && !settings.features.includes(feature)
          ? `Add "${feature}" to accounts.${settings.alias}.features, then sign in again.`
          : `Ask the account admin to allow the ${scope} scope on the app connection (changes can take 30 minutes), then sign in again.`
      })
      .join(" ")
    throw new DatabricksError("AUTH_SCOPE_MISSING", `The sign-in for ${settings.alias} does not carry the ${missing.join(", ")} ${missing.length === 1 ? "scope" : "scopes"}. Databricks was not called.`, next)
  }
}

export interface CreateAuthInput {
  /** The host context; typed structurally by `types.ts`, so no private host package is imported. */
  readonly ctx: unknown
  readonly options: Options
  /** Test seams; production takes the process's. */
  readonly fetch?: typeof globalThis.fetch
  readonly now?: () => number
  readonly env?: NodeJS.ProcessEnv
  readonly runCli?: CliRunner
  readonly cliCommand?: string
  readonly storage?: SummaryStorage
  readonly onRevoke?: (alias: string, host?: string) => void
  readonly authorizeEndpoint?: string
  readonly tokenEndpoint?: string
  readonly timeoutMs?: number
  /** Optional in-memory connector-token broker cache seam for tests. */
  readonly broker?: BrokerTokenCache
  /** Defer `manager.sync()` and event watching until the returned `sync()` is called (so `register` installs guards first). */
  readonly deferSync?: boolean
}

/** Non-secret per-alias summary returned by `accounts_list`. */
export interface AccountListEntry {
  readonly account: string
  readonly integration: string
  readonly mode: "interactive" | "pat" | "m2m" | "cli" | "broker"
  readonly host?: string
  readonly credentialID?: string
  readonly label?: string
  readonly active: boolean
}

/** One OAuth integration per interactive account, plus non-secret account listing, dynamic account management, revoke and watcher disposal. */
export interface AuthSetup {
  readonly port: AuthPort
  readonly problems: readonly string[]
  readonly profiles?: () => readonly AccountProfile[]
  readonly sync?: () => Promise<void>
  readonly addAccount?: (input?: DynamicAccountAddInput) => Promise<DynamicAccountResult<DynamicAccountAddOutput>>
  readonly removeAccount?: (input: DynamicAccountRemoveInput) => Promise<DynamicAccountResult<DynamicAccountRemoveOutput>>
  readonly accountDetails?: (alias: string) => Promise<AccountListEntry>
  readonly statuses?: () => Promise<readonly AccountStatus[]>
  readonly revoke?: (alias: string) => Promise<void>
  readonly dispose?: () => Promise<void>
}

const WATCHED_EVENTS = ["integration.updated", "credential.updated", "credential.switched"] as const

function sanitizeLabel(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined
  const clean = raw.replace(/\p{Cc}+/gu, " ").replace(/\s+/g, " ").trim().slice(0, 200)
  return clean === "" ? undefined : clean
}

function safeHost(raw: string | undefined, allowCustomHost: boolean): string | undefined {
  if (raw === undefined || raw === "") return undefined
  try {
    return parseWorkspaceHost(raw, allowCustomHost).host
  } catch {
    return undefined
  }
}

/**
 * The auth port and the one integration per alias, through the contract's `accounts` module. The plugin holds the
 * credentials: an interactive alias signs in through its own integration (`databricks` or `databricks-<alias>`), while
 * a headless alias reads its token from the environment or the CLI and needs no sign-in.
 */
export async function createAuth(input: CreateAuthInput & { readonly manifest: Manifest }): Promise<AuthSetup> {
  const oauthChecked = oauthClientOptions(input.options as unknown as Record<string, unknown>)
  if (!oauthChecked.ok) {
    throw new DatabricksError("OPTIONS_INVALID", oauthChecked.problems.join("; "), "Fix options.oauth in opencode.json (no client secret, no callback port, HTTPS URLs only).")
  }
  validateAccounts(input.options)
  const context = input.ctx as AuthContext
  const fetch = input.fetch ?? globalThis.fetch
  const now = input.now ?? Date.now
  const env = input.env ?? process.env
  const configuredAccounts = accountSettings(input.options)
  const fallbackAccounts: readonly AccountSettings[] = (() => {
    if (configuredAccounts.length > 0) return []
    const plan = accountsOf(input.manifest, input.options as unknown as Record<string, unknown>)
    if (!plan.ok) return []
    return plan.value.accounts.map((account) => ({
      alias: account.alias,
      mode: "interactive" as const,
      ...(input.options.host !== undefined ? { host: input.options.host } : {}),
      features: [],
      scopes: "fine" as const,
    }))
  })()

  const firstAccount =
    configuredAccounts.find((account) => account.alias === DEFAULT_ALIAS) ??
    configuredAccounts[0] ??
    fallbackAccounts[0]
  const firstAccountCeiling: AccountCeiling = {
    scopes: firstAccount?.scopes ?? "fine",
    features: firstAccount !== undefined ? [...firstAccount.features] : [],
  }

  const profileToSettings = (account: AccountProfile): AccountSettings | undefined => {
    const staticEntry = settingsOf(input.options, account.alias)
    if (staticEntry !== undefined) return staticEntry
    if (account.profile === undefined) {
      return (
        fallbackAccounts.find((entry) => entry.alias === account.alias) ?? {
          alias: account.alias,
          mode: "interactive",
          ...(input.options.host !== undefined ? { host: input.options.host } : {}),
          features: [...firstAccountCeiling.features],
          scopes: firstAccountCeiling.scopes,
        }
      )
    }
    try {
      return addedSettingsFromProfile(account.alias, account.profile, input.options.host, firstAccountCeiling, { clamp: true })
    } catch {
      return undefined
    }
  }

  let getLiveSettings = (): readonly AccountSettings[] => (configuredAccounts.length > 0 ? configuredAccounts : fallbackAccounts)
  const lookupSettings = (alias: string): AccountSettings | undefined =>
    getLiveSettings().find((account) => account.alias === alias) ??
    settingsOf(input.options, alias) ??
    fallbackAccounts.find((account) => account.alias === alias)

  const brokerCache =
    input.broker ??
    createBrokerTokenCache({
      env,
      fetch,
      now,
    })

  const core = new AuthCore({
    options: input.options,
    credentials: { read: (alias, signal) => readHostCredential(context.integration.connection, alias, signal) },
    summaries: new SignInSummaries(input.storage ?? context.storage),
    env,
    now,
    fetch,
    broker: brokerCache,
    ...(fallbackAccounts.length > 0 ? { fallbackAccounts } : {}),
    getSettings: () => getLiveSettings(),
    ...(input.onRevoke !== undefined ? { onRevoke: input.onRevoke } : {}),
    ...(input.runCli !== undefined ? { runCli: input.runCli } : {}),
    ...(input.cliCommand !== undefined ? { cliCommand: input.cliCommand } : {}),
    ...(input.tokenEndpoint !== undefined ? { tokenEndpoint: input.tokenEndpoint } : {}),
  })
  await core.load()

  const manager = createDynamicAccountsManager(context, {
    manifest: input.manifest,
    options: input.options as unknown as Record<string, unknown>,
    // `options.oauth` is validated above and intentionally not forwarded to Databricks workspace OAuth endpoints.
    auth: (account): readonly IntegrationMethodRegistration[] => {
      const settings = profileToSettings(account)
      if (settings === undefined || settings.mode !== "interactive") return []
      try {
        validateAccountSettings(settings, input.options.allowCustomHost)
      } catch {
        return []
      }
      return [
        {
          integrationID: "",
          method: { id: OAUTH_METHOD_ID, type: "oauth", label: "Sign in with Databricks", form: signInForm(settings) },
          authorize: async (answer: Record<string, unknown>) => {
            const authEpoch = core.identityEpoch(settings.alias)
            const parsed = readSignInAnswer(answer, settings, input.options.allowCustomHost)
            const authorization = await authorizeDatabricks({
              alias: settings.alias,
              host: parsed.host.host,
              clientId: parsed.clientId,
              scopes: requestedScopes(settings.features, parsed.scopes),
              choice: parsed.scopes,
              redirect: parsed.redirect,
              fetch,
              now,
              ...(parsed.roleGroupId !== undefined ? { roleGroupId: parsed.roleGroupId } : {}),
              ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
              ...(input.authorizeEndpoint !== undefined ? { authorizeEndpoint: input.authorizeEndpoint } : {}),
              ...(input.tokenEndpoint !== undefined ? { tokenEndpoint: input.tokenEndpoint } : {}),
            })
            return {
              url: authorization.url,
              instructions: authorization.instructions,
              expiresAt: authorization.expiresAt,
              mode: "auto" as const,
              callback: authorization.callback.then(async (credential) => {
                if (core.identityEpoch(settings.alias) !== authEpoch) {
                  throw new DatabricksError("AUTH_REQUIRED", "This sign-in was superseded or revoked.", "Use the latest sign-in, or sign in again.")
                }
                if (!(await core.remember(settings.alias, credential, "sign-in", authEpoch))) {
                  throw new DatabricksError("AUTH_REQUIRED", "This sign-in was superseded or revoked.", "Use the latest sign-in, or sign in again.")
                }
                return credential
              }),
              submit: authorization.submit,
            }
          },
          refresh: (credential: HostCredential) => core.refresh(settings.alias, credential),
          revoke: (credential: HostCredential) => core.revoke(settings.alias, credential),
        },
      ]
    },
  })

  getLiveSettings = () => {
    const live = manager.profiles()
    const resolved: AccountSettings[] = []
    for (const profile of live) {
      const settings = profileToSettings(profile)
      if (settings !== undefined) resolved.push(settings)
    }
    if (resolved.length > 0) return resolved
    return configuredAccounts.length > 0 ? configuredAccounts : fallbackAccounts
  }

  const problems: string[] = []
  const lastConnections = new Map<string, string | undefined>()
  const aliasGenerations = new Map<string, number>()

  let accountOpQueue: Promise<void> = Promise.resolve()
  const runAccountOp = <T>(work: () => Promise<T>): Promise<T> => {
    const run = accountOpQueue.then(work, work)
    accountOpQueue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  const aliasGeneration = (alias: string): number => aliasGenerations.get(alias) ?? 0
  const bumpAliasGeneration = (alias: string): void => {
    aliasGenerations.set(alias, aliasGeneration(alias) + 1)
  }

  const interactiveAliases = (): string[] =>
    getLiveSettings()
      .filter((account) => account.mode === "interactive")
      .map((account) => account.alias)

  const checkAlias = async (alias: string): Promise<void> => {
    const generation = aliasGeneration(alias)
    if (!interactiveAliases().includes(alias)) return
    const conn = await context.integration?.connection?.active(integrationIdFor(alias)).catch(() => undefined)
    await runAccountOp(async () => {
      if (aliasGeneration(alias) !== generation || !interactiveAliases().includes(alias)) return
      const id = conn?.type === "credential" && typeof conn.id === "string" && conn.id !== "" ? conn.id : undefined
      const previous = lastConnections.get(alias)
      if (id !== undefined) lastConnections.set(alias, id)
      else lastConnections.delete(alias)
      if (previous !== undefined && previous !== id) {
        await core.revoke(alias)
      }
    })
  }

  const stopped = new AbortController()
  let watchTask: Promise<void> | undefined
  const startWatcher = (): void => {
    if (watchTask !== undefined || stopped.signal.aborted) return
    const subscribe = context.event?.subscribe
    if (subscribe === undefined) return
    watchTask = (async () => {
      try {
        for (const alias of interactiveAliases()) {
          if (stopped.signal.aborted) break
          await checkAlias(alias).catch(() => undefined)
        }
        for await (const _event of subscribe({ types: [...WATCHED_EVENTS], signal: stopped.signal })) {
          if (stopped.signal.aborted) break
          for (const alias of interactiveAliases()) {
            if (stopped.signal.aborted) break
            await checkAlias(alias).catch(() => undefined)
          }
        }
      } catch {
        // Subscription errors never break plugin lifecycle.
      }
    })()
  }

  const sync = async (): Promise<void> =>
    runAccountOp(async () => {
      const registered = await manager.sync()
      problems.splice(0, problems.length, ...registered.problems)
      startWatcher()
    })

  if (input.deferSync !== true) {
    await sync()
  }

  const addAccount = async (rawInput?: DynamicAccountAddInput): Promise<DynamicAccountResult<DynamicAccountAddOutput>> =>
    runAccountOp(async () => {
      if (rawInput !== undefined && typeof rawInput === "object" && rawInput !== null && !Array.isArray(rawInput)) {
        const candidate = rawInput.alias
        if (candidate !== undefined) {
          if (typeof candidate !== "string" || candidate === "__proto__" || candidate === "constructor" || candidate === "prototype") {
            return {
              ok: false,
              code: "ACCOUNT_INVALID",
              what: `alias "${String(candidate)}" is invalid or reserved`,
              next: "Choose a lowercase letter followed by up to 31 lowercase letters or digits, or omit alias to generate one.",
            }
          }
          const isStatic = Object.hasOwn(input.options.accounts ?? {}, candidate)
          const existingAliases = new Set(manager.profiles().map((profile) => profile.alias))
          if (isStatic || (existingAliases.has(candidate) && candidate !== DEFAULT_ALIAS)) {
            return {
              ok: false,
              code: "ACCOUNT_DUPLICATE",
              what: `account "${candidate}" already exists`,
              next: "Choose a different alias or omit it to generate one.",
            }
          }
          if (candidate === DEFAULT_ALIAS) {
            return {
              ok: false,
              code: "ACCOUNT_INVALID",
              what: `"${DEFAULT_ALIAS}" is reserved for the default account`,
              next: "Choose a different alias or omit it to generate one.",
            }
          }
        }
        if (rawInput.profile !== undefined && (typeof rawInput.profile !== "object" || rawInput.profile === null || Array.isArray(rawInput.profile))) {
          return {
            ok: false,
            code: "ACCOUNT_INVALID",
            what: "profile must be an object",
            next: "Pass a profile matching the manifest's profile schema.",
          }
        }
        const probeAlias = typeof candidate === "string" && /^[a-z][a-z0-9]{0,31}$/u.test(candidate) ? candidate : "account"
        let resolvedSettings: AccountSettings
        try {
          resolvedSettings = addedSettingsFromProfile(probeAlias, rawInput.profile, input.options.host, firstAccountCeiling)
          validateAccountSettings(resolvedSettings, input.options.allowCustomHost)
        } catch (error) {
          if (error instanceof DatabricksError) {
            return { ok: false, code: "ACCOUNT_INVALID", what: error.detail, next: error.nextStep }
          }
          return { ok: false, code: "ACCOUNT_INVALID", what: error instanceof Error ? error.message : String(error), next: "Fix the account profile and try again." }
        }
        const resolvedInput: DynamicAccountAddInput = {
          ...rawInput,
          profile: {
            mode: resolvedSettings.mode,
            features: [...resolvedSettings.features],
          },
        }
        const result = await manager.add(resolvedInput)
        if (result.ok) {
          bumpAliasGeneration(result.value.alias)
          lastConnections.delete(result.value.alias)
          problems.splice(0, problems.length, ...result.value.problems)
        }
        return result
      }
      const result = await manager.add({
        profile: {
          mode: "interactive",
          features: [...firstAccountCeiling.features],
        },
      })
      if (result.ok) {
        bumpAliasGeneration(result.value.alias)
        lastConnections.delete(result.value.alias)
        problems.splice(0, problems.length, ...result.value.problems)
      }
      return result
    })

  const removeAccount = async (rawInput: DynamicAccountRemoveInput): Promise<DynamicAccountResult<DynamicAccountRemoveOutput>> =>
    runAccountOp(async () => {
      const result = await manager.remove(rawInput)
      if (result.ok) {
        bumpAliasGeneration(result.value.alias)
        lastConnections.delete(result.value.alias)
        await core.revoke(result.value.alias)
        problems.splice(0, problems.length, ...result.value.problems)
      }
      return result
    })

  const accountDetails = async (alias: string): Promise<AccountListEntry> => {
    const settings = lookupSettings(alias)
    const integration = integrationIdFor(alias)
    const mode = settings?.mode ?? "interactive"
    const summary = core.summary(alias)
    const host = safeHost(settings?.host ?? summary?.host, input.options.allowCustomHost)
    if (mode !== "interactive") {
      const active =
        mode === "pat"
          ? Boolean(settings?.tokenEnv && env[settings.tokenEnv]?.trim())
          : mode === "m2m"
            ? Boolean(settings?.clientId && settings.clientSecretEnv && env[settings.clientSecretEnv]?.trim())
            : mode === "cli"
              ? Boolean(settings?.profile)
              : brokerCache.current(alias) !== undefined
      return {
        account: alias,
        integration,
        mode,
        ...(host === undefined ? {} : { host }),
        active,
      }
    }
    const conn = await context.integration?.connection?.active(integration).catch(() => undefined)
    const credentialID = conn?.type === "credential" && typeof conn.id === "string" && conn.id !== "" ? conn.id : undefined
    const label = conn?.type === "credential" ? sanitizeLabel(conn.label) : undefined
    return {
      account: alias,
      integration,
      mode,
      ...(host === undefined ? {} : { host }),
      ...(credentialID === undefined ? {} : { credentialID }),
      ...(label === undefined ? {} : { label }),
      active: conn !== undefined,
    }
  }

  const statuses = async (): Promise<readonly AccountStatus[]> => {
    const entries = await Promise.all(manager.profiles().map((profile) => accountDetails(profile.alias)))
    return entries.map((entry) => ({
      alias: entry.account,
      state: entry.active ? "ready" : "needs_sign_in",
    }))
  }

  return {
    port: core.port,
    problems,
    profiles: () => manager.profiles(),
    sync,
    addAccount,
    removeAccount,
    accountDetails,
    statuses,
    revoke: async (alias: string) =>
      runAccountOp(async () => {
        bumpAliasGeneration(alias)
        lastConnections.delete(alias)
        await core.revoke(alias)
      }),
    dispose: async () => {
      stopped.abort()
      await watchTask?.catch(() => undefined)
    },
  }
}
