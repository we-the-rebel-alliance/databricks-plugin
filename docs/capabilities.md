# Capabilities

The plugin declares six sources, ten actions, and one bus event.

## Sources

- `databricks.queries` reads your own finished SQL statements from Query History, oldest first, with a cursor bound to
  the account and scope.
- `databricks.runs` reads finished job runs.
- `databricks.saved` is a snapshot of one saved SQL query, read only on a warehouse that is already running.
  `saved_list` offers each query as `id#sha256`; the confirmed scope must hold exactly that one selection in
  `scope.queries`. There is no caller query or sha override. The sha binds the exact SQL the person saw, and a changed
  query is refused. The read path's table and function dependency reads are declared on the method and source.
- `databricks.warehouses` is a free table snapshot of the SQL warehouses this identity can see: id, name, state, size,
  type, auto-stop, estimated hourly rate and whether the start policy allows a start.
- `databricks.jobs` is a free table snapshot of visible jobs: id, name, creator and the state of the latest visible run.
  It needs the `jobs` feature in the account profile.
- `databricks.catalogs` is a free table snapshot of Unity catalogues: name, comment and owner.

Every source is explicitly classified and private: `databricks.queries` is `code` (personal SQL history), and the
other five are `work`. A read never starts a warehouse, and the three free snapshots send no statement. `databricks.queries`
and `databricks.runs` give one `changed` bus nudge after a successful provider write, scoped to the capability and
account; `databricks.saved`, `databricks.warehouses`, `databricks.jobs` and `databricks.catalogs` are pull only because
no plugin write changes them. Query and run events include their workspace link only on a declared Databricks host. No
source declares an identity service, because the plugin has no verified issuer mapping to claim.

`databricks.saved` is `metered` with no declared unit price, because the rate depends on the warehouse kind and has no
verified source or date. It declares a required user-configured daily limit (`maxSavedReadsPerDay` and `maxRunSize`,
with no default), persisted per account, workspace host and UTC day in `$XDG_STATE_HOME/databricks/spend.jsonl` before
query submission. A warehouse with an unknown size is refused when `maxRunSize` is set. A page reports only
independently verified measured usage: DBU counts when whole and billed USD microdollars, never a fabricated zero or an
unverified configured-rate estimate. Reads that can submit a billed statement (`query`,
`explain`, `profile`, `table` with sample or lineage, `saved_read`) run on a metered warehouse. Permissions are
allow-by-default under `options.access: "all"`; `ask-changes` prompts mutating calls and `read-only` denies them, while
explicit user OpenCode rules and configured option and cost limits always apply. Paid operations use an unknown-price
cost in vendor units; metadata-only `table` reads stay free.

## Methods

- Reads: `status`, `accounts_list`, `catalog`, `table`, `warehouses`, `explain`, `query`, `statement`, `history`, `profile`, `jobs`,
  `workspace`, `events_list`, `saved_read`, `probe`, `saved_list`, `warehouses_read`, `jobs_read`, `catalogs_read`, and the ten
  plan methods.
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

`start` is class `write`: it is the only method that starts a warehouse, it is asked at `ask-changes`, denied at
`read-only`, and allowed by default at `all` unless explicit user OpenCode rules ask or deny. Every commit that can
spend (`save`, `write`, `delete`, `share`, `export`, `run`, `admin`, `start`) bills at the warehouse or compute rate,
and configured option and cost limits always apply and refuse when exceeded. A read or a plan never starts one: a
stopped warehouse refuses with the start method as its next step, so the start's bill is never hidden inside a change
the person approved for another reason.

Every preview resolves its targets and answers a `cost` object with the units, a conditional upper bound in whole USD
microdollars (`boundUsdMicros`), an estimate field clearly separated from a guaranteed upper bound (which stays null),
the pricing gap (no verified source or date), and the missing host ceiling requirement. A plan starts or sends nothing;
a path-sensitive save preview defers its `current_path()` check to paid execution. An unknown size, cluster bound,
duration, price or auto-stop (including auto-stop 0) yields null bounds and an explicit gap, never a zero-dollar bound.
On stock OpenCode a paid operation uses an unknown-price cost shape in vendor units, never zero USD; a hosted or
signed-grant authority receives the exact conditional USD bound. The free control-plane paths (`cancel`,
`stop`, a warehouse-edit `admin` commit, and `start` on an already running or starting warehouse that sends no start)
remain available. Configured option limits such as `budget`, `maxRows`, `maxStartSize`, `maxRunSize`, `maxRunSeconds`,
`maxSaveRows` and `maxSaveBytes` still refuse when exceeded. The local ledger records estimated reservations and settles
elapsed execution time when a statement finishes; billed usage is reconciled separately in `system.billing.usage`.

## Actions

- `databricks.write`, `databricks.delete`, `databricks.share`, `databricks.export`, `databricks.run`, `databricks.admin`,
  `databricks.save`, `databricks.cancel`, `databricks.stop` and `databricks.start` are the ten writes an app can offer a
  person. Each one previews with its `plan_*` method and commits with the matching commit method, which takes exactly
  `{ planId }`, and each has a title, description, `reversible: false` and explicit `effects`. `write`, `delete`,
  `share`, `export`, `run`, `admin`, `save` and `start` declare `spend`; `write`, `delete`, `share`, `export`, `admin`,
  `save`, `cancel` and `stop` are irreversible; `share` also declares `notify`; `run` can spend at job compute rates and
  is irreversible.
- Each action's input is the preview method's input without the account selector, and every rendered property carries a
  title, so a host can render the fields before the person commits. A declined export is never run.
- A commit over RPC may carry a host-signed action grant. The plugin reads the host's published Ed25519 public key and
  records each grant's `jti` once in OpenCode storage. At `ask-changes` every mutating method prompts fresh, at
  `read-only` every mutating method is denied, and at `all` an allow rule applies unless explicit user OpenCode rules
  say otherwise; configured option and cost limits always apply.
  Replaying a completed plan returns its first result without dispatching again; an uncertain submit stays used and is
  never retried automatically.

The four control plans preview one action on an object this account already owns, so a preview never shows a refusal the
commit would then make:

- `databricks.save` previews `plan_save`: it runs the read path without sending any statement, checks the explicit path
  and answers the format, path, warehouse, limits and bounded statement cost. A path-sensitive read defers its
  `current_path()` check to paid execution. On stock OpenCode the commit carries an unknown-price cost in vendor units
  and writes the file; at `ask-changes` it asks fresh, and a file already at the path refuses the plan unless
  `overwrite` is true.
- `databricks.cancel` previews `plan_cancel`: it reads whose statement or run it is and whether it is still running. Only
  work this identity started can be cancelled, and a finished object refuses the plan. Its commit is a free
  control-plane call and remains available.
- `databricks.stop` previews `plan_stop`: it reads the warehouse and the statements on it, and refuses when another
  identity's statement is running. The commit stops the warehouse, which ends its idle billing; it is free and remains
  available.
- `databricks.start` previews `plan_start`: it checks the start policy and answers the least estimate and conditional
  upper bound in whole USD microdollars, with the auto-stop, rate provenance and host-ceiling gaps. A commit for a
  stopped warehouse bills until it auto-stops; at `ask-changes` it asks fresh, at `read-only` it is denied, and a
  running or starting warehouse sends no start and remains a free no-op or wait. The local ledger keeps estimated DBU-hours only, never a bill; billed
  usage is in `system.billing.usage`.

### Action placement

The table below lists every declared action, the event sources and event kinds it binds to (`appliesTo`), and whether it
declares a `promptField`.

| Action | `appliesTo.sources` | `appliesTo.events` | `promptField` | Placement |
|---|---|---|---|---|
| `databricks.write` | none | none | omitted | Authoring action: writes arbitrary DDL or DML against tables or schemas that no single query or run event represents. |
| `databricks.delete` | none | none | omitted | Authoring action: drops tables, schemas or objects from caller-supplied SQL rather than acting on a single emitted event. |
| `databricks.share` | none | none | omitted | Authoring action: changes grants and governance rules across catalogue objects rather than one query or run event. |
| `databricks.export` | none | none | omitted | Authoring action: runs an export statement chosen by the caller and is not tied to a single past event. |
| `databricks.run` | none | none | omitted | Authoring action: launches SQL, a job or a notebook from structured input rather than acting on one emitted event. |
| `databricks.admin` | none | none | omitted | Authoring action: edits workspace or warehouse settings with a required reason and is not bound to a single event. |
| `databricks.save` | none | none | omitted | Authoring action: runs caller-supplied SQL and writes the result to a local file path rather than targeting one event. |
| `databricks.cancel` | `databricks.queries`, `databricks.runs` | `x-databricks/query` (`statementId: ids.statementId`), `x-databricks/run` (`runId: ids.runId`) | omitted | Targets an emitted query statement or job run by its structured identifier. |
| `databricks.stop` | `databricks.queries` | `x-databricks/query` (`warehouse: ids.warehouseId`) | omitted | Stops the SQL warehouse named by an emitted query event. |
| `databricks.start` | `databricks.queries` | `x-databricks/query` (`warehouse: ids.warehouseId`) | omitted | Starts the SQL warehouse named by an emitted query event. |

Notes on event bindings and `promptField`:

- `databricks.cancel` is bound to `x-databricks/query` and `x-databricks/run`, but both event sources emit only final
  (terminated) statements and runs. Previewing cancel on a terminated event card with `plan_cancel` refuses with
  `INPUT_INVALID` because there is nothing left to cancel; `PLAN_CHANGED` (contract code `PLAN_INVALID`) is returned at
  commit only if the target finishes between preview and commit. Cancel is useful for an active statement or run
  obtained from the `statement` or `jobs` methods (`databricks_statement` or `databricks_jobs`). Cancelling a job run
  also requires `features: ["jobs"]` so the token carries the `jobs` OAuth scope, which is not requested by default.
- `promptField` is omitted on `databricks.cancel`, `databricks.stop` and `databricks.start` because they take structured
  identifiers (`statementId`, `runId` and `warehouse`), not free text. It is likewise omitted on the other seven actions
  because they take structured SQL, job or notebook targets, parameters, warehouse edits or file paths rather than a
  free-text prompt.

<!-- generated:capabilities -->
### Methods

| Method | Class | Accounts | Operations |
|---|---|---|---|
| `status` | read | none | `scim.me.get`, `sql.warehouses.list`, `sql.warehouses.get`, `sql.history.queries.list` |
| `accounts_list` | read | none | none |
| `accounts_add` | admin | none | none |
| `accounts_remove` | admin | none | none |
| `catalog` | read | optional | `unity-catalog.catalogs.list`, `unity-catalog.schemas.list`, `unity-catalog.tables.list`, `unity-catalog.functions.list`, `unity-catalog.volumes.list` |
| `table` | read | optional | `unity-catalog.tables.get`, `unity-catalog.functions.get`, `sql.warehouses.get`, `sql.statements.query` |
| `warehouses` | read | optional | `sql.warehouses.list` |
| `explain` | read | optional | `unity-catalog.tables.get`, `unity-catalog.functions.get`, `sql.warehouses.get`, `sql.statements.query` |
| `query` | read | optional | `unity-catalog.tables.get`, `unity-catalog.functions.get`, `sql.warehouses.get`, `sql.statements.query` |
| `statement` | read | optional | `sql.statements.get` |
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
| `saved_read` | read | optional | `sql.queries.get`, `sql.warehouses.get`, `sql.statements.query`, `sql.statements.get`, `unity-catalog.tables.get`, `unity-catalog.functions.get`, `scim.me.get` |
| `plan_save` | read | optional | `unity-catalog.tables.get`, `unity-catalog.schemas.list`, `unity-catalog.tables.list`, `unity-catalog.functions.list`, `unity-catalog.volumes.list`, `unity-catalog.registered-models.list`, `sql.warehouses.get`, `jobs.jobs.get`, `workspace.objects.list`, `sql.statements.query`, `sql.statements.get` |
| `save` | export | optional | `unity-catalog.tables.get`, `unity-catalog.functions.get`, `sql.warehouses.get`, `sql.statements.query`, `sql.statements.get` |
| `write` | write | optional | `unity-catalog.tables.get`, `unity-catalog.tables.list`, `unity-catalog.schemas.list`, `unity-catalog.functions.list`, `unity-catalog.functions.get`, `unity-catalog.volumes.list`, `unity-catalog.registered-models.list`, `sql.warehouses.get`, `sql.history.queries.list`, `sql.statements.change` |
| `delete` | delete | optional | `unity-catalog.tables.get`, `unity-catalog.tables.list`, `unity-catalog.schemas.list`, `unity-catalog.functions.list`, `unity-catalog.functions.get`, `unity-catalog.volumes.list`, `unity-catalog.registered-models.list`, `sql.warehouses.get`, `sql.history.queries.list`, `sql.statements.change` |
| `share` | share | optional | `unity-catalog.tables.get`, `unity-catalog.tables.list`, `unity-catalog.schemas.list`, `unity-catalog.functions.list`, `unity-catalog.functions.get`, `unity-catalog.volumes.list`, `unity-catalog.registered-models.list`, `sql.warehouses.get`, `sql.history.queries.list`, `sql.statements.change` |
| `export` | export | optional | `unity-catalog.tables.get`, `unity-catalog.tables.list`, `unity-catalog.schemas.list`, `unity-catalog.functions.list`, `unity-catalog.functions.get`, `unity-catalog.volumes.list`, `unity-catalog.registered-models.list`, `sql.warehouses.get`, `sql.history.queries.list`, `sql.statements.change` |
| `run` | delete | optional | `unity-catalog.tables.get`, `unity-catalog.tables.list`, `unity-catalog.schemas.list`, `unity-catalog.functions.list`, `unity-catalog.functions.get`, `unity-catalog.volumes.list`, `unity-catalog.registered-models.list`, `sql.warehouses.get`, `sql.history.queries.list`, `sql.statements.change`, `jobs.jobs.get`, `jobs.jobs.runNow`, `jobs.runs.submit` |
| `admin` | admin | optional | `unity-catalog.tables.get`, `unity-catalog.tables.list`, `unity-catalog.schemas.list`, `unity-catalog.functions.list`, `unity-catalog.functions.get`, `unity-catalog.volumes.list`, `unity-catalog.registered-models.list`, `sql.warehouses.get`, `sql.history.queries.list`, `sql.statements.change`, `sql.warehouses.edit` |
| `plan_cancel` | read | optional | `scim.me.get`, `sql.history.queries.list`, `jobs.runs.get` |
| `plan_stop` | read | optional | `sql.warehouses.get`, `scim.me.get`, `sql.history.queries.list` |
| `plan_start` | read | optional | `sql.warehouses.get` |
| `cancel` | write | optional | `sql.statements.get`, `sql.statements.cancel`, `jobs.runs.cancel`, `scim.me.get`, `sql.history.queries.list`, `jobs.runs.get` |
| `stop` | write | optional | `sql.warehouses.get`, `scim.me.get`, `sql.history.queries.list`, `sql.warehouses.stop` |
| `start` | write | optional | `sql.warehouses.get`, `sql.warehouses.start` |
| `probe` | read | optional | `scim.me.get` |
| `saved_list` | read | optional | `sql.queries.list` |
| `warehouses_read` | read | optional | `sql.warehouses.list` |
| `jobs_read` | read | optional | `jobs.jobs.list`, `jobs.runs.list` |
| `catalogs_read` | read | optional | `unity-catalog.catalogs.list` |

### Sources

| Source | Kind | Reads or output | Method | Category | Private | Operations | Cost |
|---|---|---|---|---|---|---|---|
| `databricks.queries` | events | `x-databricks/query` | `events_list` | code | true | `sql.history.queries.list`, `scim.me.get` | free |
| `databricks.runs` | events | `x-databricks/run` | `events_list` | work | true | `jobs.runs.list`, `jobs.runs.get`, `scim.me.get` | free |
| `databricks.saved` | snapshot | `table` | `saved_read` | work | true | `sql.queries.get`, `sql.warehouses.get`, `sql.statements.query`, `sql.statements.get`, `unity-catalog.tables.get`, `unity-catalog.functions.get`, `scim.me.get` | metered |
| `databricks.warehouses` | snapshot | `table` | `warehouses_read` | work | true | `sql.warehouses.list` | free |
| `databricks.jobs` | snapshot | `table` | `jobs_read` | work | true | `jobs.jobs.list`, `jobs.runs.list` | free |
| `databricks.catalogs` | snapshot | `table` | `catalogs_read` | work | true | `unity-catalog.catalogs.list` | free |

### Actions

| Action | Effects | Preview | Commit |
|---|---|---|---|
| `databricks.write` | spend, irreversible | `plan_write` | `write` |
| `databricks.delete` | spend, irreversible | `plan_delete` | `delete` |
| `databricks.share` | spend, notify, irreversible | `plan_share` | `share` |
| `databricks.export` | spend, irreversible | `plan_export` | `export` |
| `databricks.run` | spend, irreversible | `plan_run` | `run` |
| `databricks.admin` | spend, irreversible | `plan_admin` | `admin` |
| `databricks.save` | spend, irreversible | `plan_save` | `save` |
| `databricks.cancel` | irreversible | `plan_cancel` | `cancel` |
| `databricks.stop` | irreversible | `plan_stop` | `stop` |
| `databricks.start` | spend | `plan_start` | `start` |

### Bus events

`rpc.databricks.changed`
<!-- /generated:capabilities -->
