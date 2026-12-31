/**
 * One account is one workspace (design §3.1). These are the option-derived settings, the mode-specific requirements
 * checked at setup, and the `AccountInfo` the auth port hands to every tool and to status.
 *
 * The settings hold no credential: the environment-variable names, the profile name, and the client JSON identify
 * where a value is read, and the client ID of a public app connection is public [11][12]. A missing requirement of a
 * headless mode is an option error (`OPTIONS_INVALID`) at setup, before any call: an account with no environment
 * variable can never work, and failing at startup says so once instead of on every tool call.
 */
import type { Feature } from "../methods.js"
import { DatabricksError } from "../domain/errors.js"
import { AccountSchema, AddedAccountSchema, type Options } from "../options.js"
import type { AccountInfo, Mode } from "../ports.js"
import { parseWorkspaceHost } from "./host.js"
import type { ScopeChoice } from "./scopes.js"

export interface AccountSettings {
  readonly alias: string
  readonly mode: Mode
  readonly host?: string
  readonly clientId?: string
  readonly role?: string
  readonly features: readonly Feature[]
  readonly warehouse?: string
  readonly catalog?: string
  readonly schema?: string
  readonly scopes: ScopeChoice
  readonly fence?: { readonly allow?: readonly string[]; readonly deny?: readonly string[] }
  readonly inline?: { readonly deny?: readonly string[]; readonly piiTags?: readonly string[] }
  readonly tokenEnv?: string
  readonly clientSecretEnv?: string
  readonly profile?: string
}

function toAccountSettings(alias: string, account: NonNullable<Options["accounts"]>[string], defaultHost?: string): AccountSettings {
  if (account.credential !== undefined) {
    if (account.mode !== "pat") {
      invalidOption(alias, "credential", "is only supported with mode pat", "Use mode pat with tokenEnv or credential, or remove credential.")
    }
    if (account.tokenEnv !== undefined && account.tokenEnv !== account.credential.name) {
      invalidOption(alias, "credential.name", "conflicts with tokenEnv", "Name the same environment variable in tokenEnv and credential.name, or keep only one.")
    }
  }
  const host = account.host ?? defaultHost
  const tokenEnv = account.tokenEnv ?? account.credential?.name
  return {
    alias,
    mode: account.mode,
    ...(host !== undefined ? { host } : {}),
    ...(account.clientId !== undefined ? { clientId: account.clientId } : {}),
    ...(account.role !== undefined ? { role: account.role } : {}),
    features: [...account.features],
    ...(account.warehouse !== undefined ? { warehouse: account.warehouse } : {}),
    ...(account.catalog !== undefined ? { catalog: account.catalog } : {}),
    ...(account.schema !== undefined ? { schema: account.schema } : {}),
    scopes: account.scopes,
    ...(account.fence !== undefined ? { fence: account.fence } : {}),
    ...(account.inline !== undefined ? { inline: account.inline } : {}),
    ...(tokenEnv !== undefined ? { tokenEnv } : {}),
    ...(account.clientSecretEnv !== undefined ? { clientSecretEnv: account.clientSecretEnv } : {}),
    ...(account.profile !== undefined ? { profile: account.profile } : {}),
  }
}

function parseProfileError(alias: string, issues: readonly { readonly code: string; readonly path: readonly PropertyKey[]; readonly keys?: readonly string[]; readonly message: string }[]): never {
  const issue = issues[0]
  const basePath = issue?.path.map(String) ?? []
  const path = issue?.code === "unrecognized_keys" ? [...basePath, issue.keys?.[0] ?? ""].filter(Boolean).join(".") : basePath.join(".")
  const message = issue?.code === "unrecognized_keys" ? "this option does not exist or is not allowed in an added account profile" : (issue?.message ?? "invalid value")
  throw new DatabricksError(
    "OPTIONS_INVALID",
    path ? `accounts.${alias}.${path} is invalid: ${message}.` : `accounts.${alias} profile is invalid: ${message}.`,
    "Pass only supported Databricks account profile fields.",
  )
}

/** Parse one operator-configured static account profile object into validated `AccountSettings`. */
export function settingsFromProfile(alias: string, rawProfile: Readonly<Record<string, unknown>> | undefined, defaultHost?: string): AccountSettings {
  const parsed = AccountSchema.safeParse(rawProfile ?? {})
  if (!parsed.success) parseProfileError(alias, parsed.error.issues as never)
  return toAccountSettings(alias, parsed.data, defaultHost)
}

export interface AccountCeiling {
  readonly scopes: ScopeChoice
  readonly features: readonly Feature[]
}

/**
 * Parse one runtime `accounts_add` profile object using the closed `dynamicProfile` schema (`mode`, `features`).
 *
 * Host comes strictly from operator config. When `ceiling` is supplied (derived from the first configured account),
 * `scopes` always inherits from it and omitted `features` inherit from it. Explicit `features` wider than `ceiling`
 * are refused unless `clamp` is true (used when loading pre-existing stored records).
 */
export function addedSettingsFromProfile(
  alias: string,
  rawProfile: Readonly<Record<string, unknown>> | undefined,
  operatorHost?: string,
  ceiling?: AccountCeiling,
  options?: { readonly clamp?: boolean },
): AccountSettings {
  const clamp = options?.clamp === true
  const baseScopes: ScopeChoice = ceiling?.scopes ?? "fine"
  const baseFeatures: readonly Feature[] = ceiling?.features ?? []
  const allowedFeatures = new Set<Feature>(baseFeatures)

  if (clamp && rawProfile !== undefined) {
    for (const key of Object.keys(rawProfile)) {
      if (key !== "mode" && key !== "features") {
        invalidOption(
          alias,
          key,
          "is not allowed in a stored dynamic account profile",
          "Remove unsupported fields from the stored dynamic account profile.",
        )
      }
    }
    const rawMode = rawProfile.mode
    if (rawMode !== undefined && rawMode !== "interactive" && rawMode !== "broker") {
      invalidOption(alias, "mode", 'must be "interactive" or "broker"', 'Set mode to "interactive" or "broker".')
    }
    const mode: Mode = rawMode === "broker" ? "broker" : "interactive"
    const rawFeatures = rawProfile.features
    const features: Feature[] = Array.isArray(rawFeatures)
      ? rawFeatures.filter(
          (feature): feature is Feature =>
            (feature === "jobs" || feature === "workspace" || feature === "files") && allowedFeatures.has(feature),
        )
      : [...baseFeatures]
    return {
      alias,
      mode,
      ...(operatorHost !== undefined ? { host: operatorHost } : {}),
      features,
      scopes: baseScopes,
    }
  }

  const parsed = AddedAccountSchema.safeParse(rawProfile ?? {})
  if (!parsed.success) parseProfileError(alias, parsed.error.issues as never)

  let features: Feature[]
  if (parsed.data.features === undefined) {
    features = [...baseFeatures]
  } else if (ceiling === undefined) {
    features = [...parsed.data.features]
  } else {
    const widened = parsed.data.features.filter((feature) => !allowedFeatures.has(feature))
    if (widened.length > 0) {
      const allowedText = baseFeatures.length > 0 ? baseFeatures.join(", ") : "none"
      invalidOption(
        alias,
        "features",
        `cannot widen past the first account's features (${allowedText}): ${widened.join(", ")}`,
        "Omit features to inherit from the first account, or choose a subset of its features.",
      )
    }
    features = parsed.data.features.filter((feature) => allowedFeatures.has(feature))
  }

  return {
    alias,
    mode: parsed.data.mode ?? "interactive",
    ...(operatorHost !== undefined ? { host: operatorHost } : {}),
    features,
    scopes: baseScopes,
  }
}

/** Every configured account; empty when `options.accounts` is absent. */
export function accountSettings(options: Options): AccountSettings[] {
  const configured = options.accounts
  if (!configured) return []
  return Object.entries(configured).map(([alias, account]) => toAccountSettings(alias, account, options.host))
}

/** The account `alias`, or the sole configured account when omitted; undefined when ambiguous or unknown. */
export function settingsOf(options: Options, alias?: string): AccountSettings | undefined {
  const all = accountSettings(options)
  if (alias === undefined) return all.length === 1 ? all[0] : undefined
  return all.find((account) => account.alias === alias)
}

const option = (alias: string, key: string) => `accounts.${alias}.${key}`

function invalidOption(alias: string, key: string, why: string, next: string): never {
  throw new DatabricksError("OPTIONS_INVALID", `${option(alias, key)} ${why}.`, next)
}

const CLIENT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/u
export const ROLE_GROUP = /^\d{1,40}$/u

/** Check one account's mode-specific settings. */
export function validateAccountSettings(account: AccountSettings, allowCustomHost: boolean): void {
  const { alias, mode } = account
  if (account.host !== undefined) parseWorkspaceHost(account.host, allowCustomHost)
  if (account.clientId !== undefined && !CLIENT_ID.test(account.clientId)) {
    invalidOption(alias, "clientId", "is not an OAuth client ID", "Copy the client ID from the app connection in the account console.")
  }
  if (account.role !== undefined && !ROLE_GROUP.test(account.role)) {
    invalidOption(
      alias,
      "role",
      "is not a numeric group ID",
      "Use the numeric ID of the role's backing group (account console → Identity and access → Groups); Databricks' assume_group takes the group ID.",
    )
  }
  if (mode === "interactive") return
  if (mode === "pat" && account.role !== undefined) {
    invalidOption(alias, "role", "cannot apply to mode pat", "A personal access token is the person's own identity; use interactive or m2m to assume a role.")
  }
  if (account.host === undefined) invalidOption(alias, "host", mode === "broker" ? "is required for mode broker" : "is required for a headless mode", "Set the workspace URL in operator settings, such as https://dbc-1234abcd-5678.cloud.databricks.com.")
  if (mode === "broker") return
  if (mode === "pat" && account.tokenEnv === undefined) {
    invalidOption(alias, "tokenEnv", "is required for mode pat", "Name the environment variable that holds the personal access token, for example DATABRICKS_TOKEN.")
  }
  if (mode === "m2m") {
    if (account.clientId === undefined) {
      invalidOption(alias, "clientId", "is required for mode m2m", "Set the service principal's client ID, which is its application ID.")
    }
    if (account.clientSecretEnv === undefined) {
      invalidOption(alias, "clientSecretEnv", "is required for mode m2m", "Name the environment variable that holds the OAuth secret, for example DATABRICKS_CLIENT_SECRET.")
    }
  }
  if (mode === "cli" && account.profile === undefined) {
    invalidOption(alias, "profile", "is required for mode cli", "Name the Databricks CLI profile, such as DEFAULT, that `databricks auth login` created.")
  }
}

/**
 * Check every account's mode-specific settings at setup. Interactive accounts may leave `host` and `clientId` to the
 * sign-in form; a host that is set must be valid now, so a typo fails at startup instead of at the browser.
 */
export function validateAccounts(options: Options): void {
  if (options.host !== undefined) parseWorkspaceHost(options.host, options.allowCustomHost)
  for (const account of accountSettings(options)) {
    validateAccountSettings(account, options.allowCustomHost)
  }
}

/**
 * The account as the ports see it. Undefined when no workspace host is known yet: an interactive account whose host is
 * only asked at sign-in cannot be described until that sign-in happened (or its cached summary is loaded).
 *
 * A role bound at sign-in is shown when the configuration does not name one: the person chose it on the form, and it is
 * the identity the token carries. A configured role that differs from the bound one is `AUTH_REQUIRED` at the token, so
 * it is not shown as if it were in force.
 */
export type AccountBase = Omit<AccountInfo, "enforcement">

export function accountInfo(account: AccountSettings, snapshotHost: string | undefined, allowCustomHost: boolean, roleGroupId?: string): AccountBase | undefined {
  const raw = account.host ?? snapshotHost
  if (!raw) return undefined
  const { host, cloud } = parseWorkspaceHost(raw, allowCustomHost)
  const role =
    account.mode === "interactive"
      ? roleGroupId !== undefined && (account.role === undefined || account.role === roleGroupId)
        ? { groupId: roleGroupId }
        : undefined
      : account.role !== undefined
        ? { groupId: account.role }
        : undefined
  return {
    alias: account.alias,
    mode: account.mode,
    host,
    cloud,
    features: account.features,
    ...(role ? { role } : {}),
    ...(account.warehouse !== undefined ? { warehouse: account.warehouse } : {}),
    ...(account.catalog !== undefined ? { catalog: account.catalog } : {}),
    ...(account.schema !== undefined ? { schema: account.schema } : {}),
    ...(account.fence !== undefined ? { fence: account.fence } : {}),
    ...(account.inline !== undefined ? { inline: account.inline } : {}),
  }
}

