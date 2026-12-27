# Supported sources

| Plugin | Repository | Tag | Accounts | Sources (kind: reads/output) | Write classes | Signals | Suggested cadence | Wave | Status |
|---|---|---|---|---|---|---|---|---|---|
| databricks | `databricks-plugin` | beta-v0.0.0 | integration (profile per alias) | databricks.queries (events: x-databricks/query), databricks.runs (events: x-databricks/run), databricks.saved (snapshot: table) | write, share, delete, export, admin | bus | 2 min | none | supported |
