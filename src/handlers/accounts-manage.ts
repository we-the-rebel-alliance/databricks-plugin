/**
 * `accounts_add` and `accounts_remove`: runtime management of dynamic Databricks accounts on the primary `databricks`
 * RPC door, backed by `createDynamicAccountsManager` (`accounts.dynamic.v1` in plugin storage).
 */
import * as z from "zod"
import {
  ACCOUNTS_REMOVE_SCHEMA,
  type DynamicAccountAddInput,
  type DynamicAccountAddOutput,
  type DynamicAccountErrorCode,
  type DynamicAccountRemoveInput,
  type DynamicAccountRemoveOutput,
  type DynamicAccountResult,
} from "@we-the-rebel-alliance/plugin-contract/accounts"
import type { ErrorCode } from "@we-the-rebel-alliance/plugin-contract/events"
import type { JsonSchema } from "@we-the-rebel-alliance/plugin-contract/manifest"
import { refusal, RegisterError, type MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import { AddedAccountSchema } from "../options.js"

function closedProfileJsonSchema(): JsonSchema {
  const generated = z.toJSONSchema(AddedAccountSchema, { target: "draft-2020-12", io: "input", unrepresentable: "any" }) as Record<string, unknown>
  delete generated["$schema"]
  return generated as unknown as JsonSchema
}

const CLOSED_ADD_INPUT: JsonSchema = {
  type: "object",
  properties: {
    alias: {
      type: "string",
      pattern: "^[a-z][a-z0-9]{0,31}$",
      description: "Optional account alias: one lowercase letter, then up to 31 lowercase letters or digits (never default).",
    },
    profile: closedProfileJsonSchema(),
    label: {
      type: "string",
      minLength: 1,
      maxLength: 160,
      description: "Optional display label for the account.",
    },
    ownerId: {
      type: "string",
      minLength: 1,
      maxLength: 320,
      description: "Optional owner identifier for the account.",
    },
  },
  additionalProperties: false,
}

const ADD_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    alias: { type: "string", minLength: 1 },
    name: { type: "string", minLength: 1 },
    addedAt: { type: "string", minLength: 1 },
    label: { type: "string", minLength: 1 },
    ownerId: { type: "string", minLength: 1 },
    problems: { type: "array", items: { type: "string" } },
  },
  required: ["alias", "name", "addedAt", "problems"],
  additionalProperties: false,
}

const REMOVE_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    alias: { type: "string", minLength: 1 },
    name: { type: "string", minLength: 1 },
    removed: { type: "boolean", const: true },
    problems: { type: "array", items: { type: "string" } },
  },
  required: ["alias", "name", "removed", "problems"],
  additionalProperties: false,
}

/** Dynamic account add/remove hooks wired into handlers by `setup`. */
export interface DynamicAccountsController {
  add(input?: DynamicAccountAddInput): Promise<DynamicAccountResult<DynamicAccountAddOutput>>
  remove(input: DynamicAccountRemoveInput): Promise<DynamicAccountResult<DynamicAccountRemoveOutput>>
}

export interface AccountsManageParts {
  readonly controller?: DynamicAccountsController | undefined
  readonly onAccountsChanged?: (() => Promise<void>) | undefined
}

function errorCodeFor(code: DynamicAccountErrorCode): ErrorCode {
  if (code === "ACCOUNT_UNKNOWN") return "ACCOUNT_UNKNOWN"
  if (code === "UNSUPPORTED") return "UNAVAILABLE"
  return "INPUT_INVALID"
}

/** `accounts_add`: add a dynamic Databricks account alias at runtime without restarting the plugin. */
export function createAccountsAddHandler(parts: AccountsManageParts): MethodHandler {
  return {
    description:
      "Add a dynamic Databricks account alias at runtime without restarting the plugin. Inputs: optional alias, profile, label and ownerId.",
    input: CLOSED_ADD_INPUT,
    output: ADD_OUTPUT,
    async run(input) {
      if (typeof input === "object" && input !== null && !Array.isArray(input) && "profile" in input) {
        const rawProfile = (input as { profile?: unknown }).profile
        if (rawProfile !== undefined) {
          if (typeof rawProfile !== "object" || rawProfile === null || Array.isArray(rawProfile)) {
            throw new RegisterError(
              refusal(
                "INPUT_INVALID",
                "profile must be an object",
                "Pass only supported account profile fields (no host, profile, tokenEnv, clientSecretEnv or broker settings).",
              ),
            )
          }
          const parsed = AddedAccountSchema.safeParse(rawProfile)
          if (!parsed.success) {
            const issue = parsed.error.issues[0]
            const basePath = issue?.path.map(String) ?? []
            const path =
              issue?.code === "unrecognized_keys"
                ? [...basePath, issue.keys[0] ?? ""].filter(Boolean).join(".")
                : basePath.join(".")
            const detail =
              issue?.code === "unrecognized_keys"
                ? `profile.${path} is not allowed in accounts_add`
                : path
                  ? `profile.${path} is invalid: ${issue?.message ?? "invalid value"}`
                  : `profile is invalid: ${issue?.message ?? "invalid value"}`
            throw new RegisterError(
              refusal(
                "INPUT_INVALID",
                detail,
                "Pass only supported account profile fields; workspace host, CLI profile, env vars and broker endpoints come strictly from operator settings.",
              ),
            )
          }
        }
      }
      if (parts.controller === undefined) {
        throw new RegisterError(
          refusal(
            "UNAVAILABLE",
            "dynamic account management is not enabled in this runtime",
            "Configure accounts in opencode.json, or start the plugin with storage support.",
          ),
        )
      }
      const result = await parts.controller.add(input as DynamicAccountAddInput)
      if (!result.ok) {
        throw new RegisterError(refusal(errorCodeFor(result.code), result.what, result.next))
      }
      await parts.onAccountsChanged?.()
      return result.value
    },
  }
}

/** `accounts_remove`: remove one dynamic Databricks account alias at runtime without disturbing sibling accounts. */
export function createAccountsRemoveHandler(parts: AccountsManageParts): MethodHandler {
  return {
    description:
      "Remove one dynamic Databricks account alias at runtime without disturbing sibling accounts. Input: alias.",
    input: ACCOUNTS_REMOVE_SCHEMA,
    output: REMOVE_OUTPUT,
    async run(input) {
      if (parts.controller === undefined) {
        throw new RegisterError(
          refusal(
            "UNAVAILABLE",
            "dynamic account management is not enabled in this runtime",
            "Configure accounts in opencode.json, or start the plugin with storage support.",
          ),
        )
      }
      const result = await parts.controller.remove(input as unknown as DynamicAccountRemoveInput)
      if (!result.ok) {
        throw new RegisterError(refusal(errorCodeFor(result.code), result.what, result.next))
      }
      await parts.onAccountsChanged?.()
      return result.value
    },
  }
}
