# Databricks

**Databricks catalogues, SQL warehouses, queries, jobs and saved results, read with your own Databricks identity and changed
only through a plan and a commit.**

Databricks for OpenCode is for data engineers, analysts and platform teams who want an agent to work in a Databricks
lakehouse without handing it a free hand. The plugin browses Databricks catalogues, previews one read-only statement at
a time, reads SQL warehouses, Query History, jobs and saved queries, and turns statements and finished job runs into
events for automations and reads warehouses, jobs and catalogues as free table snapshots. Permissions are
allow-by-default under `options.access: "all"`; `ask-changes` prompts mutating calls and `read-only` denies them, while
explicit user OpenCode rules and configured option and cost limits always apply. Paid operations use an unknown-price
cost in vendor units; free metadata reads, previews and uncharged control-plane paths stay available. This plugin is for
Databricks workspaces and SQL warehouses, not for BigQuery or another provider's warehouse.

Each account alias is one workspace and one OpenCode integration. Two workspaces never share a credential, a permission
rule or a cursor.

## Start here

| Goal | Page |
|---|---|
| Install the plugin and sign in | [Installation](getting-started/installation.md) |
| Read your first table | [Quick start](getting-started/quickstart.md) |
| Set access, accounts and limits | [Configuration](configuration.md) |
| Add a second workspace | [Accounts](accounts.md) |
| Read statements on a timer | [Automations](automations.md) |
| Fix a refusal | [Troubleshooting](guides/troubleshooting.md) |

## What it declares

The plugin has 41 methods: 29 reads, four writes (`write`, `cancel`, `stop`, `start`), two deletes (`delete`, `run`),
one share, two exports (`save`, `export`) and three admin methods (`admin`, `accounts_add`, `accounts_remove`). It
declares six sources: `databricks.queries` and `databricks.runs` as event feeds, and `databricks.saved`,
`databricks.warehouses`, `databricks.jobs` and `databricks.catalogs` as snapshots (all table snapshots except
`databricks.saved`'s metered table); ten actions, `databricks.write`, `databricks.delete`, `databricks.share`,
`databricks.export`, `databricks.run`, `databricks.admin`, `databricks.save`, `databricks.cancel`, `databricks.stop` and
`databricks.start`; and one bus event, `rpc.databricks.changed`. The complete declaration is in
[Capabilities](capabilities.md); the error codes are in [Errors](reference/errors.md). The six sources are explicitly
classified (`databricks.queries` as `code`, the other five as `work`) and all stay private; the ten actions declare their
effects, reversibility and titled form fields. Spending actions declare `spend`, and paid operations use an
unknown-price cost in vendor units.

## How a read works

```mermaid
flowchart LR
  A[Agent or automation] --> B[query or events_list]
  B --> C[Read path]
  C --> D[Catalogue resolution]
  D --> E{Warehouse running?}
  E -->|no| F[Refused: call start]
  E -->|yes| G[Statement Execution API]
  G --> H[Inline rows or save]
```

The read path accepts one statement, resolves every table and function it names with free catalogue reads, applies
the account's fence and inline rules, and refuses a warehouse that is stopped. Free previews send no statement and defer
a path-sensitive read's `current_path()` check to paid execution. Paid operations use an unknown-price shape in vendor
units on stock OpenCode; at `ask-changes` every mutating method asks, at `read-only` it is denied, and at `all` it is
allowed by default unless explicit user OpenCode rules say otherwise, while configured option and cost limits always
apply. A start is a separate method, `databricks.start`, which bills until the warehouse auto-stops and never runs
inside a read or a plan. The plugin never starts a warehouse to answer a read or a plan.

## Help

- [Troubleshooting](guides/troubleshooting.md) for a sign-in, an account, a warehouse or a plan.
- [Security](reference/security.md) for what leaves the machine and what an event carries.
- [Architecture](development/architecture.md) for the provider, the read path and the OpenCode APIs.
