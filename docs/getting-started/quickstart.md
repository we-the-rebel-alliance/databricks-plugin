# Quick start

This path starts from nothing and ends with the agent reading table metadata and planning one bounded change. It
assumes [Installation](installation.md) is done. Free metadata reads and previews are available; paid SQL reads,
saves, job commits and stopped-warehouse starts run on metered warehouse or compute capacity and use an unknown-price
cost shape in vendor units, never zero USD. Permissions are allow-by-default under `options.access: "all"`;
`ask-changes` prompts mutating calls and `read-only` denies them, while explicit user OpenCode rules and configured
option and cost limits always apply.

## 1. Install and sign in

```sh
opencode plugin add github:we-the-rebel-alliance/databricks-plugin#v0.0.11
opencode auth login databricks
```

In an app without a terminal, open its list of providers in the settings and sign in there.

## 2. See who is signed in

Ask the agent:

```text
Which Databricks accounts are signed in?
```

`status` answers with every alias and its state, and `probe` names the owner behind the alias and the scopes its sign-in
actually holds, which may be fewer than the scopes requested at sign-in. Neither call reads a table.

## 3. List the warehouses

```text
List my Databricks SQL warehouses.
```

`warehouses` answers each warehouse's id, name, size and state; the `databricks.warehouses` snapshot offers the same
rows as a free table. A read needs a warehouse that is already running. `start` is the only method that starts one, and
it bills until the warehouse auto-stops.

## 4. Browse the catalogue

```text
List the tables in main.default.
```

`catalog` reads the Databricks catalogue with free control-plane calls, and the `databricks.catalogs` snapshot offers
the catalogue list as a free table. `table` then reads one table's columns, comment, owner and dependencies for free. A
sample or lineage query is paid and runs a statement on a running warehouse:

```json
{ "name": "main.default.my_table" }
```

## 5. Preview a read

Paid SQL reads use an unknown-price cost shape in vendor units, never zero USD. A plan preview still resolves the read
and shows its targets, units and finite conditional cost bound:

```text
Plan saving a saved query result for main.default.my_table as CSV.
```

The agent calls `plan_save` with one statement:

```json
{
  "sql": "SELECT * FROM main.default.my_table ORDER BY created_at DESC LIMIT 10",
  "warehouse": "wh-small"
}
```

No statement is sent. The preview resolves `main.default.my_table`, refuses a second statement after a semicolon,
defers any `current_path()` path check to paid execution and answers the bounded cost with its unknown gaps. A paid
`query`, `explain` or `save` commit then runs (at `ask-changes` it asks fresh first); a local `budget` with action
`refuse` still throws `BUDGET_EXCEEDED` when the next charge would exceed its ceiling, and configured option and cost
limits still refuse when exceeded. Run the statement in Databricks directly in the meantime.

A value is a named parameter, never text joined into the statement:

```json
{
  "sql": "SELECT * FROM main.default.my_table WHERE id = :id",
  "params": [{ "name": "id", "value": "42", "type": "STRING" }]
}
```

## 6. Plan a change, then commit it

Ask:

```text
Add the comment "daily orders" to main.default.my_table.
```

The agent calls `plan_write` with the statement. The plan writes nothing: it shows the targets, the warehouse, the
units, a finite conditional USD upper bound and what remains unknown, and answers a `planId`. A paid SQL or job commit
bills when run; at `ask-changes` every mutating method asks fresh, at `read-only` it is denied, and at `all` it is
allowed by default unless explicit user OpenCode rules say otherwise, while configured option and cost limits always
apply. A free control-plane warehouse edit still commits, and a commit over RPC may carry a host-signed action grant.

## 7. Add a second workspace

Add an alias, then sign in to its own integration:

```json
{
  "plugins": [
    {
      "package": "github:we-the-rebel-alliance/databricks-plugin#v0.0.11",
      "options": { "accounts": { "work": {}, "personal": {} } }
    }
  ]
}
```

```sh
opencode auth login databricks-work
opencode auth login databricks-personal
```

Every method that takes an account now needs one; leaving it out is `ACCOUNT_REQUIRED`. See [Accounts](../accounts.md)
and [Configuration](../configuration.md).

## Next

- [Automations](../automations.md) reads statements and job runs on a timer.
- [Capabilities](../capabilities.md) lists every method and its class.
- [Troubleshooting](../guides/troubleshooting.md) covers a refusal.
