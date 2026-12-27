# Errors

Every failure reads `CODE: What happened. Next step: What to do.`. The code is one of the contract's 21; the sentence
after it names the specific reason, such as a stopped warehouse, a plan that expired or a table outside the fence. The
generated table in the repository README and in [Capabilities](../capabilities.md) is the complete list of codes.

## Sign-in and accounts

| Code | What to do |
|---|---|
| `NEEDS_SIGN_IN` | Sign in to that alias: `/connect` and choose Databricks, or `opencode auth login databricks` (`databricks-<alias>` for another). |
| `SCOPE_MISSING` | Add the feature the message names to the account's `features`, then sign in again; or ask the admin to allow the scope on the app connection. |
| `ACCOUNT_REQUIRED` | Pass `account`, one of the aliases `status` lists. |
| `ACCOUNT_UNKNOWN` | The alias is not configured. Add it under `accounts` and sign in to its integration. |
| `ACCOUNT_MISMATCH` | The item or cursor belongs to another account. Read again under the account that issued it. |

## Input, host and options

| Code | What to do |
|---|---|
| `INPUT_INVALID` | Fix the input against the method's schema. The message names the reason: a name that cannot be qualified, a second statement, a stopped warehouse, an expired plan, or a save path outside `resultsDir`. |
| `HOST_UNTESTED` | OpenCode 2.6.7 is the targeted beta host; other releases start and `status` reports them as untested. Only a missing host function refuses. `allowUntestedHost` is accepted and has no effect. |
| `OPTIONS_INVALID` | The options do not match their schema. See [Configuration](../configuration.md). |
| `SCHEMA_VIOLATION` | An answer did not keep the contract's shape, or a bundled skill file is malformed. The error names the file. |

## Reads and results

| Code | What to do |
|---|---|
| `CURSOR_INVALID` | Read again without the cursor, or pass the cursor with the account and source that issued it. |
| `CURSOR_EXPIRED` | Databricks no longer keeps the history the cursor names. Read again without it. |
| `RATE_LIMITED` | Wait for the time the message names, then make the same call. |
| `BUDGET_EXCEEDED` | A paid operation would exceed a configured local refuse budget or another configured option limit. Nothing was sent; use a free metadata or preview path, or raise the limit. |
| `SOURCE_DISABLED` | Turn the source or the action back on for the person. |
| `TOO_LARGE` | Read a smaller window, or use `save` for a result larger than the inline caps. |
| `UNAVAILABLE` | Once a paid call may have reached Databricks, its outcome and usage are uncertain: do not retry automatically, reconcile `system.billing.usage`, then call `status` if needed. |

## Permissions, plans and grants

| Code | What to do |
|---|---|
| `PERMISSION_DENIED` | A rule, the fence, the inline rules, the admin switch or Databricks refused the call. The message names which. Change the rule or ask for the privilege. |
| `PLAN_INVALID` | The plan is missing, expired, already used, belongs to another session, or changed before the commit. Plan the change again. |
| `PLAN_USED` | The plan was already committed. Plan again before the next commit. |
| `GRANT_INVALID` | The action grant did not verify or was already spent. Ask the person again. |
| `SOURCE_UNKNOWN` | The plugin declares no such source. Use `databricks.queries`, `databricks.runs` or `databricks.saved`. |

## A malformed skill file

Setup reads every `skills/<id>/SKILL.md` and parses its frontmatter as YAML. A block scalar (`>`, `|`, `>-`, `|-`)
registers its text; a bare marker, invalid YAML or a missing field fails setup with `SCHEMA_VIOLATION`. Reinstall the
plugin or fix the file named in the error.
