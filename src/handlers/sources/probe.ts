/**
 * `probe` (contract §11): who the account is, for a source's consent. It reads no content, only the workspace's
 * `GET /api/2.0/preview/scim/v2/Me`, and answers the contract's `{ source?, account, owner, trust }`.
 */
import { refusal, RegisterError } from "@we-the-rebel-alliance/plugin-contract/register"
import { probeResult } from "@we-the-rebel-alliance/plugin-contract/events"
import type { Handler } from "../types.js"
import { sourceError } from "./errors.js"
import { ownerOf } from "./owner.js"
import { recordsOf } from "./records.js"

/** The source ids a probe may name: the short name or the descriptor's id. */
const SOURCES: Readonly<Record<string, string>> = {
  queries: "queries",
  runs: "runs",
  saved: "saved",
  "databricks.queries": "queries",
  "databricks.runs": "runs",
  "databricks.saved": "saved",
}

const probe: Handler<"probe"> = async (input, call, deps) => {
  const asked = input.source ?? "queries"
  const name = SOURCES[asked]
  if (name === undefined) throw new RegisterError(refusal("SOURCE_UNKNOWN", `This plugin has no source "${asked}".`, "Pass databricks.queries, databricks.runs or databricks.saved."))
  const aliases = Object.keys(deps.options.accounts ?? {})
  let account: string
  if (input.account !== undefined && input.account !== "") {
    account = input.account
  } else if (aliases.length === 1) {
    account = aliases[0]!
  } else if (aliases.length > 1) {
    throw new RegisterError(refusal("ACCOUNT_REQUIRED", `${aliases.length} Databricks accounts are configured and the call names none.`, `Pass account, one of: ${aliases.join(", ")}.`))
  } else {
    const known = deps.auth?.accounts?.() ?? []
    if (known.length === 1 && known[0]) {
      account = known[0].alias
    } else if (known.length > 1) {
      throw new RegisterError(refusal("ACCOUNT_REQUIRED", `${known.length} Databricks accounts are available and the call names none.`, `Pass account, one of: ${known.map((entry) => entry.alias).join(", ")}.`))
    } else {
      throw new RegisterError(refusal("ACCOUNT_REQUIRED", "No Databricks account is configured for this call.", "Configure an account under options.accounts, or pass account explicitly."))
    }
  }
  if (aliases.length > 0 && !aliases.includes(account)) {
    throw new RegisterError(refusal("ACCOUNT_UNKNOWN", `This plugin has no account "${account}".`, `Pass one of: ${aliases.join(", ")}.`))
  }
  const host = deps.auth.account(account).host
  const epoch = deps.auth.identityEpoch?.(account)
  const me = await deps.databricks.me(account, call.signal)
  const token = await deps.auth.token(account, [], call.signal)
  if (epoch !== undefined && deps.auth.identityEpoch?.(account) !== epoch) {
    throw sourceError("UNAVAILABLE", "The account sign-in changed while verifying identity.", "Retry the probe for the active sign-in.")
  }
  await deps.auth.recordIdentity?.(account, { host, userId: me.id, userName: me.userName }, epoch)
  if (epoch !== undefined && deps.auth.identityEpoch?.(account) !== epoch) {
    throw sourceError("UNAVAILABLE", "The account sign-in changed while verifying identity.", "Retry the probe for the active sign-in.")
  }
  recordsOf(deps).put(account, host, { userId: me.id, userName: me.userName, ...(me.displayName ? { displayName: me.displayName } : {}), at: deps.clock.now() })
  return probeResult({ source: name, account, owner: ownerOf(me, host) }, { scopes: token.scopes })
}

export default probe
