---
name: databricks
description: "Use for a Databricks workspace: Unity Catalog, SQL warehouses, Databricks SQL, Query History, jobs, saved, warehouse, job and catalog snapshots, with plan then commit changes. Not for BigQuery or another warehouse. A warehouse start is a separate effect ask action."
---

# Databricks

Use this skill for Databricks workspaces, Unity Catalog and Databricks SQL warehouses. For BigQuery, Google Cloud SQL
or another provider's warehouse, use that provider's skill instead; do not send Databricks tool names or SQL path rules
there.

Pick the account first. With more than one alias every account-taking method takes `account`; omitting it is
`ACCOUNT_REQUIRED`, and an unknown alias is `ACCOUNT_UNKNOWN`. `tools.databricks.accounts_list` lists configured aliases
without reading content. `tools.databricks.probe` answers the alias owner and the scopes the sign-in actually holds, which
may be fewer than the scopes requested at sign-in.

## Read

- `tools.databricks.catalog` and `tools.databricks.warehouses` are free control-plane reads.
  `tools.databricks.table` lists metadata for free; a sample or lineage runs a statement and carries effect `ask`.
- `tools.databricks.query` runs one read through the guarded read path; `tools.databricks.explain` validates it without
  running it; both carry effect `ask` because the warehouse statement can bill. `tools.databricks.statement` reads a
  statement by id and follows result chunks.
- `tools.databricks.history`, `tools.databricks.jobs` and `tools.databricks.workspace` read Query History, jobs and
  workspace paths. Query and run results include the workspace link for the statement or run when the host is a
  Databricks workspace host.
- `tools.databricks.events_list` reads `databricks.queries` (personal SQL text) and `databricks.runs` (workspace job
  runs). `databricks.saved` is a pull-only personal snapshot of arbitrary saved-query rows; `databricks.warehouses`,
  `databricks.jobs` and `databricks.catalogs` are free pull-only table snapshots read by
  `tools.databricks.warehouses_read`, `tools.databricks.jobs_read` and `tools.databricks.catalogs_read`.
- `tools.databricks.saved_list` lists saved queries as `id#sha256`; confirm exactly one `id#sha256` in `scope.queries`
  for `tools.databricks.saved_read`. It reads one chosen saved query on a warehouse that is already running, and that
  statement carries effect `ask` and bills while it runs.

A read never starts a warehouse. If a warehouse is stopped, plan a start with `tools.databricks.plan_start` and commit it
with `tools.databricks.start`. Starting is a separate write with effect `ask` and action effect `spend`; it is asked at
`ask-changes`, denied at `read-only`, and allowed by default at `all` unless your OpenCode rules ask or deny. Paid
methods carry effect `ask` and an unknown-price cost shape in vendor units, never zero USD; free metadata reads and
previews stay available. Previews give resolved targets, units, a finite conditional USD upper bound in whole
microdollars, an unverified price provenance gap and what remains unknown; a plugin budget or configured rate is not
host spend authority. Configured option limits such as `budget`, `maxRows`, `maxStartSize`, `maxRunSize`,
`maxRunSeconds`, `maxSaveRows` and `maxSaveBytes` still refuse when exceeded. Look for `BUDGET_EXCEEDED` and do not
retry a refused paid call. After an uncertain paid call, keep the reservation, do not retry automatically and reconcile
`system.billing.usage`.

## Change

Every change is planned, then committed. A plan writes nothing and answers a preview. Show it, then call the commit with
`{ planId }` and nothing else. A plan commits once, expires after 15 minutes and is bound to its account. If a plan is
refused as another class, use that class's plan. An ambiguous job or notebook submit is never retried automatically:
check `databricks_jobs` before any new attempt.

| Plan | Commit |
|---|---|
| `tools.databricks.plan_write` | `tools.databricks.write` |
| `tools.databricks.plan_delete` | `tools.databricks.delete` |
| `tools.databricks.plan_share` | `tools.databricks.share` |
| `tools.databricks.plan_export` | `tools.databricks.export` |
| `tools.databricks.plan_run` | `tools.databricks.run` |
| `tools.databricks.plan_admin` | `tools.databricks.admin` |

The write, delete, share, export, run and admin actions change data or governance. Write, delete, export and admin are
irreversible. Share reaches other principals and is irreversible. Run can spend at job compute rates and its effects are
unknown until it runs. Export data leaves the governed boundary through its planned action; a declined export is not
run.

## Control

The four control actions work the same way: a plan previews one action on an object this account already owns, and its
commit takes only `{ planId }`.

| Plan | Commit | What the commit does |
|---|---|---|
| `tools.databricks.plan_save` | `tools.databricks.save` | Previews a full-result file write and its conditional cost bound; the paid commit carries effect `ask`. |
| `tools.databricks.plan_cancel` | `tools.databricks.cancel` | Cancels a statement or job run this identity started; free. |
| `tools.databricks.plan_stop` | `tools.databricks.stop` | Stops a warehouse; free, and refused while another identity's statement runs on it. |
| `tools.databricks.plan_start` | `tools.databricks.start` | Previews the start cost bound; a stopped-warehouse commit carries effect `ask`, while a running warehouse is a free no-op. |

## Confirmation and access

The `access` option is `all`, `ask-changes` or `read-only`. At `all` every method is allowed by default unless
`effect: "deny"` or your OpenCode rules say otherwise; at `ask-changes` every mutating method asks; at `read-only` every
mutating method is denied. A host-signed action grant is available over RPC for an action commit. A refusal is final: do
not look for another tool or alias to make the same change.

## Errors

Every failure is `CODE: What happened. Next step: What to do.` Read the next step. `NEEDS_SIGN_IN` means sign in to that
alias; `SCOPE_MISSING` means the sign-in lacks a scope and names the feature to add; `PLAN_INVALID` means plan again;
`PERMISSION_DENIED` means the access level, the person's rules or a decline refused the call. `BUDGET_EXCEEDED` means a
configured budget or cost limit was exceeded; nothing was charged.
An uncertain submit is never retried automatically: check `tools.databricks.history` and reconcile
`system.billing.usage` before any new paid attempt.
