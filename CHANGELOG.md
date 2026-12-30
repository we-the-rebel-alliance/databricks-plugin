# Changelog

## [0.0.11] - 2026-12-30

- Removes inert pre-v0.8.3 `effect: "ask"` prose from `README.md`, `docs/`, `skills/` and the manifest and method descriptions, and states the allow-by-default permission model: `options.access: "all"` allows methods by default, `ask-changes` prompts mutating calls, `read-only` denies them, and explicit user OpenCode rules plus configured option and cost limits always apply.
- Aligns `README.md` to the canonical ten-section order: What it does, Contract, Highlights, 30-second start, Documentation, Capabilities, Errors, Development, Release and Licence, with the generated capabilities and errors sections under their own headings.
- Covers all six sources (`databricks.queries`, `databricks.runs`, `databricks.saved`, `databricks.warehouses`, `databricks.jobs`, `databricks.catalogs`) and all ten actions explicitly in `skills/databricks/SKILL.md`, and adds a skill coverage test.
- Updates install pins, documentation, `SUPPORTED.md`, the conformance fixture, `package.json`, `package-lock.json` and `dist/index.js` to `0.0.11`.

## 0.0.10 (2026-12-30)

- Updates `@we-the-rebel-alliance/plugin-contract` to `v0.8.3` (`cccf84a31421717b335bde9f7d06bf86e5a863ec`) and rebuilds the bundle.
- Adapts to allow-by-default permissions under `options.access: "all"`: `ask-changes` asks for mutating methods, `read-only` denies them, `effect: "deny"` and user OpenCode rules always apply, and the removed `methodRequiresAsk` access helper is no longer used.
- Adds three free snapshot sources backed by existing control-plane reads: `databricks.warehouses` (`warehouses_read`, table of warehouses with state, size and estimated hourly rate), `databricks.jobs` (`jobs_read`, table of jobs with creator and latest run state) and `databricks.catalogs` (`catalogs_read`, table of Unity Catalog catalogs with comment and owner).
- Audits the declared actions and confirms every mutating provider operation is covered by a plan-and-commit action.
- Updates the manifest descriptions, generated documentation, skills, fixtures and tests for the new sources and the contract change.

## 0.0.9 (2026-12-28)

- Updates `@we-the-rebel-alliance/plugin-contract` to `v0.8.1` (`ac7885054679c116c4df5633dfd6a258063fd324`) and rebuilds the bundle.
- Adds `mode: "broker"` resolving short-lived tokens through the host `connectorToken("databricks", ...)` bridge using the operator-configured workspace host, with in-memory caching, single `401` refresh, disconnect invalidation, and a plain status message when Databricks is not yet configured by an administrator.
- Limits what an added account may set via `capabilities.accounts.dynamicProfile`, inherits omitted `scopes` and `features` from the first configured account, and restricts the sign-in form's `scopes` choices to match the account's configured level.

## 0.0.0-beta.8 (2026-12-28)

- Updates `@we-the-rebel-alliance/plugin-contract` to `v0.0.0-beta.8` and rebuilds the bundle.
- Declares a required user-configured daily limit (`dailyLimit: { required: true, unit: "read", fields: ["maxSavedReadsPerDay", "maxRunSize"] }`) on `databricks.saved`, with no default.
- Adds `maxSavedReadsPerDay` and per-account `maxRunSize` options (with own-property account overrides disabling fallback to top-level values).
- Enforces the persisted UTC-day `saved-read` cap per account and workspace host in `$XDG_STATE_HOME/databricks/spend.jsonl` before query submission, with `0700`/`0600` permissions and `O_NOFOLLOW` file opens.
- Fails closed with `RUN_SIZE_REFUSED` or `PERMISSION_DENIED` when `maxRunSize` is set and the warehouse size is unknown.
- Returns the signed-in owner for `databricks.runs` in both `probe` and event pages.

## 0.0.0-beta.7 (2026-12-27)

- Updates `@we-the-rebel-alliance/plugin-contract` to `v0.0.0-beta.6` and rebuilds the bundle.
- Advances expired-window pagination cleanly so a moving retention edge does not repeat empty gap pages (for `databricks.queries` and `databricks.runs`).
- Reports the workspace owner from `probe` for `databricks.runs` to match `databricks.runs` event pages.

## 0.0.0-beta.6 (2026-12-27)

- Updates `@we-the-rebel-alliance/plugin-contract` to `v0.0.0-beta.5` (runtime account guard and tool prompting updates) and rebuilds the bundle.

## 0.0.0-beta.5 (2026-12-27)

- **Contract `beta.4` pin:** moves `@we-the-rebel-alliance/plugin-contract` to `v0.0.0-beta.4` (commit
  `df67af905f984eb7d88ec2eae63bedfa25e61bc2`) over `git+https://`.
- **Options-based `oauth` validation:** accepts and validates `options.oauth` via `oauthClientOptions` (with
  `OAUTH_CLIENT_OPTIONS_SCHEMA` in `package.json`), rejecting client secrets, fixed callback ports and non-HTTPS URLs,
  without reading `process.env` or forwarding a shared CIMD client ID to Databricks workspace OAuth endpoints.
- **Quiet skills until connected:** gates skill registration with `createQuietSurface({ connected: hasConnectedAccount(...) })`,
  updating on `status` and dynamic account changes, and disposing on teardown and partial setup failure.
- **Live multi-account management:** migrates `createAuth` to `createDynamicAccountsManager` (`accounts.dynamic.v1`),
  passes `getAccounts` to `register(...)` before syncing integrations, and exposes `accounts_add` and
  `accounts_remove` on the primary `databricks` RPC door (`class: "admin"`, `effect: "ask"`, `accounts: "none"`).
  Dynamic accounts preserve `fence`, `inline` and default workspace settings, and removing an alias clears only that
  alias's cached state without disturbing siblings.
- **Rate-limit retry preservation:** forwards `retryAfterSec` across `SourceError`, `DatabricksError` and contract
  `refusal` responses.
- **Conformance:** adds `ownerSwap`, `isolation`, and `accounts_add`/`accounts_remove` entries to
  `fixtures/conformance.json`.

## 0.0.0-beta.4 (2026-12-27)

- **No hardcoded default account name in shared multi-account paths:** removes `"default"` and `DEFAULT_ALIAS`
  fallbacks from account helpers, read/change context and source handlers; omitted `account` resolves only when a sole
  account is configured and refuses cleanly when zero or multiple accounts exist (while `createAuth` preserves
  single-account compatibility with `plugin-contract` v0.0.0-beta.3 when `options.accounts` is absent). Display copy
  now renders every account alias uniformly.
- **Cursor binding to workspace host and owner identity:** resolves `identityFor()`, `owner` and workspace `host`
  before decoding event cursors, and stores a SHA-256 digest of `[host, ownerId]` (including numeric `userId` for
  `databricks.queries`) so switching an alias to another user or workspace returns `CURSOR_INVALID`.
- **Lasting provider identity beside account alias:** adds optional `userId` and `userName` fields to `sign-ins`
  summaries and OAuth credential metadata (preserving v1 backward compatibility), populated on every verified SCIM `/Me`
  read and retained across token refreshes.
- **Host- and identity-scoped caches and spend ledger:** keys `tokenCache`, `refreshState`, Unity Catalog dependency
  caches and SQL path caches by workspace host (and client/profile/role/user id where available), and records optional
  `host` and `userId` fields on `spend.jsonl` `Charge` and settlement entries.

## 0.0.0-beta.3 (2026-12-27)

- **Query History user id validation:** validates `identity.userId` strictly as a positive safe integer before calling
  Query History in `databricks.queries`, returning `UNAVAILABLE` for empty, non-digit or out-of-range ids.
- **Fair multi-job paging in `databricks.runs`:** shares the per-walk page cap round-robin across distinct scoped jobs so
  a busy first job does not starve later jobs; single-job walks and cursor format are unchanged.
- **Strict `Retry-After` parsing:** validates delay-seconds as non-negative integers clamped safely, parses RFC 9110
  HTTP-dates strictly in UTC (including `asctime()`), and rejects impossible calendar dates rather than rolling them
  over.
- **Documentation:** documents `appliesTo.sources`, `appliesTo.events`, `promptField` and event-binding notes for all
  ten actions in `docs/capabilities.md`.

## 0.0.0-beta.2 (2026-12-27)

- **Contract:** moves to `plugin-contract` v0.0.0-beta.3, commit `adf52f959f68bab604d8a28c457f7d60a1517986`.
- **Documentation:** adds sign-in guidance for apps without a terminal across the README, installation guide, quick start and troubleshooting guide.
- **Release workflow:** updates the pinned `reusable-plugin-release.yml` commit.

## 0.0.0-beta.1 (2026-12-27)

- **Contract:** moves to `plugin-contract` v0.0.0-beta.2, commit `e6eb2d0715665d27fbe5f921171c5de224d2c3bd`.
- **Storage of previews:** the content of a preview is deleted from the local file when its commit ends, or at the next
  preview, start or late commit after its 15 minutes if nobody commits it. The answer of a successful commit stays for at
  least seven days, so a repeated commit gets the same answer and nothing runs twice.
- **Connection and credential secrets:** secret option values in `CREATE`/`ALTER CONNECTION` and `CREATE`/`ALTER ...
  CREDENTIAL` statements are redacted in the preview and persisted plan and handed to the commit only in memory via the
  kit's `secret` field. Commit such a plan in the same OpenCode window; after a restart it returns `PLAN_INVALID` with
  next step `Preview again.`

## 0.0.0-beta (2026-12-27)

- **Contract:** moves to `plugin-contract` v0.0.0-beta.1, commit `db6f0b6c3d407022e0ec8527df9063589a33fc10`.

`v0.0.0-beta` is a beta release for OpenCode 2.6.7.

- **Host baseline:** targets OpenCode `2.6.7` (`@opencode/client`, `@opencode/plugin` and `@opencode/sdk` pinned to `2.6.7`).
- **Manifest version 2:** the package version is `0.0.0-beta`; `capabilities.version` is 2; the presentation sidecar stays at version 1.
- **Truthful sources and actions:** all three sources declare an explicit category (`databricks.queries` as `code`,
  `databricks.runs` and `databricks.saved` as `work`) and stay private. Query and run events carry a workspace link on a
  declared Databricks host. Each of the ten actions has a title, description, `reversible: false` and explicit
  `effects`; form fields keep their titles.
- **Explicit confirmation proofs:** an unconfirmed or declined export never dispatches; every non-read RPC commit asks
  freshly on stock OpenCode; a completed plan replays without a second dispatch; an uncertain submit stays used and is
  never retried automatically.
- **Isolated adapter checks:** the SQL and jobs adapter is exercised against a local fake workspace HTTP API for
  per-alias warehouse, catalog and schema selection, spend limits, statement and run cancellation, workspace links and
  error recovery. No test uses a real workspace, credential or model.
- **Sign-in copy and screens:** requested scopes are distinct from the granted scopes reported by `probe`; the host owns
  the sign-in and connection state; presentation copy is neutral and truthful; screen fixtures cover a neutral page,
  two synthetic deployment brands and a wrong-account callback.
- **Skills and docs:** both skills describe the v2 confirmation, source and scope behaviour; generated docs and
  `SUPPORTED.md` follow the manifest.
- **Spending disclosure and local budget:** `write`, `delete`, `share`, `export`, `admin` and `save` declare `spend`,
  and every commit that can spend carries `effect: ask`. Previews show the SQL statement (plus grantees, export
  destinations and parameters), resolved targets, units, exact whole-microdollar conditional bounds, unverified price
  provenance and unknown gaps; `databricks.saved` is metered with unknown unit price. On stock OpenCode paid operations
  ask fresh with an unknown-price cost in vendor units, never zero USD. Without a `refuse` DBU-hours budget, unknown
  bounds do not refuse statements; with one, reservations settle from elapsed execution time when a statement finishes,
  and unbounded or over-budget plans refuse in preview.
- **Read-only statement status:** `databricks_statement` reports running statements without cancelling them and points
  to `databricks_plan_cancel`.
- **Preview and bound hardening:** `plan_save` sends zero statements and defers a path-sensitive `current_path()` check
  to paid execution; auto-stop 0 is unbounded with a null bound and never a zero-dollar price; dead budget and start
  helpers and stale warehouse-intent code are removed; skills name their Databricks routing against BigQuery. Copy in
  the docs, screens and examples uses British English without contractions or em dashes.
- The `@we-the-rebel-alliance/plugin-contract` pin is `v0.0.0-beta` at commit
  `78e3b630da527a181959529001963477ddd046ba`.

## 0.0.7 (2026-12-21)

Wave 4 (`#64`) gives every non-read method a plan of its own, so a save, a cancel, a stop and a start are previewed and
confirmed before they act. The reads behave as before.

- **Every write is now previewed before it commits.** `save`, `cancel`, `stop` and `start` become commits of their own
  plans, `plan_save`, `plan_cancel`, `plan_stop` and `plan_start`, which take only `{ planId }` like the six change
  commits. Their previews send nothing that changes anything: a save preview runs the read path and checks the path, a
  cancel preview reads whose statement or run it is and whether it is still running, a stop preview reads the warehouse
  and the statements on it, and a start preview checks the start policy and answers the least a start costs.
- **Ten actions, one per non-read method.** `databricks.save`, `databricks.cancel`, `databricks.stop` and
  `databricks.start` join the six change actions in `capabilities.actions`, so every non-read method has an
  `act()` door. `databricks.start` keeps effect `spend` because a start bills until it auto-stops.
- **The method table grows to 36 methods**, 26 of them reads: the four new plans are class `read`, and each commit names
  its plan through `commits` as the contract requires.
- **`plan_save` refuses before a file is written.** An inline fallback that finds no rows and no links now answers
  `UNAVAILABLE` rather than escaping as a plain error, so a save that cannot write is a refusal the contract can carry.
- **The recorded fixture, docs and skills follow:** `fixtures/conformance.json` records the four new actions and the ten
  plans' RPC inputs, `plugin-kit docs` regenerates the method and action tables, and both skills describe the control
  plans.
- **A control commit re-checks every field its preview showed.** A save that finds its warehouse resized, its auto-stop
  or the planned SQL changed answers `PLAN_CHANGED` before a statement runs; stop and start re-check `state`, `size`,
  `autoStopMinutes`, `minClusters` and `maxClusters`, so a warehouse that stopped, restarted or was resized since the
  preview is refused rather than acted on. `plan_stop` refuses a warehouse that is `STOPPING`, `DELETING` or `DELETED`
  with the commit's own code, rather than promising a no-op that would fail later.
- **A preview answers no empty save path and no oversized change.** `plan_save` refuses `path: ""` instead of previewing
  `pending.<format>`, and every preview's `changes` stay inside the contract's limits: 20 lines of at most 500
  characters each, with the overflow folded into the last.
- **A control plan declares only the operations it reads.** `plan_cancel`, `plan_stop` and `plan_start` drop their
  mutating operations (`sql.statements.cancel`, `sql.warehouses.stop`, `sql.warehouses.start`), so each preview's
  declared operations match what it actually calls, as the six change plans already did. The four control actions'
  `output` schemas describe what their plan and commit answer.
- **Every refusal names the plan first.** The `next` text on a read that wants a save, a cancel or a start now names
  `databricks_plan_save`, `databricks_plan_cancel` or `databricks_plan_start` before the commit, and the plan-error list
  covers all ten plan methods.

## 0.0.6 (2026-12-20)

- Export `presentation.v1.json` and the SVG and PNG icons for neutral and branded hosts.
- Pin `plugin-contract` `v0.10.0`, commit `2b82d278d07186852382fba26b51f974f3529466`.
- Check the connection metadata and exported artwork in the packed plugin.
- Use the shared neutral callback page and confirm the account in the host after approval.

## 0.0.5 (2026-12-19)

- **OpenCode 2.6.4 and contract pin (`v0.9.0`):** upgrades `@opencode/plugin` and `@opencode/sdk` to `2.6.4`, sets `host.opencode` to `>=2.5.1 <2.7.0` (`tested: ["2.6.4", "2.5.1"]`), and pins `@we-the-rebel-alliance/plugin-contract` (`plugin-contract` v0.9.0) at commit `d4a0d0db5b48e06d883555ab9fb39ba94e6c692a` over `git+https://`.

## 0.0.4 (2026-12-14)

Moves the plugin to OpenCode 2.5.1 and plugin-contract v0.6.0, carries the organisation baseline into `AGENTS.md`, and
ships the issue 53 polish. No method, source or action changes.

- **Multi-account reconciliation & `plugin-contract` v0.8.0:** bumps `plugin-contract` to `v0.8.0` (`97fdf34a7deb0aebacf364b94174312a9ed41eff`), adds `accounts_list` (`accounts: "none"`) returning every configured alias with non-secret connection details and `active` state without mutating active credentials, and wires per-alias OAuth `revoke` hooks plus disconnect event watching to clear only the revoked alias's cached token state and persisted summary.
- **OpenCode 2.5.1:** `@opencode/client`, `@opencode/plugin` and `@opencode/sdk` move from 2.4.5 to 2.5.1, and
  `capabilities.plugin.host.tested` names `2.5.1`. The host range becomes `>=2.4.5 <2.6.0`, the one-release 2.4.5 floor
  the contract carries, so a 2.4.5 install still starts and a 2.6.0 host is `HOST_UNTESTED`. The host, unit, pack and
  recorded fixtures boot the real 2.5.1 host, and CI installs the pushed commit on 2.5.1.
- **plugin-contract v0.6.0:** the pin moves from `v0.5.0` to `v0.6.0`, commit
  `b3af392c48abf670a85706b13230af0db119d63e`, over `git+https://`. That release moves the host matrix to OpenCode
  2.5.1 with the 2.4.5 floor, adds the host-neutral `resourceToken(audience)` credential accessor and the host-asserted
  principal, refuses plugin-settable payer, org, plan, app and host telemetry fields, and makes a completed `planId`
  commit replay-safe.
- **Traced account events:** `status` passes the call's `traceparent` and `tracestate` to
  `createAccountTelemetry().record`, so an `account.*@1` record continues the host's trace instead of starting a root
  one.
- **The organisation baseline:** `AGENTS.md` carries the managed `## Organisation baseline` block within its 120-line
  budget and names no `2.4.x` literal, and `LICENSE` names the alliance as the copyright holder. `repo-check` renders
  the README managed header, and CI runs the organisation's repository check as its own job.
- **CI and release pins:** `ci.yml` calls `reusable-plugin-ci.yml@master` with `opencode-version: "2.5.1"` and
  `reusable-repository-check.yml@master`, and `release.yml` pins `reusable-plugin-release.yml` to
  `df619fa03ec7fcd69cf0c415170edc204c6418b9`.
- **Docs name the tested host only:** every page, and `AGENTS.md` and `CONTRIBUTING.md`, says OpenCode 2.5.1, not an
  older release the plugin no longer tests. A unit test reads `capabilities.plugin.host.tested` and fails when a page
  names a host release the manifest does not account for.
- **The Pages workflow trusts the runner's CA:** `.github/workflows/docs.yml` sets
  `NODE_EXTRA_CA_CERTS: /etc/ssl/certs/ca-certificates.crt`, so `actions/configure-pages` works on the `boxd-public`
  runner, which intercepts TLS.
- **Dead code and bloat removed:** `src/provider/values.ts` (unreachable, replaced by `src/handlers/reads/values.ts`),
  the unreachable chunk module `src/provider/chunks.ts`, the unused drift record store and its two test seams, the
  unused `linkStream` chunk reader and `collectChunks`, and thirty more unused exports. `antlr-ng`, `apache-arrow`,
  `hyparquet` and `@types/bun` leave `package.json`, so the install and the lock carry nothing no file imports. A unit
  test fails on a dev dependency no file names.
- **The contract page names the current `@opencode/plugin` digest:** `docs/reference/contract.md` carried an older
  integrity digest; it now names 2.5.1's, checked against `package-lock.json` by a unit test. The host-version test
  treats a bare older release in prose as drift, so all ten pages it guards are held, not only the one that says
  "tested on".
- **The options default reads one estimate rate table:** `usdPerDbu`'s default comes from `src/provider/cost.ts`, not a
  second copy of the numbers.
- **The declaration pages match the manifest:** `docs/index.md` names the six declared actions, and `SUPPORTED.md` is the
  row `npx plugin-kit supported` prints, checked by a unit test so the two cannot drift.
- `package.json`, `package-lock.json`, the built `dist/index.js`, `NOTICE`, `fixtures/conformance.json` and this
  changelog name version 0.0.4.

## 0.0.3 (2026-12-08)

Moves the plugin to OpenCode 2.4.5 and plugin-contract v0.4.3. It also ships the `v0.0.0` wave that master carried
unreleased: one `register` call with 31 methods, six declared actions, three sources, named accounts and fresh docs.

- **OpenCode 2.4.5:** `@opencode/plugin` and `@opencode/sdk` move from 2.4.1 to 2.4.5, and
  `capabilities.plugin.host.tested` names `2.4.5`. The host range stays `>=2.4.1 <2.5.0`, so a 2.4.1 install still
  starts. CI sets `NODE_EXTRA_CA_CERTS` to the runner's CA bundle because the `boxd-public` runner intercepts TLS.
- **plugin-contract v0.4.3:** the pin moves from `v0.4.0` to `v0.4.3`, commit
  `a1c2ddc6f4337d061285081cb70a884ce8891f90`, over `git+https://`. That wave trusts RPC output schemas with `pattern`
  keywords (0.4.1), makes a declined change final (0.4.2, P0-4), names a commit `commit_<action>` (0.4.2, P1-3, a
  convention), keeps a `share_*` method that only previews as class `read` (0.4.3) and adds `AutomationApi.run` for
  2.4.5. `PERMISSION_DENIED` now states the refusal is final, and the generated tables write `none` in an empty cell
  instead of an em dash. None of those rules changes this plugin's code, plan or commit.
- **The `v0.0.0` wave, uncommitted to a release until now:** one `register` call with 31 methods (21 reads, 4 writes, 2
  deletes, 1 share, 2 exports and 1 admin); six declared actions pairing each plan with its commit under a host-signed
  grant; three sources (`databricks.queries`, `databricks.runs`, `databricks.saved`); several named accounts; and fresh
  docs, skills and `AGENTS.md` in self-hosted OpenMono and Inter.
- **The reusable workflows:** `reusable-plugin-ci.yml` and `reusable-plugin-release.yml` pin `.github` at
  `9845d9676dc7424f09171cec82ebefa97e77b88a`.
- **The version is read, not restated:** the release, status, pack and fixture tests read `package.json` or the recorded
  answer, so the next bump changes one line.
- `package.json`, `package-lock.json`, the built `dist/index.js`, `NOTICE`, `fixtures/conformance.json` and this
  changelog name version 0.0.3.

## 0.0.0 (2026-12-06)

The first release on the v0.0.0 line.

### Added

- One `register` call, with 31 methods reachable as agent tools, in Code Mode and over RPC: 21 reads, 4 writes, 2
  deletes, 1 share, 2 exports and 1 admin.
- Six declared actions, one for each plan and commit pair: `databricks.write`, `databricks.delete`,
  `databricks.share`, `databricks.export`, `databricks.run` and `databricks.admin`. Each action's input is the
  preview method's input without the account selector, and every property carries a title. A preview and a commit
  each answer the action's declared output, and a host-signed commit grant is verified through the host's published
  Ed25519 key and a durable single-use ledger.
- Several named accounts through the contract's `accounts` module: one Databricks integration per alias (`databricks`
  for the default account, `databricks-<alias>` otherwise), `account` on every method that takes one, `statusAnswer`
  status, and `changed` bus nudges after provider writes.
- Three sources: `databricks.queries` and `databricks.runs` as event feeds, and `databricks.saved` as a snapshot read
  from a saved SQL query. Event cursors are a total order of end time and external id, so a same-timestamp event is
  never skipped across a page boundary.
- A plan and a commit per class (`plan_write`, `plan_delete`, `plan_share`, `plan_export`, `plan_run`, `plan_admin`),
  and a separate `start` write with effect `ask` for a billed SQL warehouse start.
- Fresh docs, skills and `AGENTS.md`; a conformance fixture with two synthetic accounts; unit tests for the method
  table, the declared actions, access rules, schemas, the read path, both events sources' cursor tie, and the warehouse
  start.
- The documentation site sets code in self-hosted OpenMono 1.001 and text in self-hosted Inter 4.1, with each face
  pinned by SHA-256 and no request to a font host.
- The contract pin moves to `@we-the-rebel-alliance/plugin-contract` `v0.4.0`, commit
  `842ab9885458dc39c6264066802e19542062bbd2`, over `git+https://`, the wave release that carries the action metadata,
  the event schemas and the package rules. `package.json`, the lockfile and the contract pages name the tag and commit.
- The release workflow calls the organisation's reusable plugin release, which publishes a non-draft GitHub Release
  with bare-filename `SHA256SUMS`; nothing publishes to npm.

### Removed since the 4a build

- **The permission-only `databricks.read` action.** plugin-contract v0 has no permission-only action, so the old rule
  no longer applies on its own. The four source reads (`events_list`, `saved_read`, `probe` and `saved_list`) are gated
  by the method actions `databricks.events_list`, `databricks.saved_read`, `databricks.probe` and
  `databricks.saved_list`. Move an old allow, ask or deny rule to those method actions; a blanket deny means denying all
  four. See [docs/reference/security.md](docs/reference/security.md#source-reads).
- **The `databricks.plan` action and the single `plan` tool.** The action is now the six `databricks.plan_*` actions
  (`plan_write`, `plan_delete`, `plan_share`, `plan_export`, `plan_run`, `plan_admin`), and the tool is now those six
  methods, because a v0 planning method is bound to exactly one commit. Move a rule to each planner it should cover; a
  deny on `databricks.plan` alone no longer applies.
- **The commands (`4 → 0`).** `/databricks-status`, `/databricks-doctor`, `/databricks-cleanup` and the TUI
  `/databricks` view are gone: v0 has no command or TUI surface. `status`, `stop` and `cancel` remain methods and tools;
  `status` reports `role-requested`, and a refused `stop` or `cancel` names those methods or asks the warehouse owner.
