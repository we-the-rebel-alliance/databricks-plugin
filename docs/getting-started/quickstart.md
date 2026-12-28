# Quick start

This path starts from nothing and ends with the agent reading table metadata and planning one bounded change. It
assumes [Installation](installation.md) is done. Free metadata reads and previews are available; paid SQL reads,
saves, job commits and stopped-warehouse starts ask fresh every time on stock OpenCode with an
unknown-price cost in vendor units, never zero USD; configured option limits still refuse when exceeded.

## 1. Install and sign in

```sh
opencode plugin add github:we-the-rebel-alliance/databricks-plugin#v0.0.0-beta.8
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

`warehouses` answers each warehouse's id, name, size and state. A read needs a warehouse that is already running.
`start` is the only method that starts one, and it asks first.

## 4. Browse the catalogue

```text
List the tables in main.default.
```

`catalog` reads the Databricks catalogue with free control-plane calls. `table` then reads one table's columns, comment,
owner and dependencies for free. A sample or lineage query is paid and asks fresh on stock OpenCode:

```json
{ "name": "main.default.my_table" }
```

## 5. Preview a read

Paid SQL reads ask fresh every time on stock OpenCode with an unknown-price cost in vendor units, never zero USD. A
plan preview still resolves the read and shows its targets, units and finite conditional cost bound:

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
`query`, `explain` or `save` commit then asks fresh and runs; a local `budget` with action `refuse` still throws\n`BUDGET_EXCEEDED` when the next charge would exceed its ceiling and the configured option limits still refuse
available; run the statement in Databricks directly in the meantime.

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
asks fresh on stock OpenCode and bills until it auto-stops; a free control-plane warehouse edit still commits. A
commit over RPC needs an OpenCode ask or a host-signed action grant. An allow rule alone is not a confirmation.

## 7. Add a second workspace

Add an alias, then sign in to its own integration:

```json
{
  "plugins": [
    {
      "package": "github:we-the-rebel-alliance/databricks-plugin#v0.0.0-beta.8",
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
