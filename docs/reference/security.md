# Security

The plugin sends requests only to the workspace URL of the account that made the call. The URL is validated (https, a
Databricks host, or a host the person explicitly allows) and the token is minted for that host.

## What leaves the machine

- The SQL you ask it to run, the catalogue and schema names, and the job, notebook or warehouse identifiers.
- The account's OAuth token, in the `Authorization` header, to that workspace only.
- Nothing else: status reasons are redacted and cut to one line, and provider text is marked untrusted.

## Scopes

An interactive sign-in requests the fine-grained scopes for the features the account enables (`sql`,
`unity-catalog`, `query-history`, `jobs`, `workspace`, `files`), or `all-apis` when the app connection is made
that way. Databricks decides which scopes it grants; the plugin checks the granted scopes stored from the token answer
and reports them from `probe`, never treating the requested scopes as granted. A token answer that omits the scope list
stores an empty granted list, so nothing is assumed. A missing granted scope is `SCOPE_MISSING` before any request.
Databricks scopes are per API family, never per read and write, so a scope never makes a token read-only. The access
level and the permission rules do that.

## Source reads

The six sources are explicitly classified: `databricks.queries` (events, `code`), `databricks.runs` (events, `work`),
`databricks.saved` (snapshot, `work`), and the free table snapshots `databricks.warehouses`, `databricks.jobs` and
`databricks.catalogs` (`work`). All six stay `private: true` because query history, workspace job runs, saved query
results, job metadata and catalogue metadata can contain personal or mixed data. The source reads (`events_list`,
`saved_read`, `warehouses_read`, `jobs_read`, `catalogs_read`, `probe` and `saved_list`) assert only their declared
operations and scope keys, including the read path's table and function dependency reads for `saved_read`. The three
free snapshots send no statement and start no warehouse. A saved read binds exactly one `id#sha256` in `scope.queries`, with no
caller query or sha override, and runs only that hashed SQL. A deny stops the call in the contract's gate, before any
provider request. A source event carries metadata only, carries a workspace link only on a declared Databricks host,
and is screened for secrets. Owner identifiers use truthful address or provider subjects without a synthetic host,
role or issuer segment.

`databricks.saved` declares `cost: { class: "metered" }` with no price unit because its rate depends on the warehouse
kind and no verified source or date is recorded. It declares `dailyLimit: { required: true, unit: "read", fields: ["maxSavedReadsPerDay", "maxRunSize"] }`
with no default: both `maxSavedReadsPerDay` and `maxRunSize` must be set under `options.accounts.<alias>` or top-level
`options` before a saved read runs. An own property on `options.accounts.<alias>` disables fallback to the top-level
setting. The plugin persists each `saved-read` entry per account, workspace host and UTC day in
`$XDG_STATE_HOME/databricks/spend.jsonl` (mode `0700`/`0600`, opened with `O_NOFOLLOW`) before submitting the query, and
refuses when `maxRunSize` is set and the warehouse size is unknown. A completed page carries only independently verified
measured usage: whole DBU counts when available and billed USD microdollars. No unpriced call or database unit is
converted to dollars and no zero placeholder is reported.

Every read that can submit a billed statement and every commit that can spend (`save`, `write`, `delete`, `share`,
`export`, `run`, `admin`, `start`) runs on metered warehouse or compute capacity under the same access rules. Under
`options.access`, `all` allows methods by default, `ask-changes` prompts mutating calls and `read-only` denies them;
explicit user OpenCode rules, `effect: "deny"` and configured option and cost limits always apply. Previews resolve
their targets and report units, a finite conditional upper bound in whole USD microdollars, unverified price provenance
and what remains unknown. A free preview
sends no statement: `plan_save` defers a path-sensitive read's `current_path()` check to paid execution, and runs it
when confirmed. Auto-stop 0 or another unknown bound yields null bounds and an explicit gap, never a zero-dollar price.
On stock OpenCode paid operations carry an unknown-price cost shape in vendor units; a configured rate, plugin budget
option or manifest label is never treated as a host ceiling. The local ledger records estimated reservations and settles
elapsed execution time when a statement finishes; billed usage is reconciled in `system.billing.usage`. Job and
notebook submits are never replayed automatically after an ambiguous answer.

## Plan and commit

A write is planned first. The plan writes nothing; it previews the resolved targets, warehouse, units, finite
conditional USD bound and unknown gaps. The commit takes the plan id only, re-checks what the preview showed, and runs
once. Every action carries explicit `effects`: `write`, `delete`, `share`, `export`, `run`, `admin`, `save` and `start`
declare `spend`; `write`, `delete`, `share`, `export`, `admin`, `save`, `cancel` and `stop` are irreversible; `share`
also declares `notify`; `run` can spend at job compute rates; `start` spends at warehouse rates. A host-signed action
grant is available over RPC for an action commit; at `ask-changes` every mutating method asks fresh, at `read-only` it
is denied, and at `all` an allow rule applies unless a user OpenCode rule says otherwise. A declined export never
dispatches. On stock OpenCode a paid commit carries an unknown-price cost shape in vendor units, never zero USD; free
control-plane commits and a no-op start on a running warehouse remain available.

`register` stores each preview and its result in `opencode/plugin-data/databricks/execution.sqlite` inside your data
folder (`$XDG_DATA_HOME`, otherwise `~/.local/share`), readable only by your account; it holds the whole preview, with
SQL text and names and whatever the question shortens, and no sign-in token or key. For `CREATE`/`ALTER CONNECTION` and
`CREATE`/`ALTER ... CREDENTIAL` statements, option values are replaced by `'[redacted]'` in the preview and stored plan,
except well-known harmless ones such as the host, and handed to the commit only in memory through the kit's `secret`
field (so such a plan must be committed in the same OpenCode window). This is a help and no guarantee: a secret anywhere
else is stored as written, such as in `EXECUTE IMMEDIATE`, in the credentials of `COPY INTO`, in a table's `OPTIONS`, in a
comment or in a parameter's value. Run a statement with such a secret in Databricks itself. All other statements are
stored in full and can be committed for 15 minutes, also after a
restart, and the commit asks as always. A preview's content is deleted when its commit ends, or at the next preview,
start or late commit after its 15 minutes if nobody commits it; its ids and times and the answer of a successful commit
stay for at least seven days, and a commit with an unknown outcome stays on record without the content, so nothing is
sent twice.

Each class has its own plan method (`databricks.plan_write`, `databricks.plan_delete`, `databricks.plan_share`,
`databricks.plan_export`, `databricks.plan_run`, `databricks.plan_admin`), and each control action has one too
(`databricks.plan_save`, `databricks.plan_cancel`, `databricks.plan_stop`, `databricks.plan_start`). A rule on one
planner reaches only its class.

## Redaction

The plugin never puts a token, a URL query string or provider error text in status. Event text is screened for secrets
and refused events carry no content.
