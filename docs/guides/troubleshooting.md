# Troubleshooting

Every failure reads `CODE: What happened. Next step: What to do.` Start with `status` when the plugin does not behave:
it reports every alias as `ready`, `needs_sign_in` or `error` and never reads a table. The complete code list is in
[Errors](../reference/errors.md).

## No Databricks tools, or `NEEDS_SIGN_IN`

Sign in to that account: `/connect` and choose Databricks, or run `opencode auth login databricks` for the default
account and `opencode auth login databricks-<alias>` for another. A sign-in the host holds is used while its access
token is valid; once it expires, sign in again from the host that holds it.

## `ACCOUNT_REQUIRED` or `ACCOUNT_UNKNOWN`

The plugin serves several aliases and the call names none, or names one it does not have. Pass `account`, one of the
aliases `status` lists. `status` is the real list.

## A warehouse is stopped

A read or a plan never starts a warehouse. Its refusal names `databricks_start`, whose plan is `databricks_plan_start`:
the plan checks the start policy and answers the least a start costs, and the commit starts it and always asks. At
`read-only` the commit is refused. Use a warehouse that is already running, or ask the person to allow the start.

## A read is refused as more than one statement

The read path accepts one statement. A semicolon, a session statement (`USE`, `SET`, `DECLARE`, a temporary object), an
`IDENTIFIER(...)` name, or a function it cannot verify is refused. Name tables fully, pass values in `params`, and
plan a statement that changes something with its class's plan method.

## `PLAN_INVALID` or `PLAN_USED`

A plan lives for 15 minutes and runs once. A plan that expired, was already committed, belongs to another session or
saw a changed target is refused. Plan the change again and commit the new id.

## `PERMISSION_DENIED`

A permission rule, the account's fence, its inline rules, the admin switch or Databricks refused the call. The
message names which one. Change the rule or the `access` level, or ask for the privilege the message names; the plugin
never routes around it.

## `RATE_LIMITED` or `UNAVAILABLE`

`RATE_LIMITED` means Databricks asked the plugin to slow down: wait for the time the message names, then make the same
call. `UNAVAILABLE` means Databricks or the network could not be reached, or an ambiguous submit was not found in
history. Retry once, then call `status`, and check `history` after an ambiguous submit.

## `HOST_UNTESTED`

OpenCode is outside the plugin's `>=2.5.1 <2.7.0` range. Install 2.6.4. `allowUntestedHost` exists for one migration
and should stay `false`.

## The docs site does not build

Run the commands CI runs:

```sh
python3 -m venv .venv && .venv/bin/pip install -r docs/requirements.txt
.venv/bin/mkdocs build --strict
```

A strict build fails on a broken link, a page missing from `nav`, or a page not in `docs/`.
