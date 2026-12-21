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

Databricks for OpenCode, for data engineers, analysts and platform teams: browse the Databricks catalogue, run one read-only
statement at a time, read SQL warehouses, Query History, jobs and saved queries, and change any of them only through a
plan and a commit. Each account alias is one workspace and one OpenCode integration, so two workspaces never share a
credential, a permission rule or a cursor.

## What it does

- Browse catalogues, schemas, tables, functions and volumes, and read one table's columns, comment, owner
  and lineage.
- Run one read-only SQL statement or explain it first, with every table and function resolved before the statement
  reaches a warehouse.
- Read SQL warehouses, statements, Query History, jobs and runs, workspace objects and saved queries.
- Plan then commit every change: writes, deletes, shares, exports, job and notebook runs, admin changes, saved files,
  cancelled statements and runs, and warehouse stops and starts.
- Read new statements and finished job runs as events for automations, with a cursor that survives a restart.
- Keep several workspaces apart as account aliases, one OpenCode integration each.

## Contract

- **For:** data engineers, analysts and platform teams who work in Databricks through OpenCode: browse the Databricks catalogue, run one read-only statement at a time, read SQL warehouses, Query History, jobs and saved queries, and plan then commit writes, deletes, shares, exports, job and notebook runs, admin changes, saves, cancellations and warehouse stops and starts, with one integration per account alias.
- **Not for:** hosting the agent, storing credentials, deploying the service or defining the shared contract or conformance kit. OpenCode holds the host and its credential store, `deploy` runs our managed service, `plugin-contract` holds the shared contract and conformance kit, and another vendor's plugin holds its data. It is not for provisioning Databricks workspaces or account administration; the Databricks account console holds those.
- **Publishes:** each GitHub Release at tag `v<version>`: the npm tarball `we-the-rebel-alliance-databricks-plugin-<version>.tgz` with the committed `dist/index.js` bundle (plugin-contract v0, manifest version 1, OpenCode plugin API 2.6.4), `conformance.json` from `plugin-kit check --json`, and `SHA256SUMS` over both. There is no npm publish; the docs site is published from `master`.
- **Consumes:** `@we-the-rebel-alliance/plugin-contract` v0.10.0, pinned in `package.json` to tag `v0.10.0` over `git+https://` and in `package-lock.json` to commit `2b82d278d07186852382fba26b51f974f3529466`; `@opencode/plugin` 2.6.4, pinned in `package.json` and `package-lock.json` and tested on the host range `>=2.5.1 <2.7.0`; the Databricks REST API 2.0, 2.1 and 2.2 at each account's workspace, the vendor's versioned API, with no Databricks MCP server; and the Apache Spark v4.3.0 grammar, pinned in `grammar/spark/PIN.json` to commit `98bc0212c94705434471627068f41e374ccab143` and two file SHA-256 digests.
- **Run by:** the OpenCode hosts that install the release tag: our managed OpenCode host and a person's own OpenCode. `deploy` does not run or pin it.

### Connection display

Hosts can load `./package.json` and `./presentation.v1.json` from the installed package without starting the plugin.
Use `./icon.svg`, `./icon-128.png` or `./icon-256.png` for the plugin. Supply your own product name, logo and theme through
[the presentation API](https://github.com/we-the-rebel-alliance/plugin-contract/blob/v0.10.0/docs/reference/presentation.md).
The host chooses an available account method and verifies the selected account after approval.
Show only the scopes the current connection requests, then the scopes the provider actually grants.

## Highlights

- **A fenced read path.** Exactly one statement; every table and function is resolved with free catalogue reads,
  and session statements, `IDENTIFIER(...)` and unverifiable functions are refused.
- **Plan then commit.** Every non-read method has a plan that previews the targets, the warehouse and the estimated
  cost; the commit takes only the plan id and runs once.
- **No hidden warehouse.** A read or a plan never starts a warehouse; `plan_start` previews a start and `start` commits
  it, and it always asks.
- **Three access levels.** `all`, `ask-changes` and `read-only` set the ceiling for every generated permission rule.
- **One integration per alias.** `databricks` is the default account; `databricks-work` and `databricks-personal` are
  others.
- **Metadata-only events.** Statements and finished job runs arrive as events, ordered by end time and id, so a
  same-timestamp event is never skipped across a page.
- **Caps and PII rules.** Rows are inline under the account's rules; `plan_save` previews a file and `save` writes
  larger results as CSV, JSONL, Parquet or Arrow.
- **No runtime dependencies.** The committed bundle carries the contract and the SQL parser.

## 30-second start

```sh
opencode plugin add github:we-the-rebel-alliance/databricks-plugin#v0.0.6
opencode auth login databricks
```

OpenCode 2.6.4 is the tested host. The sign-in asks for the workspace URL and the public client ID of the app connection
an account admin creates once. Then ask the agent to list your warehouses or read a table.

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
pass. See [CONTRIBUTING.md](CONTRIBUTING.md) for the tests and the manifest-first rule.

## Release

A release is an annotated tag `v<version>` on `master`, cut with `npx plugin-kit release <version>`. CI's release
workflow checks that the tag names the package's version and publishes the GitHub Release with the tarball,
`SHA256SUMS` and the conformance report. Nothing is published to npm. See
[docs/development/release.md](docs/development/release.md).

## Licence

MIT. See [LICENSE](LICENSE).
