# Databricks

<!-- header:start -->
<!-- header:meta {"title":"Databricks","tagline_1":"Databricks in OpenCode.","tagline_2":"SQL warehouses, catalogues and jobs.","strip":"plugin-contract \u00b7 REST \u00b7 OpenMono docs","licence":"MIT","lang":"TypeScript","has_release":true} -->

<div align="center">

[![ci](https://github.com/we-the-rebel-alliance/databricks-plugin/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/we-the-rebel-alliance/databricks-plugin/actions/workflows/ci.yml)
[![docs](https://img.shields.io/badge/docs-mkdocs%20material-blue.svg)](https://we-the-rebel-alliance.github.io/databricks-plugin/)
[![release](https://img.shields.io/github/v/release/we-the-rebel-alliance/databricks-plugin?include_prereleases&label=release&logo=github)](https://github.com/we-the-rebel-alliance/databricks-plugin/releases)
[![licence](https://img.shields.io/badge/licence-MIT-yellow.svg)](LICENSE)
[![runtime](https://img.shields.io/badge/runtime-TypeScript-orange.svg)](#development)

</div>

```text
 ____        _        _          _      _
|  _ \  __ _| |_ __ _| |__  _ __(_) ___| | _____
| | | |/ _` | __/ _` | '_ \| '__| |/ __| |/ / __|
| |_| | (_| | || (_| | |_) | |  | | (__|   <\__ \
|____/ \__,_|\__\__,_|_.__/|_|  |_|\___|_|\_\___/

   Databricks in OpenCode.
   SQL warehouses, catalogues and jobs.
```

<div align="center">

**Databricks in OpenCode. SQL warehouses, catalogues and jobs.**
plugin-contract · REST · OpenMono docs

[Docs](https://we-the-rebel-alliance.github.io/databricks-plugin/) · [Quickstart](#30-second-start) · [Contract](docs/reference/contract.md) · [Development](#development) · [Security](https://github.com/we-the-rebel-alliance/databricks-plugin/security/policy)

</div>

<!-- header:end -->

Databricks for OpenCode, for data engineers, analysts and platform teams: browse the Databricks catalogue, preview one
read-only statement at a time, read SQL warehouses, Query History, jobs and saved queries, and change any of them only
through a plan and a commit. The default `access: "all"` allows the plugin's methods by default, while `ask-changes`
asks on every mutating method and `read-only` denies them; `effect: "deny"` and your own OpenCode rules always apply.
Free metadata reads and previews stay available, paid operations carry `effect: "ask"`, and a plan cost is an honest
unknown-price shape in vendor units with no zero USD placeholder. Each account alias is one workspace and one OpenCode
integration, so two workspaces never share a credential, a permission rule or a cursor.

## What it does

- Browse catalogues, schemas, tables, functions and volumes, and read one table's columns, comment, owner
  and lineage for free. A table sample or lineage query is paid and carries `effect: "ask"`.
- Preview one read-only SQL statement or EXPLAIN with resolved targets and a finite conditional USD estimate in whole
  microdollars; on stock OpenCode the plan cost is the unknown-price shape in vendor units. A hosted or signed-grant
  authority keeps an exact USD bound.
- Read SQL warehouses, statements, Query History, jobs and runs, workspace objects and saved queries, and read
  warehouses, jobs and catalogues as free pull-only table snapshots.
- Plan and commit changes: writes, deletes, shares, exports, job and notebook runs, admin changes, saved files,
  cancelled statements and runs, and warehouse stops and starts. Paid commits carry `effect: "ask"`; at `ask-changes`
  every mutating method asks, at `read-only` every mutating method is denied, and free control-plane commits remain
  available at every level. Configured option limits such as `budget`, `maxRows`, `maxStartSize`, `maxRunSize`,
  `maxRunSeconds`, `maxSaveRows` and `maxSaveBytes` still refuse when exceeded.
- Read new statements and finished job runs as events for automations, with a cursor that survives a restart, and read warehouses, jobs and catalogues as free table snapshots.
- Keep several workspaces apart as account aliases, one OpenCode integration each.

## Contract

- **For:** data engineers, analysts and platform teams who work in Databricks through OpenCode: browse the Databricks catalogue, preview one read-only statement at a time with a finite conditional cost estimate, read SQL warehouses, Query History, jobs and saved queries, and plan then commit writes, deletes, shares, exports, job and notebook runs, admin changes, saves, cancellations and warehouse stops and starts, with one integration per account alias. Access defaults to allow-by-default at `all`, while `ask-changes` asks for mutating methods and `read-only` denies them; paid methods carry `effect: "ask"` with an unknown-price cost in vendor units, free metadata reads, previews and uncharged control-plane paths stay available, and configured option limits still refuse when exceeded.
- **Not for:** hosting the agent, storing credentials, deploying the service or defining the shared contract or conformance kit. OpenCode holds the host and its credential store, `deploy` runs our managed service, `plugin-contract` holds the shared contract and conformance kit, and another vendor's plugin holds its data. It is not for provisioning Databricks workspaces or account administration; the Databricks account console holds those.
- **Publishes:** each GitHub Release `v0.0.N` for package version `0.0.N`, currently `v0.0.10` for `0.0.10`: the npm tarball `we-the-rebel-alliance-databricks-plugin-0.0.10.tgz` with the committed `dist/index.js` bundle (plugin-contract v2, manifest version 2, OpenCode plugin API 2.6.7), `conformance.json` from `plugin-kit check --json`, and `SHA256SUMS` over both. There is no npm publish; the docs site is published from `master`.
- **Consumes:** `@we-the-rebel-alliance/plugin-contract` v0.8.3, at commit `cccf84a31421717b335bde9f7d06bf86e5a863ec`; `@opencode/plugin` 2.6.7, pinned in `package.json` and `package-lock.json`, targeting OpenCode `2.6.7` with `tested` empty and other releases starting with untested status; the Databricks REST API 2.0, 2.1 and 2.2 at each account's workspace, the vendor's versioned API, with no Databricks MCP server; and the Apache Spark v4.3.0 grammar, pinned in `grammar/spark/PIN.json` to commit `98bc0212c94705434471627068f41e374ccab143` and two file SHA-256 digests.
- **Run by:** the OpenCode hosts that install the release tag: our managed OpenCode host and a person's own OpenCode. `deploy` does not run or pin it.

### Connection display

Hosts can load `./package.json` and `./presentation.v1.json` from the installed package without starting the plugin.
Use `./icon.svg`, `./icon-128.png` or `./icon-256.png` for the plugin. Supply your own product name, logo and theme through
[the presentation API](https://github.com/we-the-rebel-alliance/plugin-contract/blob/v0.8.3/docs/reference/presentation.md).
The host chooses an available account method and verifies the selected account after approval.
Show only the scopes the current connection requests, then the scopes the provider actually grants.

## Highlights

- **A fenced read path.** Exactly one statement; every table and function is resolved with free catalogue reads,
  and session statements, `IDENTIFIER(...)` and unverifiable functions are refused.
- **Plan then commit.** Every non-read method has a plan that previews the resolved targets, the warehouse, the units,
  a finite conditional USD estimate or the stock-OpenCode unknown-price cost in vendor units, and what remains unknown;
  the commit takes only the plan id and runs once.
- **No hidden spend, honest cost metadata.** Free metadata reads and previews stay available. A read or a plan never
  starts a warehouse; `plan_start` previews the least estimate and conditional bound for a start, and `start` commits it.
  Paid methods carry `effect: "ask"`; at `ask-changes` every mutating method asks fresh with metadata `required: true`
  and the input, and no saved answer, while `read-only` denies mutating methods and `all` allows them by default unless
  your own OpenCode rules say otherwise. On stock OpenCode a plan cost is `{ kind: "unknown", unit: "DBU" }` (or
  `seconds`, `rows`, `bytes` as fits) and never `usd_micros: 0`. Configured rates have no verified source or date,
  configured option limits still refuse when exceeded, local budgets are not host authority, and a finished statement
  settles its reservation from elapsed execution time; an uncertain outcome keeps the reservation without inviting a
  retry.
- **What works on stock OpenCode.** Metadata reads, previews, reads, query, explain, profile, table samples and lineage,
  saved reads, saves, SQL and job commits, cancels, stops and starts work under the person's OpenCode permission rules,
  with `effect: "ask"` declared on paid methods and fresh asks at `ask-changes`.
- **Three access levels.** `all` allows methods by default, `ask-changes` asks for every mutating method and `read-only`
  denies every mutating method; `effect: "deny"` and user OpenCode rules always apply.
- **One integration per alias.** `databricks` is the default account; `databricks-work` and `databricks-personal` are
  others.
- **Metadata-only events.** Statements and finished job runs arrive as events, ordered by end time and id, so a
  same-timestamp event is never skipped across a page.
- **Caps and PII rules.** Rows are inline under the account's rules; `plan_save` previews a file without sending a
  statement and `save` writes larger results as CSV, JSONL, Parquet or Arrow within `maxSaveRows` and `maxSaveBytes`.
- **No runtime dependencies.** The committed bundle carries the contract and the SQL parser.

## 30-second start

```sh
opencode plugin add github:we-the-rebel-alliance/databricks-plugin#v0.0.10
opencode auth login databricks
```

In an app without a terminal, open its list of providers in the settings and sign in there.

`v0.0.10` is a release for OpenCode 2.6.7.
The host-owned sign-in asks for the workspace URL and the public client ID of the app connection an account admin
creates once, shows the scopes requested at review and reports the scopes Databricks actually grants after verification.
Then ask the agent to list your warehouses or read a table.

## Documentation

| Section | Pages |
|---|---|
| Getting started | [Installation](docs/getting-started/installation.md), [Quick start](docs/getting-started/quickstart.md), [Configuration](docs/configuration.md) |
| Guides | [Accounts](docs/accounts.md), [Automations](docs/automations.md), [Troubleshooting](docs/guides/troubleshooting.md) |
| Reference | [Contract](docs/reference/contract.md), [Capabilities](docs/capabilities.md), [Errors](docs/reference/errors.md), [Security](docs/reference/security.md) |
| Development | [Architecture](docs/development/architecture.md), [Testing and checks](docs/development/testing.md), [Release](docs/development/release.md) |

The declaration below is generated from the manifest.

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

### Errors

<!-- generated:errors -->
| Code | Meaning |
|---|---|
| `NEEDS_SIGN_IN` | the account is not signed in |
| `SCOPE_MISSING` | the call needs a scope the person has not confirmed |
| `ACCOUNT_REQUIRED` | the plugin serves several accounts and the call names none |
| `ACCOUNT_UNKNOWN` | the call names an alias the plugin does not serve |
| `ACCOUNT_MISMATCH` | the item belongs to another account |
| `CURSOR_INVALID` | the cursor is malformed, or belongs to another source, account or scope |
| `CURSOR_EXPIRED` | the provider no longer keeps the history the cursor names |
| `RATE_LIMITED` | the provider asked the plugin to slow down |
| `BUDGET_EXCEEDED` | the read would cost more than the person allows |
| `SOURCE_DISABLED` | the person turned this source or action off |
| `TOO_LARGE` | the answer is larger than the source's maxBytes |
| `INPUT_INVALID` | the input does not match the method's schema |
| `SOURCE_UNKNOWN` | the plugin declares no such source |
| `NOT_FOUND` | the requested item does not exist |
| `SCHEMA_VIOLATION` | an answer does not keep the contract's shape |
| `PERMISSION_DENIED` | the person's grant does not cover the call, or the person declined the change |
| `PLAN_INVALID` | the plan is missing, or belongs to another method |
| `PLAN_USED` | the plan is already in flight or failed after starting |
| `GRANT_INVALID` | the action grant did not verify, or was already spent |
| `HOST_UNTESTED` | OpenCode is outside the plugin's tested range |
| `OPTIONS_INVALID` | the plugin's options do not match their schema |
| `UNAVAILABLE` | the provider could not be reached |
<!-- /generated:errors -->

## Development

```sh
npm ci --ignore-scripts
npm run check
python3 -m venv .venv && .venv/bin/pip install -r docs/requirements.txt
.venv/bin/mkdocs build --strict
```

`npm run check` runs biome, the type check, the bundle check, vitest, the brand guard, `plugin-kit check` and the
packed entry. CI calls the organisation's reusable plugin CI in a job named `plugin`, which runs the code gate, builds
this site, lints the workflows and installs the pushed commit in OpenCode; jobs named `pack`, `brand` and `docs` add the
packed tarball test, the brand guard and the site build. The required `ci` check needs all four and fails unless all four
pass. See [CONTRIBUTING.md](CONTRIBUTING.md) for the tests and the manifest-first rule. Local tests use synthetic fakes
only.

## Release

An annotated tag `v<version>` on a green commit of `master` starts `release.yml`. The release workflow checks the tag
and publishes the GitHub Release with the tarball, `SHA256SUMS` and the conformance report. Nothing is published to npm.
See [docs/development/release.md](docs/development/release.md).

## Licence

MIT. See [LICENSE](LICENSE).
