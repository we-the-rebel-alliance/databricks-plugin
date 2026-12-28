/**
 * Host-neutral connector-token broker client for `mode: "broker"` accounts.
 *
 * Delegates token resolution to `@we-the-rebel-alliance/plugin-contract/credentials`'s `connectorToken(kind, options)`,
 * keeping OAuth client secrets and refresh tokens strictly outside the VM (`Symbol.for("opencode.plugin.connectorToken")`
 * or `OPENCODE_CONNECTOR_TOKEN_URL`). Never passes standalone `ctx.integration`, so broker mode refuses cleanly when the
 * host connector bridge is absent and never falls back to PAT, M2M or CLI credentials. Tokens are kept only in memory
 * until `expiresAtMs - 30s` and evicted immediately on `401`, `NEEDS_SIGN_IN`, `NOT_CONFIGURED` or revocation.
 */
import {
  CONNECTOR_TOKEN_AUTH_ENV,
  CONNECTOR_TOKEN_URL_ENV,
  DEFAULT_CONNECTOR_TOKEN_SYMBOL,
  DEFAULT_RESOURCE_TOKEN_SYMBOL,
  connectorToken,
} from "@we-the-rebel-alliance/plugin-contract/credentials"
import { DatabricksError } from "../domain/errors.js"

export const CONNECTOR_TOKEN_SYMBOL = DEFAULT_CONNECTOR_TOKEN_SYMBOL
export { CONNECTOR_TOKEN_AUTH_ENV, CONNECTOR_TOKEN_URL_ENV }

/** Honest status sentence shown when the organisation administrator has not configured Databricks yet. */
export const NOT_CONFIGURED_MESSAGE = "Your administrator has not set up Databricks yet."

const REFRESH_MARGIN_MS = 30_000
const UNCONFIGURED_DETAIL = /\b404\b|not[_\s-]?configured|unconfigured/iu

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

export interface BrokerToken {
  readonly token: string
  readonly expiresAtMs?: number
  readonly grantedScopes?: readonly string[]
}

export interface BrokerResolverOptions {
  readonly kind?: string
  readonly orgId?: string
  readonly sessionID?: string
  readonly endpoint?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly fetch?: typeof globalThis.fetch
  readonly now?: () => number
  readonly scopes?: readonly string[]
  readonly forceRefresh?: boolean
}

function normalizeExpiryMs(expiresAt: number | undefined, expiresIn: number | undefined, nowMs: number): number | undefined {
  if (expiresAt !== undefined && Number.isFinite(expiresAt)) {
    return expiresAt > 1e12 ? expiresAt : expiresAt * 1000
  }
  if (expiresIn !== undefined && Number.isFinite(expiresIn)) {
    return nowMs + Math.max(0, Math.floor(expiresIn)) * 1000
  }
  return undefined
}

function hasBridgeSymbol(): boolean {
  try {
    const store = globalThis as unknown as Record<symbol, unknown>
    const direct = store[Symbol.for(DEFAULT_CONNECTOR_TOKEN_SYMBOL)]
    if (typeof direct === "function") return true
    if (isRecord(direct) && (typeof direct.connectorToken === "function" || typeof direct.token === "function")) return true
    const shared = store[Symbol.for(DEFAULT_RESOURCE_TOKEN_SYMBOL)]
    return isRecord(shared) && typeof shared.connectorToken === "function"
  } catch {
    return false
  }
}

/** True when a host connector-token endpoint URL or global bridge symbol is present. */
export function hasHostBroker(
  endpoint?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const url = endpoint?.trim() || env[CONNECTOR_TOKEN_URL_ENV]?.trim()
  return (url !== undefined && url !== "") || hasBridgeSymbol()
}

function isUnconfiguredResult(code: string, what: string): boolean {
  if (code === "NEEDS_SIGN_IN") return true
  if (code === "UNAVAILABLE" && UNCONFIGURED_DETAIL.test(what)) return true
  return false
}

/** True when `error` indicates the administrator has not configured the Databricks connector yet. */
export function isBrokerNotConfiguredError(error: unknown): boolean {
  return error instanceof DatabricksError && error.code === "AUTH_REQUIRED" && error.detail === NOT_CONFIGURED_MESSAGE
}

/** Resolve one short-lived Databricks access token for `alias` through `plugin-contract`'s `connectorToken`. */
export async function resolveBrokerToken(
  alias: string,
  _method: string,
  options: BrokerResolverOptions = {},
  signal?: AbortSignal,
): Promise<BrokerToken> {
  const now = options.now ?? Date.now
  const kind = options.kind ?? "databricks"
  const scopes = options.scopes?.filter((scope) => scope !== "any")
  const scope = scopes !== undefined && scopes.length > 0 ? scopes.join(" ") : undefined

  const result = await connectorToken(kind, {
    account: alias,
    ...(options.orgId === undefined ? {} : { orgId: options.orgId }),
    ...(options.sessionID === undefined || options.sessionID === "" ? {} : { sessionID: options.sessionID }),
    ...(scope === undefined ? {} : { scope }),
    ...(scopes === undefined || scopes.length === 0 ? {} : { scopes }),
    ...(options.endpoint === undefined ? {} : { endpoint: options.endpoint }),
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.forceRefresh === true ? { forceRefresh: true } : {}),
    ...(signal === undefined ? {} : { signal }),
  })

  if (!result.ok) {
    if (isUnconfiguredResult(result.code, result.what)) {
      throw new DatabricksError(
        "AUTH_REQUIRED",
        NOT_CONFIGURED_MESSAGE,
        "Ask your administrator to set up Databricks in your workspace connector settings, then try again.",
      )
    }
    if (result.code === "PERMISSION_DENIED") {
      throw new DatabricksError("PERMISSION_DENIED", result.what, result.next)
    }
    if (result.code === "INPUT_INVALID") {
      throw new DatabricksError("INPUT_INVALID", result.what, result.next)
    }
    throw new DatabricksError("UNAVAILABLE", result.what, result.next)
  }

  const expiresAtMs = normalizeExpiryMs(result.value.expiresAt, result.value.expiresIn, now())
  const grantedScopes = result.value.grantedScopes !== undefined ? [...result.value.grantedScopes] : undefined
  return {
    token: result.value.accessToken,
    ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
    ...(grantedScopes === undefined ? {} : { grantedScopes }),
  }
}

export interface BrokerTokenCache {
  resolve(
    alias: string,
    method: string,
    signal?: AbortSignal,
    options?: { readonly forceRefresh?: boolean; readonly sessionID?: string; readonly scopes?: readonly string[] },
  ): Promise<BrokerToken>
  /** The last token resolved for this alias/session while still current, without triggering a refresh. */
  current(alias: string, sessionID?: string): string | undefined
  invalidate(alias: string, sessionID?: string): void
}

function brokerCacheKey(alias: string, sessionID: string | undefined): string {
  return `${alias}\0${sessionID ?? ""}`
}

/** In-memory cache of short-lived broker tokens per `(alias, sessionID)`, bounded by `expiresAtMs - 30s`. */
export function createBrokerTokenCache(options: {
  readonly endpointFor?: (alias: string) => string | undefined
  readonly orgIdFor?: (alias: string) => string | undefined
  readonly kindFor?: (alias: string) => string | undefined
  readonly scopesFor?: (alias: string) => readonly string[] | undefined
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly fetch?: typeof globalThis.fetch
  readonly now?: () => number
} = {}): BrokerTokenCache {
  const cache = new Map<string, BrokerToken>()
  const invalidated = new Set<string>()
  const aliasForceRefreshEpoch = new Map<string, number>()
  const seenAliasForceRefreshEpoch = new Map<string, number>()
  const generations = new Map<string, number>()
  const aliasGenerations = new Map<string, number>()
  const now = options.now ?? Date.now
  const generationOf = (key: string) => generations.get(key) ?? 0
  const aliasGenerationOf = (alias: string) => aliasGenerations.get(alias) ?? 0
  const aliasRefreshEpochOf = (alias: string) => aliasForceRefreshEpoch.get(alias) ?? 0
  const bumpGeneration = (key: string) => generations.set(key, generationOf(key) + 1)

  const clearEntry = (key: string): void => {
    cache.delete(key)
  }

  return {
    current(alias, sessionID) {
      const key = brokerCacheKey(alias, sessionID)
      const cached = cache.get(key)
      if (cached !== undefined && cached.expiresAtMs !== undefined && now() + REFRESH_MARGIN_MS < cached.expiresAtMs) {
        return cached.token
      }
      return undefined
    },
    async resolve(alias, method, signal, callOptions) {
      const sessionID = callOptions?.sessionID !== undefined && callOptions.sessionID !== "" ? callOptions.sessionID : undefined
      const key = brokerCacheKey(alias, sessionID)
      const generation = generationOf(key)
      const aliasGeneration = aliasGenerationOf(alias)
      const targetRefreshEpoch = aliasRefreshEpochOf(alias)
      const seenRefreshEpoch = seenAliasForceRefreshEpoch.get(key) ?? 0
      const needsAliasRefresh = seenRefreshEpoch < targetRefreshEpoch
      const forceRefresh = callOptions?.forceRefresh === true || invalidated.has(key) || needsAliasRefresh
      if (forceRefresh) {
        clearEntry(key)
      } else {
        const cached = cache.get(key)
        if (cached !== undefined && cached.expiresAtMs !== undefined && now() + REFRESH_MARGIN_MS < cached.expiresAtMs) {
          return cached
        }
        if (cached !== undefined) {
          clearEntry(key)
        }
      }
      const endpoint = options.endpointFor?.(alias)
      const orgId = options.orgIdFor?.(alias)
      const kind = options.kindFor?.(alias)
      const scopes = callOptions?.scopes ?? options.scopesFor?.(alias)
      let fresh: BrokerToken
      try {
        fresh = await resolveBrokerToken(
          alias,
          method,
          {
            ...(kind === undefined ? {} : { kind }),
            ...(orgId === undefined ? {} : { orgId }),
            ...(sessionID === undefined ? {} : { sessionID }),
            ...(endpoint === undefined ? {} : { endpoint }),
            ...(options.env === undefined ? {} : { env: options.env }),
            ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
            ...(forceRefresh ? { forceRefresh: true } : {}),
            now,
            ...(scopes === undefined ? {} : { scopes }),
          },
          signal,
        )
      } catch (error) {
        if (generationOf(key) === generation && aliasGenerationOf(alias) === aliasGeneration) {
          clearEntry(key)
        }
        throw error
      }
      if (generationOf(key) !== generation || aliasGenerationOf(alias) !== aliasGeneration) {
        return fresh
      }
      invalidated.delete(key)
      seenAliasForceRefreshEpoch.set(key, targetRefreshEpoch)
      if (fresh.expiresAtMs !== undefined && now() + REFRESH_MARGIN_MS < fresh.expiresAtMs) {
        cache.set(key, fresh)
      } else {
        clearEntry(key)
      }
      return fresh
    },
    invalidate(alias, sessionID) {
      if (sessionID !== undefined && sessionID !== "") {
        const key = brokerCacheKey(alias, sessionID)
        clearEntry(key)
        bumpGeneration(key)
        invalidated.add(key)
        return
      }
      const prefix = `${alias}\0`
      aliasGenerations.set(alias, aliasGenerationOf(alias) + 1)
      aliasForceRefreshEpoch.set(alias, aliasRefreshEpochOf(alias) + 1)
      for (const existing of [...cache.keys()]) {
        if (existing.startsWith(prefix)) clearEntry(existing)
      }
      for (const existing of [...invalidated]) {
        if (existing.startsWith(prefix)) invalidated.delete(existing)
      }
    },
  }
}
