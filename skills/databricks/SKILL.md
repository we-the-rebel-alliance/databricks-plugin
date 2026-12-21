---
name: databricks
description: "Use for Databricks reads and changes: browse Unity Catalog, run read-only SQL, read Query History and jobs, read saved queries, and plan then commit writes. A warehouse start is its own planned, asked action."
---

# Databricks

Pick the account first: every method takes `account` when the plugin has more than one alias. `tools.databricks.probe`
answers the alias and its owner without reading content.

## Read

- `tools.databricks.catalog`, `tools.databricks.table`, `tools.databricks.warehouses` are free control-plane reads.
- `tools.databricks.query` runs one read through the guarded read path; `tools.databricks.explain` validates it without running it.
- `tools.databricks.statement` reads one statement's state and next chunk.
- `tools.databricks.history`, `tools.databricks.jobs` and `tools.databricks.workspace` read Query History, jobs and workspace paths.
- `tools.databricks.events_list` reads the `databricks.queries` and `databricks.runs` event sources.

A read never starts a warehouse. If the warehouse is stopped, plan a start with `tools.databricks.plan_start` and commit
it; `start` is a write with effect `ask`, so it asks at every level where it may run. At `read-only` it is refused.

## Change

Every change is planned, then committed. A plan answers a preview; show it, then call the commit with `{ planId }` and
nothing else. A plan commits once and expires after 15 minutes. If a change is refused as another class, use that
class's plan.

| Plan | Commit |
|---|---|
| `tools.databricks.plan_write` | `tools.databricks.write` |
| `tools.databricks.plan_delete` | `tools.databricks.delete` |
| `tools.databricks.plan_share` | `tools.databricks.share` |
| `tools.databricks.plan_export` | `tools.databricks.export` |
| `tools.databricks.plan_run` | `tools.databricks.run` |
| `tools.databricks.plan_admin` | `tools.databricks.admin` |

## Control

The four control actions work the same way: a plan previews one action on an object this account already owns, and its
commit takes only `{ planId }`.

| Plan | Commit | What the commit does |
|---|---|---|
| `tools.databricks.plan_save` | `tools.databricks.save` | Writes a query's full result to a file under the results directory. |
| `tools.databricks.plan_cancel` | `tools.databricks.cancel` | Cancels a statement or job run this identity started. |
| `tools.databricks.plan_stop` | `tools.databricks.stop` | Stops a warehouse; refused while another identity's statement runs on it. |
| `tools.databricks.plan_start` | `tools.databricks.start` | Starts a stopped warehouse, which bills until it auto-stops. |

## Errors

Every failure is `CODE: What happened. Next step: What to do.` Read the next step. `NEEDS_SIGN_IN` means sign in to
that alias; `PLAN_INVALID` means plan again; `PERMISSION_DENIED` means the access level or the person's rules refused.
