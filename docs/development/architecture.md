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
- rows are inline only under the account's inline rules; otherwise `save` writes them to a file.

## Caches and state

The dependency cache is in memory, with a short TTL; it holds catalogue metadata, never rows. The identity record a
`probe` writes is a user id and host in the state directory, mode 0600, with no token. The spend ledger is an
append-only JSONL file of estimated DBU-hours in the same state directory, and it holds no token. Plans live in the
contract's register for 15 minutes. Nothing else is stored.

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

The plugin uses only `@opencode/plugin` 2.4.5: the plugin context, `ctx.integration`, `ctx.storage`, `ctx.agent`,
`ctx.tool`, `ctx.rpc` and `ctx.permission`, through the contract's modules. It does not import a private host module.
