# Quick start

This path starts from nothing and ends with the agent reading a table and planning one change. It assumes
[Installation](installation.md) is done.

## 1. Install and sign in

```sh
opencode plugin add github:we-the-rebel-alliance/databricks-plugin#v0.0.3
opencode auth login databricks
```

## 2. See who is signed in

Ask the agent:

```text
Which Databricks accounts are signed in?
```

`status` answers with every alias and its state, and `probe` names the credential behind the alias. Neither call reads a
table.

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

`catalog` reads the Databricks catalogue with free control-plane calls. `table` then reads one table's columns, comment, owner and
optional lineage:

```json
{ "name": "main.default.my_table", "sample": 5 }
```

## 5. Run one read

Ask:

```text
Show me the ten newest rows in main.default.my_table.
```

The agent calls `query` with one statement:

```json
{
  "sql": "SELECT * FROM main.default.my_table ORDER BY created_at DESC LIMIT 10",
  "warehouse": "wh-small"
}
```

The read path resolves `main.default.my_table` before it runs, refuses a second statement after a semicolon, and
returns at most 50 rows and 32 KiB inline by default. Ask it to explain the statement first with `explain`; that
validates the same read without running it.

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

The agent calls `plan_write` with the statement. The plan writes nothing: it shows the targets, the warehouse and the
estimated cost, and answers a `planId`. The commit then takes only that id:

```json
{ "planId": "<the plan id>" }
```

A commit over RPC needs an OpenCode ask or a host-signed action grant. An allow rule alone is not a confirmation.

## 7. Add a second workspace

Add an alias, then sign in to its own integration:

```json
{
  "plugins": [
    {
      "package": "github:we-the-rebel-alliance/databricks-plugin#v0.0.3",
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
