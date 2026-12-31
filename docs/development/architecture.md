# Architecture

The plugin has three layers:

1. `src/index.ts` builds the ports and the handler table, then calls the contract's `register` once. `register` owns the
   agent tool, Code Mode, RPC, the account selector, the permission gate, the plan ids, the answer checks and the bus.
2. `src/handlers/` is one handler per method. A handler parses nothing itself: the register has checked its input and
   resolved its account. It calls the provider and maps the plugin's failure to a contract refusal.
3. `src/provider/` is the Databricks client and the read path. The client names the endpoint once, sends every request
   with the account's token, retries the documented failures, and never prints a token. The read path analyses the SQL,
   resolves its tables and functions with free catalogue reads, applies the fence and inline rules, checks the
   warehouse, and only then submits.

```mermaid
flowchart TB
  A[Agent tool, Code Mode or RPC] --> B[register: account, permission, answer check]
  B --> C[handler]
  C --> D[provider client]
  D --> E[Databricks workspace]
  C --> F[read path: parse, resolve, fence, inline rules]
  F --> D
```

## What the read path guarantees

- exactly one statement, with every allowlisted built-in call qualified;
- no session statement, no second statement after a semicolon, no `IDENTIFIER(...)`;
- a table or function the path cannot resolve is refused, never guessed;
- a warehouse that is stopped is refused; a start is a separate method;
- rows are inline only under the account's inline rules; otherwise `save` writes them to a file;
- a free preview sends no statement and defers a path-sensitive `current_path()` check to paid execution;
- on stock OpenCode paid dispatch uses an unknown-price cost shape in vendor units, never zero USD, while at
  `ask-changes` every mutating method prompts fresh with required metadata, at `read-only` it is denied, and explicit
  user OpenCode rules and configured option and cost limits always apply before dispatch.

## Caches and state

The dependency cache is in memory, with a short TTL; it holds catalogue metadata, never rows. The identity record a
`probe` writes is a user id and host in the state directory, mode 0600, with no token. `register` stores plans and their
results in `opencode/plugin-data/databricks/execution.sqlite` under `$XDG_DATA_HOME` (or `~/.local/share`), readable
only by your account: a plan can be committed for 15 minutes (also after a restart, except one with a redacted value),
its content is deleted when its commit ends, or at the next preview or start after that if nobody commits it, the answer
of a successful commit stays for at least seven days, and a commit with an unknown outcome stays on record without the
content so nothing is sent twice. The local spend ledger keeps estimate reservations in DBU-hours; a finished statement
settles from measured usage or its elapsed execution time, and without either the reservation stays with a zero-quantity
uncertainty marker. The action-grant store keeps one durable record per consumed `jti` in host storage and shares its
in-flight lock across store instances.

## Databricks' MCP servers

Databricks provides managed MCP servers for [SQL](https://docs.databricks.com/aws/en/agents/mcp-tools/databricks-sql),
[Genie One](https://docs.databricks.com/aws/en/agents/mcp-tools/genie-mcp),
[Unity Catalog functions](https://docs.databricks.com/aws/en/agents/mcp-tools/uc-functions), and its other
[built-in services](https://docs.databricks.com/aws/en/agents/mcp-tools/built-in-mcp-services); checked on 28 November
2026. None covers this plugin's job: the SQL server runs a raw statement, Genie answers a natural-language question, and
the functions server calls one catalogue function, while this plugin browses the catalogue, reads warehouse state,
jobs, saved queries and Query History, and plans every change before it commits it. The SQL server's `execute_sql` is
not a copy of the plugin's `query`: `query` goes through the read path, which resolves and fences tables, applies the
inline rules and caps, and refuses a stopped warehouse. Passing the server's tools through would bypass those
guarantees and let a write skip its plan. The plugin therefore keeps its own tools and provider code: there is no
Databricks MCP server to build this plugin on, and it declares no `mcp:` rows.

## OpenCode APIs

The plugin uses only `@opencode/plugin` 2.6.7: the plugin context, `ctx.integration`, `ctx.storage`, `ctx.agent`,
`ctx.tool`, `ctx.rpc` and `ctx.permission`, through the contract's modules. It does not import a private host module.

The provider adapter is exercised only with the local fake workspace HTTP API in `test/unit/fake-databricks.ts`; no
test reaches a real workspace, credential or model. Query and job statements carry their workspace link when the host is
one of the declared Databricks hosts.
