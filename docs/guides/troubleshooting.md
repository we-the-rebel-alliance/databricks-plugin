# Troubleshooting

Every failure reads `CODE: What happened. Next step: What to do.` Start with `status` when the plugin does not behave:
it reports every alias as `ready`, `needs_sign_in` or `error` and never reads a table. The complete code list is in
[Errors](../reference/errors.md).

## No Databricks tools, or `NEEDS_SIGN_IN`

Sign in to that account: `/connect` and choose Databricks, or run `opencode auth login databricks` for the default
account and `opencode auth login databricks-<alias>` for another. In an app without a terminal, open its list of
providers in the settings and sign in there. A sign-in the host holds is used while its access
token is valid; once it expires, sign in again from the host that holds it.

## `ACCOUNT_REQUIRED` or `ACCOUNT_UNKNOWN`

The plugin serves several aliases and the call names none, or names one it does not have. Pass `account`, one of the
aliases `status` lists. `status` is the real list.

## A warehouse is stopped

A read or a plan never starts a warehouse. Its refusal names `databricks_start`, whose plan is `databricks_plan_start`:
the plan checks the start policy and answers the least estimate and conditional upper bound for a start. A commit for a
stopped warehouse bills until it auto-stops and uses an unknown-price cost in vendor units; `ask-changes` asks fresh and
`read-only` denies it, while `all` allows it by default unless explicit user OpenCode rules ask or deny, and configured
option and cost limits always apply. A plan for an already running warehouse sends nothing and remains a free no-op.
Use a warehouse that is already running, or change the access level or rules to suit your confirmation policy.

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
free call. `UNAVAILABLE` on a paid operation after dispatch means its outcome and measured usage are uncertain: keep the
reservation, do not retry automatically, check `history` and reconcile `system.billing.usage` before another paid call.
Use `status` if the state is still unclear.

## `HOST_UNTESTED`

`v0.0.11` is a release for OpenCode 2.6.7; other releases start and `status` reports them as untested. Only a
missing host function refuses. `allowUntestedHost` is accepted and has no effect.

## The docs site does not build

Run the commands CI runs:

```sh
python3 -m venv .venv && .venv/bin/pip install -r docs/requirements.txt
.venv/bin/mkdocs build --strict
```

A strict build fails on a broken link, a page missing from `nav`, or a page not in `docs/`.
