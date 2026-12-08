/**
 * The OAuth scopes: what a sign-in asks for, and what a call needs (design §3.3).
 *
 * Databricks scopes are per API family, never per read and write, so they never make a token read-only [8]. What they
 * do is make whole families unavailable: an account signed in without `jobs` can never run a job, whatever the plugin
 * does. The plugin asks for the base families every read needs, plus one scope per configured feature, or for
 * `all-apis` when the app was made in the account console with All APIs [11][12].
 *
 * The check before a call is the other half: the auth port compares the granted scopes with the call's before the
 * fetch exists, so a call whose family was not granted answers `AUTH_SCOPE_MISSING` without touching Databricks.
 */
import type { Feature } from "../methods.js"

/** The scopes every sign-in requests: the three API families the reads use, and the identity claims [8][9][30]. */
export const BASE_SCOPES: readonly string[] = ["sql", "unity-catalog", "query-history", "openid", "email", "profile", "offline_access"]

/** One API family per feature, in the order the sheet lists them (design §3.3). */
export const FEATURE_SCOPES: Readonly<Record<Feature, string>> = { jobs: "jobs", workspace: "workspace", files: "files" }

/** The sign-in form's choice: fine-grained scopes, or the one scope an All APIs app allows. */
export type ScopeChoice = "fine" | "all-apis"

/**
 * What a sign-in with this choice requests. `all-apis` is requested with `offline_access`, as Databricks' U2M example
 * does, so the sign-in can refresh [9]. Features are deduplicated and always come in the sheet's order.
 */
export function requestedScopes(features: readonly Feature[], choice: ScopeChoice): string[] {
  if (choice === "all-apis") return ["all-apis", "offline_access"]
  const selected = Object.keys(FEATURE_SCOPES).filter((feature): feature is Feature => features.includes(feature as Feature))
  return [...BASE_SCOPES, ...selected.map((feature) => FEATURE_SCOPES[feature])]
}

/** The feature a missing scope belongs to, when it is one; the next step names it. */
export function featureOfScope(scope: string): Feature | undefined {
  return (Object.keys(FEATURE_SCOPES) as Feature[]).find((feature) => FEATURE_SCOPES[feature] === scope)
}
