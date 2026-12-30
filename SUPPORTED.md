# Supported sources

| Plugin | Repository | Tag | Accounts | Sources (kind: reads/output) | Write classes | Signals | Suggested cadence | Wave | Status |
|---|---|---|---|---|---|---|---|---|---|
| databricks | `databricks-plugin` | v0.0.11 | integration (profile per alias) | databricks.queries (events: x-databricks/query), databricks.runs (events: x-databricks/run), databricks.saved (snapshot: table), databricks.warehouses (snapshot: table), databricks.jobs (snapshot: table), databricks.catalogs (snapshot: table) | write, share, delete, export, admin | bus | 2 min | none | supported |
