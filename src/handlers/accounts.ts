/**
 * `accounts_list`: every configured Databricks account alias, in the options' order, without mutating active credentials.
 */
import * as z from "zod"
import { accountsOf } from "@we-the-rebel-alliance/plugin-contract/accounts"
import { TRUST } from "@we-the-rebel-alliance/plugin-contract/events"
import type { Manifest } from "@we-the-rebel-alliance/plugin-contract/manifest"
import { type MethodHandler, RegisterError, refusal } from "@we-the-rebel-alliance/plugin-contract/register"
import { accountSettings, type AccountListEntry } from "../accounts.js"
import { integrationIdFor } from "../auth/form.js"
import type { Deps } from "./deps.js"
import { Inputs, Outputs } from "./schemas.js"

interface AccountsListParts {
  readonly manifest: Manifest
  readonly deps: Deps
  readonly accountDetails?: ((alias: string) => Promise<AccountListEntry>) | undefined
}

function toJsonSchema(schema: z.ZodType, io: "input" | "output"): Record<string, unknown> {
  const generated = z.toJSONSchema(schema, { target: "draft-2020-12", io, unrepresentable: "any" }) as Record<string, unknown>
  delete generated["$schema"]
  return generated
}

async function fallbackEntry(deps: Deps, alias: string): Promise<AccountListEntry> {
  const settings = accountSettings(deps.options ?? ({} as Deps["options"])).find((account) => account.alias === alias)
  const mode = settings?.mode ?? "interactive"
  const active =
    mode === "pat"
      ? Boolean(settings?.tokenEnv && process.env[settings.tokenEnv]?.trim())
      : mode === "m2m"
        ? Boolean(settings?.clientId && settings?.clientSecretEnv && process.env[settings.clientSecretEnv]?.trim())
        : mode === "cli"
          ? Boolean(settings?.profile)
          : false
  return {
    account: alias,
    integration: integrationIdFor(alias),
    mode,
    ...(settings?.host === undefined ? {} : { host: settings.host }),
    active,
  }
}

export function createAccountsListHandler(parts: AccountsListParts): MethodHandler {
  return {
    description: "List every configured Databricks account alias with its integration, mode, non-secret connection details and whether its sign-in is active.",
    input: toJsonSchema(Inputs.accounts_list, "input"),
    output: toJsonSchema(Outputs.accounts_list, "output"),
    async run(input) {
      if (typeof input !== "object" || input === null || Array.isArray(input)) {
        throw new RegisterError(refusal("INPUT_INVALID", "accounts_list input must be an object", "Pass {} with no extra fields."))
      }
      const extra = Object.keys(input)
      if (extra.length > 0) {
        throw new RegisterError(refusal("INPUT_INVALID", `accounts_list takes no input fields; remove ${extra.join(", ")}`, "Pass {} with no extra fields."))
      }
      const live = parts.deps.getAccounts?.()
      const aliases =
        live !== undefined
          ? live.map((account) => account.alias)
          : (() => {
              const plan = accountsOf(parts.manifest, (parts.deps.options ?? {}) as unknown as Record<string, unknown>)
              return plan.ok ? plan.value.accounts.map((account) => account.alias) : []
            })()
      const accounts = await Promise.all(
        aliases.map((alias) => (parts.accountDetails !== undefined ? parts.accountDetails(alias) : fallbackEntry(parts.deps, alias))),
      )
      return { accounts, trust: TRUST }
    },
  }
}
