# Automations

Read a source with an OpenCode automation that keeps its cursor in the automation's state. `events_list` answers
`more`; keep the cursor it returns and pass it back on the next run.

```ts
const page = await tools.databricks.events_list({ source: "queries", account: "work", cursor: state?.cursor })
return {
  state: { cursor: page.cursor },
  ...(page.events.length > 0 ? { send: { prompt: "New Databricks statements: review them." } } : {}),
}
```

A missed bus event costs a re-read, never data. `databricks.queries` reads your own statements and is classified `code`;
`databricks.runs` reads workspace job runs and is classified `work`. Both stay personal, and a `changed` nudge follows a
successful provider write scoped to the capability and account. `databricks.saved`, `databricks.warehouses`,
`databricks.jobs` and `databricks.catalogs` are pull-only snapshots (`work`, personal) and advertise no bus signal. The
warehouses, jobs and catalogues snapshots are free tables from control-plane list reads.

<!-- generated:automations -->
| Source | Method | Provider floor | Suggested | Signals |
|---|---|---|---|---|
| `databricks.queries` | `tools.databricks.events_list` | none | 2 min | `bus` |
| `databricks.runs` | `tools.databricks.events_list` | none | 5 min | `bus` |
<!-- /generated:automations -->
