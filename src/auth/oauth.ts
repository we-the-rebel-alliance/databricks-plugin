/**
 * The browser sign-in: OAuth U2M with PKCE against the workspace's own endpoint (design §3.2, D2).
 *
 * Databricks' instructions are followed literally [9]:
 * - authorize at `https://<workspace>/oidc/v1/authorize` with `response_type=code`, `client_id`, `redirect_uri`,
 *   `scope`, `state`, `code_challenge`, `code_challenge_method=S256`, and `assume_group=<group-id>` for a role;
 * - exchange the code at `https://<workspace>/oidc/v1/token` with `grant_type=authorization_code`, `code`,
 *   `client_id`, `redirect_uri`, `code_verifier` and `scope`;
 * - the answer is `{ access_token, refresh_token, scope, token_type: "Bearer", expires_in: 3600 }`;
 * - the customer's own app connection must be enabled and its `client_id` used: "If you're not using a built-in
 *   Databricks tool such as the CLI or SDKs, you must enable a custom OAuth application and use its `client_id`" [9].
 *   The app is a public client with no secret [11][12], so no secret is sent.
 *
 * The host owns the redirect, the attempt lifecycle and the sign-in screen. This module opens no listener and renders
 * no page: it returns the authorize URL and a host-driven `submit` that accepts the redirect URL a person copies from
 * the browser. The state is compared byte for byte before the code is used, a mismatched paste rejects only that paste,
 * and the code is exchanged once. A token answer without a scope list grants no unproved scope: its granted list is
 * empty until a later verified answer says otherwise.
 */
import { DISPLAY_NAME } from "../constants.js"
import { DatabricksError } from "../domain/errors.js"
import { signInMetadata } from "./credential.js"
import { createPkce, createState, sameState, type Pkce } from "./pkce.js"
import { requestToken } from "./token.js"
import type { HostCredential } from "./types.js"
import type { SignInRedirect } from "./redirect.js"
import type { ScopeChoice } from "./scopes.js"

export const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000
export const OAUTH_METHOD_ID = "databricks"

export interface AuthorizeInput {
  readonly alias: string
  readonly host: string
  readonly clientId: string
  readonly scopes: readonly string[]
  readonly choice: ScopeChoice
  readonly roleGroupId?: string
  readonly redirect: SignInRedirect
  readonly fetch: typeof globalThis.fetch
  readonly now: () => number
  readonly timeoutMs?: number
  /** Tests point these at a local endpoint; production leaves them to the workspace. */
  readonly authorizeEndpoint?: string
  readonly tokenEndpoint?: string
}

export interface Authorization {
  readonly url: string
  readonly instructions: string
  readonly expiresAt: number
  readonly mode: "auto"
  readonly callback: Promise<HostCredential>
  /** Host-owned paste path: accept the full redirect URL a person copies from the browser. */
  readonly submit: (redirect: string) => Promise<void>
}

/** The authorize URL, with every parameter Databricks' U2M page lists [9]. */
export function authorizeUrl(input: {
  readonly host: string
  readonly clientId: string
  readonly redirectUri: string
  readonly scopes: readonly string[]
  readonly state: string
  readonly pkce: Pkce
  readonly roleGroupId?: string
  readonly endpoint?: string
}): string {
  const url = new URL(input.endpoint ?? `${input.host}/oidc/v1/authorize`)
  url.searchParams.set("client_id", input.clientId)
  url.searchParams.set("redirect_uri", input.redirectUri)
  url.searchParams.set("response_type", "code")
  url.searchParams.set("state", input.state)
  url.searchParams.set("code_challenge", input.pkce.challenge)
  url.searchParams.set("code_challenge_method", "S256")
  url.searchParams.set("scope", input.scopes.join(" "))
  if (input.roleGroupId) url.searchParams.set("assume_group", input.roleGroupId)
  return url.toString()
}

/** What the person sees beside the URL: the workspace, every scope, and what a redirect error would mean. */
function instructions(input: AuthorizeInput): string {
  return `Sign in to ${DISPLAY_NAME}${input.alias === "default" ? "" : ` (${input.alias})`} at ${input.host}. This sign-in requests these scopes: ${input.scopes.join(", ")}. Databricks decides which scopes it grants; the connection reports the granted scopes after verification. If the browser cannot open ${input.redirect.uri}, copy the full address from its address bar and paste it into the sign-in prompt. Changes to an app connection can take 30 minutes.`
}

/**
 * Start one sign-in. It answers the URL, instructions and the host-owned submit path; `callback` settles when the
 * pasted redirect is verified and the code is exchanged, or rejects with the plugin's code.
 */
export async function authorizeDatabricks(input: AuthorizeInput): Promise<Authorization> {
  const pkce = createPkce()
  const state = createState()
  const now = input.now
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const tokenEndpoint = input.tokenEndpoint ?? `${input.host}/oidc/v1/token`

  let settle!: (credential: HostCredential) => void
  let fail!: (error: Error) => void
  const callback = new Promise<HostCredential>((resolve, reject) => {
    settle = resolve
    fail = reject
  })
  void callback.catch(() => {})

  let finished = false
  let processing = false
  let timer: NodeJS.Timeout | undefined

  const finish = (error?: Error, credential?: HostCredential): void => {
    if (finished) return
    finished = true
    if (timer) clearTimeout(timer)
    if (error) fail(error)
    else if (credential) settle(credential)
    else fail(new DatabricksError("AUTH_REQUIRED", "The Databricks sign-in produced no credential.", "Run /connect again and choose Databricks."))
  }

  const deniedError = (raw: string): DatabricksError => {
    const named = /^[A-Za-z0-9_.-]{1,80}$/u.test(raw) ? raw : "authorization failed"
    return named === "invalid_scope"
      ? new DatabricksError("AUTH_CLIENT_INVALID", "Databricks refused the requested scopes (invalid_scope).", "Choose the other scope set on the sign-in form (fine or all-apis), or ask the admin to allow the scope on the app connection.")
      : new DatabricksError("AUTH_REQUIRED", `The Databricks sign-in was not completed (${named}).`, "Run /connect again and choose Databricks.")
  }

  const submit = async (redirect: string): Promise<void> => {
    if (finished) throw new DatabricksError("AUTH_REQUIRED", "This sign-in attempt has already finished.", "Run /connect again and choose Databricks.")
    let url: URL
    try {
      url = new URL(redirect)
    } catch {
      throw new DatabricksError("AUTH_REQUIRED", "The pasted sign-in address is not a URL.", "Paste the full address from the browser's address bar after approving.")
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new DatabricksError("AUTH_REQUIRED", "The pasted sign-in address is not an HTTP address.", "Paste the full address from the browser's address bar after approving.")
    }
    if (!input.redirect.paths.includes(url.pathname)) {
      throw new DatabricksError("AUTH_REQUIRED", "The pasted sign-in address is not this sign-in's redirect.", "Paste the full address from the browser's address bar after approving.")
    }
    const answerState = url.searchParams.get("state") ?? ""
    if (!sameState(answerState, state)) {
      // A mismatched paste rejects only this paste; the attempt keeps waiting for the right redirect.
      throw new DatabricksError("AUTH_REQUIRED", "The pasted sign-in address does not match this attempt (state mismatch).", "Paste the full address from this sign-in attempt, or start again.")
    }
    const denied = url.searchParams.get("error")
    if (denied !== null && denied !== "") {
      const error = deniedError(denied)
      finish(error)
      throw error
    }
    const code = url.searchParams.get("code")
    if (!code) {
      const error = new DatabricksError("AUTH_REQUIRED", "The pasted sign-in address carried no authorization code.", "Paste the redirect address from the browser after approving the sign-in.")
      finish(error)
      throw error
    }
    if (processing) throw new DatabricksError("AUTH_REQUIRED", "This sign-in attempt is already being completed.", "Wait for the sign-in to finish.")
    processing = true
    try {
      const token = await requestToken({
        alias: input.alias,
        endpoint: tokenEndpoint,
        form: {
          grant_type: "authorization_code",
          code,
          client_id: input.clientId,
          redirect_uri: input.redirect.uri,
          code_verifier: pkce.verifier,
          scope: input.scopes.join(" "),
        },
        fetch: input.fetch,
        signal: new AbortController().signal,
      })
      if (!token.refreshToken) {
        throw new DatabricksError(
          "AUTH_REQUIRED",
          "Databricks returned no refresh token, so this sign-in would stop working after an hour.",
          "Ask the account admin to include the offline_access scope on the app connection, then sign in again.",
        )
      }
      const metadata = signInMetadata({
        host: input.host,
        clientId: input.clientId,
        scopes: input.choice,
        requestedScopes: input.scopes,
        // A response without a scope list proves no grant; never copy the request into the granted list.
        grantedScopes: token.scopes ?? [],
        ...(input.roleGroupId !== undefined ? { roleGroupId: input.roleGroupId } : {}),
        generation: now(),
      })
      const credential: HostCredential = {
        type: "oauth",
        methodID: OAUTH_METHOD_ID,
        refresh: token.refreshToken,
        access: token.accessToken,
        expires: Math.floor(now() + token.expiresIn * 1000),
        metadata,
      }
      finish(undefined, credential)
    } catch (error) {
      const failure = error instanceof Error ? error : new DatabricksError("UNAVAILABLE", "The Databricks sign-in failed.", "Try again.")
      finish(failure)
      throw failure
    }
  }

  // A pending sign-in must never hold the process open.
  timer = setTimeout(() => {
    const minutes = Math.max(1, Math.round(timeoutMs / 60_000))
    finish(new DatabricksError("AUTH_REQUIRED", `The Databricks sign-in timed out after ${minutes} minute${minutes === 1 ? "" : "s"}.`, "Run /connect again and choose Databricks."))
  }, timeoutMs)
  timer.unref?.()

  let url: string
  try {
    url = authorizeUrl({
      host: input.host,
      clientId: input.clientId,
      redirectUri: input.redirect.uri,
      scopes: input.scopes,
      state,
      pkce,
      ...(input.roleGroupId !== undefined ? { roleGroupId: input.roleGroupId } : {}),
      ...(input.authorizeEndpoint !== undefined ? { endpoint: input.authorizeEndpoint } : {}),
    })
  } catch (error) {
    finish(error instanceof Error ? error : new DatabricksError("UNAVAILABLE", "The authorize URL could not be built.", "Check the workspace URL."))
    throw error instanceof Error ? error : new DatabricksError("UNAVAILABLE", "The authorize URL could not be built.", "Check the workspace URL.")
  }
  return { url, instructions: instructions(input), expiresAt: now() + timeoutMs, mode: "auto", callback, submit }
}
