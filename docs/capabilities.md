# Capabilities

The plugin declares three sources, ten actions, and one bus event.

## Sources

- `databricks.queries` reads your own finished SQL statements from Query History, oldest first, with a cursor bound to
  the account and scope.
- `databricks.runs` reads finished job runs.
- `databricks.saved` is a snapshot of one saved SQL query, read only on a warehouse that is already running.
  `saved_list` offers each query as `id#sha256`; pass that id in the source scope (`scope.queries`), or pass `query`
  and `sha` directly. The sha binds the exact SQL the person saw, and a changed query is refused.

Every source is private: its owner is your Databricks identity. A read never starts a warehouse.

## Methods

- Reads: `status`, `accounts_list`, `catalog`, `table`, `warehouses`, `explain`, `query`, `statement`, `history`, `profile`, `jobs`,
  `workspace`, `events_list`, `saved_read`, `probe`, `saved_list`, and the ten plan methods.
- Writes: `write`, `cancel`, `stop`, `start`.
- Deletes: `delete`, `run`.
- Shares: `share`.
- Exports: `save`, `export`.
- Admin: `admin`.

Every non-read method has its own plan method: the six change classes have `plan_write`, `plan_delete`, `plan_share`,
`plan_export`, `plan_run` and `plan_admin`, and the four control writes have `plan_save`, `plan_cancel`, `plan_stop` and
`plan_start`. A plan answers a preview and the commit method; committing takes only `{ planId }`.

`run` is class `delete`: a SQL script, a job run or a notebook run can change or drop anything its identity can reach,
and its effects are not known before it runs. The stricter class is the safe one.

`start` is class `write` with effect `ask`: it is the only method that starts a warehouse, and it asks at every level
where it may run (it is off at `read-only`). A read or a plan never starts one: a stopped warehouse refuses with the
start method as its next step, so the start's ask and its bill are never hidden inside a change the person approved for
another reason.

## Actions

- `databricks.write`, `databricks.delete`, `databricks.share`, `databricks.export`, `databricks.run`, `databricks.admin`,
  `databricks.save`, `databricks.cancel`, `databricks.stop` and `databricks.start` are the ten writes an app can offer a
  person. Each one previews with its `plan_*` method and commits with the matching commit method, which takes exactly
  `{ planId }`.
- Each action's input is the preview method's input without the account selector, and every property carries a title,
  so a host can render the fields before the person commits.
- A commit over RPC may carry a host-signed action grant. The plugin reads the host's published Ed25519 public key and
  records each grant's `jti` once in OpenCode storage; without a published key, the permission ask is the only
  confirmation.

The four control plans preview one action on an object this account already owns, so a preview never shows a refusal the
commit would then make:

- `databricks.save` previews `plan_save`: it runs the read path, checks the explicit path and answers the format, path,
  warehouse and limits. The commit writes the file; a file already at the path refuses the plan unless `overwrite` is
  true.
- `databricks.cancel` previews `plan_cancel`: it reads whose statement or run it is and whether it is still running. Only
  work this identity started can be cancelled, and a finished object refuses the plan.
- `databricks.stop` previews `plan_stop`: it reads the warehouse and the statements on it, and refuses when another
  identity's statement is running. The commit stops the warehouse, which ends its idle billing.
- `databricks.start` previews `plan_start`: it checks the start policy and answers the least a start costs. The commit
  charges the spend ledger before Databricks is asked, so a `refuse` budget stops it there.

<!-- generated:capabilities -->
### Methods

| Method | Class | Accounts | Operations |
|---|---|---|---|
| `status` | read | none | `scim.me.get`, `sql.warehouses.list`, `sql.warehouses.get`, `sql.history.queries.list` |
| `accounts_list` | read | none | none |
| `catalog` | read | optional | `unity-catalog.catalogs.list`, `unity-catalog.schemas.list`, `unity-catalog.tables.list`, `unity-catalog.functions.list`, `unity-catalog.volumes.list` |
| `table` | read | optional | `unity-catalog.tables.get`, `unity-catalog.functions.get`, `sql.warehouses.get`, `sql.statements.query` |
| `warehouses` | read | optional | `sql.warehouses.list` |
| `explain` | read | optional | `unity-catalog.tables.get`, `unity-catalog.functions.get`, `sql.warehouses.get`, `sql.statements.query` |
| `query` | read | optional | `unity-catalog.tables.get`, `unity-catalog.functions.get`, `sql.warehouses.get`, `sql.statements.query` |
| `statement` | read | optional | `sql.statements.get`, `sql.statements.cancel` |
| `history` | read | optional | `scim.me.get`, `sql.history.queries.list` |
| `profile` | read | optional | `unity-catalog.tables.get`, `unity-catalog.functions.get`, `sql.warehouses.get`, `sql.statements.query` |
| `jobs` | read | optional | `jobs.jobs.list`, `jobs.runs.list`, `jobs.runs.get`, `jobs.runs.output.get` |
| `workspace` | read | optional | `workspace.objects.list`, `workspace.objects.get`, `files.directories.list` |
| `plan_write` | read | optional | `unity-catalog.tables.get`, `unity-catalog.schemas.list`, `unity-catalog.tables.list`, `unity-catalog.functions.list`, `unity-catalog.volumes.list`, `unity-catalog.registered-models.list`, `sql.warehouses.get`, `jobs.jobs.get`, `workspace.objects.list` |
| `plan_delete` | read | optional | `unity-catalog.tables.get`, `unity-catalog.schemas.list`, `unity-catalog.tables.list`, `unity-catalog.functions.list`, `unity-catalog.volumes.list`, `unity-catalog.registered-models.list`, `sql.warehouses.get`, `jobs.jobs.get`, `workspace.objects.list` |
| `plan_share` | read | optional | `unity-catalog.tables.get`, `unity-catalog.schemas.list`, `unity-catalog.tables.list`, `unity-catalog.functions.list`, `unity-catalog.volumes.list`, `unity-catalog.registered-models.list`, `sql.warehouses.get`, `jobs.jobs.get`, `workspace.objects.list` |
| `plan_export` | read | optional | `unity-catalog.tables.get`, `unity-catalog.schemas.list`, `unity-catalog.tables.list`, `unity-catalog.functions.list`, `unity-catalog.volumes.list`, `unity-catalog.registered-models.list`, `sql.warehouses.get`, `jobs.jobs.get`, `workspace.objects.list` |
| `plan_run` | read | optional | `unity-catalog.tables.get`, `unity-catalog.schemas.list`, `unity-catalog.tables.list`, `unity-catalog.functions.list`, `unity-catalog.volumes.list`, `unity-catalog.registered-models.list`, `sql.warehouses.get`, `jobs.jobs.get`, `workspace.objects.list` |
| `plan_admin` | read | optional | `unity-catalog.tables.get`, `unity-catalog.schemas.list`, `unity-catalog.tables.list`, `unity-catalog.functions.list`, `unity-catalog.volumes.list`, `unity-catalog.registered-models.list`, `sql.warehouses.get`, `jobs.jobs.get`, `workspace.objects.list` |
| `events_list` | read | optional | `sql.history.queries.list`, `scim.me.get`, `jobs.runs.list`, `jobs.runs.get` |
| `saved_read` | read | optional | `sql.queries.get`, `sql.warehouses.get`, `sql.statements.query`, `sql.statements.get`, `scim.me.get` |
| `plan_save` | read | optional | `unity-catalog.tables.get`, `unity-catalog.schemas.list`, `unity-catalog.tables.list`, `unity-catalog.functions.list`, `unity-catalog.volumes.list`, `unity-catalog.registered-models.list`, `sql.warehouses.get`, `jobs.jobs.get`, `workspace.objects.list`, `sql.statements.query`, `sql.statements.get` |
| `save` | export | optional | `unity-catalog.tables.get`, `unity-catalog.functions.get`, `sql.warehouses.get`, `sql.statements.query`, `sql.statements.get` |
| `write` | write | optional | `unity-catalog.tables.get`, `unity-catalog.tables.list`, `unity-catalog.schemas.list`, `unity-catalog.functions.list`, `unity-catalog.functions.get`, `unity-catalog.volumes.list`, `unity-catalog.registered-models.list`, `sql.warehouses.get`, `sql.history.queries.list`, `sql.statements.change` |
| `delete` | delete | optional | `unity-catalog.tables.get`, `unity-catalog.tables.list`, `unity-catalog.schemas.list`, `unity-catalog.functions.list`, `unity-catalog.functions.get`, `unity-catalog.volumes.list`, `unity-catalog.registered-models.list`, `sql.warehouses.get`, `sql.history.queries.list`, `sql.statements.change` |
| `share` | share | optional | `unity-catalog.tables.get`, `unity-catalog.tables.list`, `unity-catalog.schemas.list`, `unity-catalog.functions.list`, `unity-catalog.functions.get`, `unity-catalog.volumes.list`, `unity-catalog.registered-models.list`, `sql.warehouses.get`, `sql.history.queries.list`, `sql.statements.change` |
| `export` | export | optional | `unity-catalog.tables.get`, `unity-catalog.tables.list`, `unity-catalog.schemas.list`, `unity-catalog.functions.list`, `unity-catalog.functions.get`, `unity-catalog.volumes.list`, `unity-catalog.registered-models.list`, `sql.warehouses.get`, `sql.history.queries.list`, `sql.statements.change` |
| `run` | delete | optional | `unity-catalog.tables.get`, `unity-catalog.tables.list`, `unity-catalog.schemas.list`, `unity-catalog.functions.list`, `unity-catalog.functions.get`, `unity-catalog.volumes.list`, `unity-catalog.registered-models.list`, `sql.warehouses.get`, `sql.history.queries.list`, `sql.statements.change`, `jobs.jobs.get`, `jobs.jobs.runNow`, `jobs.runs.submit` |
| `admin` | admin | optional | `unity-catalog.tables.get`, `unity-catalog.tables.list`, `unity-catalog.schemas.list`, `unity-catalog.functions.list`, `unity-catalog.functions.get`, `unity-catalog.volumes.list`, `unity-catalog.registered-models.list`, `sql.warehouses.get`, `sql.history.queries.list`, `sql.statements.change`, `sql.warehouses.edit` |
| `plan_cancel` | read | optional | `sql.statements.get`, `sql.statements.cancel`, `scim.me.get`, `sql.history.queries.list`, `jobs.runs.get` |
| `plan_stop` | read | optional | `sql.warehouses.get`, `scim.me.get`, `sql.history.queries.list`, `sql.warehouses.stop` |
| `plan_start` | read | optional | `sql.warehouses.get`, `sql.warehouses.start` |
| `cancel` | write | optional | `sql.statements.get`, `sql.statements.cancel`, `jobs.runs.cancel`, `scim.me.get`, `sql.history.queries.list`, `jobs.runs.get` |
| `stop` | write | optional | `sql.warehouses.get`, `scim.me.get`, `sql.history.queries.list`, `sql.warehouses.stop` |
| `start` | write | optional | `sql.warehouses.get`, `sql.warehouses.start` |
| `probe` | read | optional | `scim.me.get` |
| `saved_list` | read | optional | `sql.queries.list` |

### Sources

| Source | Kind | Reads or output | Method | Cost |
|---|---|---|---|---|
| `databricks.queries` | events | `x-databricks/query` | `events_list` | free |
| `databricks.runs` | events | `x-databricks/run` | `events_list` | free |
| `databricks.saved` | snapshot | `table` | `saved_read` | billed |

### Actions

| Action | Effect | Preview | Commit |
|---|---|---|---|
| `databricks.write` | irreversible | `plan_write` | `write` |
| `databricks.delete` | irreversible | `plan_delete` | `delete` |
| `databricks.share` | notify | `plan_share` | `share` |
| `databricks.export` | irreversible | `plan_export` | `export` |
| `databricks.run` | irreversible | `plan_run` | `run` |
| `databricks.admin` | irreversible | `plan_admin` | `admin` |
| `databricks.save` | irreversible | `plan_save` | `save` |
| `databricks.cancel` | irreversible | `plan_cancel` | `cancel` |
| `databricks.stop` | irreversible | `plan_stop` | `stop` |
| `databricks.start` | spend | `plan_start` | `start` |

### Bus events

`rpc.databricks.changed`
<!-- /generated:capabilities -->
