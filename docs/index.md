# Databricks

**Databricks catalogues, SQL warehouses, queries, jobs and saved results, read with your own Databricks identity and changed
only through a plan and a commit.**

Databricks for OpenCode is for data engineers, analysts and platform teams who want an agent to work in a Databricks
lakehouse without handing it a free hand. The plugin browses Databricks catalogues, previews one read-only statement at
a time, reads SQL warehouses, Query History, jobs and saved queries, and turns statements and finished job runs into
events for automations. On stock OpenCode paid SQL reads, the saved source read, SQL and job commits and
stopped-warehouse starts ask fresh every time with an unknown-price cost in vendor units; free metadata reads, previews
and uncharged control-plane paths stay available. This plugin is for Databricks workspaces and SQL warehouses, not for
BigQuery or another provider's warehouse.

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

The plugin has 36 methods: 26 reads, four writes (`write`, `cancel`, `stop`, `start`), two deletes (`delete`, `run`),
one share, two exports (`save`, `export`) and one admin method. It declares three sources, `databricks.queries` and
`databricks.runs` as event feeds and `databricks.saved` as a snapshot; ten actions, `databricks.write`,
`databricks.delete`, `databricks.share`, `databricks.export`, `databricks.run`, `databricks.admin`, `databricks.save`,
`databricks.cancel`, `databricks.stop` and `databricks.start`; and one bus event, `rpc.databricks.changed`. The complete
declaration is in [Capabilities](capabilities.md); the error codes are in [Errors](reference/errors.md). The three
sources are explicitly classified (`databricks.queries` as `code`, `databricks.runs` and `databricks.saved` as `work`)
and all stay private; the ten actions declare their effects, reversibility and titled form fields. Spending actions
declare `spend`, and spending commits carry `effect: ask`.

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
a path-sensitive read's `current_path()` check to paid execution. On stock OpenCode a paid read asks fresh with an
unknown-price cost in vendor units. A start is a separate method, `databricks.start`, which always asks for a stopped
warehouse and bills until it auto-stops. The plugin never starts a warehouse to answer a read or a plan.

## Help

- [Troubleshooting](guides/troubleshooting.md) for a sign-in, an account, a warehouse or a plan.
- [Security](reference/security.md) for what leaves the machine and what an event carries.
- [Architecture](development/architecture.md) for the provider, the read path and the OpenCode APIs.
