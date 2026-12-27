/**
 * Renewing an interactive sign-in (design §3.2, §3.4; review M1, M4).
 *
 * Databricks' partner guide's refresh request is `POST <workspace>/oidc/v1/token` with
 * `grant_type=refresh_token&refresh_token=…&client_id=…`, and its answer carries the next access token and refresh token.
 * A public app connection sends no secret [11][12], and the refresh carries no `assume_group`: the role was bound when
 * the refresh token was issued, which is live check L3's "a refresh without assume_group stays the role".
 *
 * **One sign-in, never an older one (review M1).** Each sign-in records a `generation` (the millisecond it was made) and
 * its binding (host, client ID, role group) in the credential's metadata. In memory this process keeps the newest
 * credential it has seen per account, and which refresh token it replaced:
 * - a caller that brings the token this process just consumed gets the newest credential back, without a request;
 * - a caller whose sign-in is older than the newest one gets the newest one back, never the older identity;
 * - anything else is renewed, and becomes the newest.
 * So a rotation in this process or another can never silently restore an older sign-in, drop a role, or switch a
 * workspace back.
 *
 * Single-use refresh tokens (Beta, `enable_single_use_refresh_tokens` [12]) invalidate the old token on each refresh.
 * Within this process, refreshes of one account are serialized, so two callers never race; across processes the
 * credential store is the host's (see the auth module's known limits).
 */
import { DatabricksError } from "../domain/errors.js"
import { isHostHeld, readSignIn, signInMetadata, type SignIn } from "./credential.js"
import { normalizeHost, parseWorkspaceHost } from "./host.js"
import { requestToken } from "./token.js"
import type { HostCredential } from "./types.js"

export interface LatestCredential {
  readonly credential: HostCredential
  /** The millisecond the sign-in that owns this credential was made; larger is newer. */
  readonly generation: number
  /** The refresh token this credential replaced, when it came from a rotation. */
  readonly rotatedFrom?: string
}

export interface RefreshState {
  /** The newest credential this process has seen per account and workspace host, with what it replaced. */
  readonly latest: Map<string, LatestCredential>
  /** One chain per account and workspace host, so two refreshes never race on a single-use token. */
  readonly chains: Map<string, Promise<HostCredential>>
}

export const refreshState = (): RefreshState => ({ latest: new Map(), chains: new Map() })

/** Cache key scoping refresh state to both the account alias and normalised workspace host. */
export const refreshKey = (alias: string, host: string): string => JSON.stringify([alias, normalizeHost(host)])

/** Drop every cached refresh entry belonging to `alias` across all workspace hosts. */
export function deleteRefreshAlias(state: RefreshState, alias: string): void {
  for (const key of state.latest.keys()) {
    if (key === alias) {
      state.latest.delete(key)
      continue
    }
    try {
      const parsed = JSON.parse(key) as unknown
      if (Array.isArray(parsed) && parsed[0] === alias) state.latest.delete(key)
    } catch {
      // Leave unrelated keys untouched.
    }
  }
}

/** Canonical binding string for a parsed sign-in record: normalised host, client, role, identity and requested scopes. */
export function bindingOfSignIn(stored: SignIn): string {
  return JSON.stringify([
    normalizeHost(stored.host),
    stored.clientId,
    stored.roleGroupId ?? "",
    stored.userId ?? "",
    stored.userName ?? "",
    stored.scopes,
    [...new Set(stored.requestedScopes)].sort(),
  ])
}

/** What makes two credentials the same sign-in: normalised host, client, role, identity and requested scopes. */
export function bindingOf(credential: HostCredential): string | undefined {
  const stored = readSignIn(credential.metadata)
  return stored ? bindingOfSignIn(stored) : undefined
}

export const sameSignIn = (left: HostCredential, right: HostCredential): boolean => {
  const binding = bindingOf(left)
  return binding !== undefined && binding === bindingOf(right)
}

export interface RefreshInput {
  readonly alias: string
  readonly name: string
  readonly credential: HostCredential
  readonly fetch: typeof globalThis.fetch
  readonly now: () => number
  readonly allowCustomHost?: boolean
  readonly signal?: AbortSignal
  readonly state: RefreshState
  /** Optional freshness predicate; when false, the completed refresh does not populate `state.latest`. */
  readonly isCurrent?: () => boolean
  /** Tests point this at a local endpoint; production leaves it to the workspace. */
  readonly tokenEndpoint?: string
}

const cannotRenew = (alias: string, name: string, what: string) =>
  new DatabricksError("AUTH_REQUIRED", `${what} for ${alias}, so it cannot be renewed.`, `Run /connect and choose ${name}, and sign in again.`)

/**
 * The host holds this credential's refresh token, so no request of ours can renew it: the sentinel is not a token and
 * the host is the only one that can sign in again. One attempt, no network call.
 */
const heldByHost = (alias: string, name: string) =>
  new DatabricksError(
    "AUTH_REQUIRED",
    `The stored Databricks sign-in for ${alias} is held by the host and cannot be renewed here.`,
    `Run /connect and choose ${name}, and sign in again from the host that holds the credential.`,
  )

export async function refreshSignIn(input: RefreshInput): Promise<HostCredential> {
  const { alias, name, credential, state } = input
  // Before any request: the sentinel is the host's marker, never a refresh token to POST.
  if (isHostHeld(credential)) throw heldByHost(alias, name)
  const stored: SignIn | undefined = readSignIn(credential.metadata)
  if (!stored) throw cannotRenew(alias, name, "The stored sign-in has no workspace record")
  if (!credential.refresh) throw cannotRenew(alias, name, "The stored sign-in has no refresh token")
  // The endpoint comes from the stored workspace, validated again here: a refresh must never post a token to a host
  // this plugin would not accept from the options (review LOW 3).
  const host = parseWorkspaceHost(stored.host, input.allowCustomHost ?? false).host
  const key = refreshKey(alias, host)
  const generation = stored.generation ?? 0

  const run = async (): Promise<HostCredential> => {
    if (input.isCurrent !== undefined && !input.isCurrent()) {
      throw new DatabricksError("AUTH_REQUIRED", "This sign-in was revoked or replaced.", "Sign in again.")
    }
    const latest = state.latest.get(key)
    if (latest) {
      // The caller brings the token this process consumed: it gets the rotation's answer without another request.
      if (latest.rotatedFrom === credential.refresh && latest.generation === generation && sameSignIn(latest.credential, credential)) return latest.credential
      // A newer sign-in exists: an older one is never restored over it.
      if (latest.generation > generation) return latest.credential
    }
    const token = await requestToken({
      alias,
      endpoint: input.tokenEndpoint ?? `${host}/oidc/v1/token`,
      form: {
        grant_type: "refresh_token",
        refresh_token: credential.refresh,
        client_id: stored.clientId,
      },
      fetch: input.fetch,
      signal: input.signal ?? new AbortController().signal,
    })
    const metadata = signInMetadata({
      host: stored.host,
      clientId: stored.clientId,
      scopes: stored.scopes,
      requestedScopes: stored.requestedScopes,
      grantedScopes: token.scopes ?? stored.grantedScopes,
      ...(stored.roleGroupId !== undefined ? { roleGroupId: stored.roleGroupId } : {}),
      ...(stored.generation !== undefined ? { generation: stored.generation } : {}),
      ...(stored.userId !== undefined ? { userId: stored.userId } : {}),
      ...(stored.userName !== undefined ? { userName: stored.userName } : {}),
    })
    const renewed: HostCredential = {
      ...credential,
      refresh: token.refreshToken ?? credential.refresh,
      access: token.accessToken,
      expires: Math.floor(input.now() + token.expiresIn * 1000),
      metadata,
    }
    const stillCurrent = input.isCurrent === undefined || input.isCurrent()
    const current = state.latest.get(key)
    if (
      stillCurrent &&
      (!current ||
        generation > current.generation ||
        (generation === current.generation && sameSignIn(current.credential, renewed)))
    ) {
      state.latest.set(key, { credential: renewed, generation, rotatedFrom: credential.refresh })
    }
    return renewed
  }

  const prior = state.chains.get(key)
  const chained = prior ? prior.catch(() => undefined).then(run) : run()
  state.chains.set(key, chained)
  try {
    return await chained
  } finally {
    if (state.chains.get(key) === chained) state.chains.delete(key)
  }
}
