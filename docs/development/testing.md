# Testing and checks

CI calls the organisation's reusable plugin CI in a job named `plugin`: it runs the gate below except
`npm run test:pack`, builds this site with `mkdocs build --strict`, lints the workflows and installs the pushed commit in
OpenCode. Three more jobs add the steps it does not run: `pack` runs `npm run test:pack`, `brand` runs
`node scripts/brand-guard.mjs`, and `docs` builds the site with the pinned tools. The required `ci` check needs all four
and fails unless all four pass, so a skipped job can never pass it. A second workflow publishes the site on a push to
`master`; its deploy job carries the condition, so a pull request builds and a manual run on another branch stops after
the build.

## Locally

```sh
npm ci --ignore-scripts
npm run check
python3 -m venv .venv && .venv/bin/pip install -r docs/requirements.txt
.venv/bin/mkdocs build --strict
```

`npm run check` runs, in order:

| Step | What it proves |
|---|---|
| `npm run lint` | `biome check .` finds no lint error |
| `npm run typecheck` | the sources and tests typecheck under strict settings |
| `npm run bundle` | `dist/index.js` is built from `src/index.ts` with esbuild |
| `npm run test:unit` | the method table, the declared actions, access rules, schemas, the read path, both events sources, the warehouse start, the host version every page states and the dev dependency set |
| `npm run test:host` | every packaged skill is registered on the embedded OpenCode 2.6.7 host |
| `npm run test:pack` | the tarball holds `package.json`, `dist/index.js`, the skills, the assets, `README.md` and `LICENSE`, and it host-loads |
| `npm run check:brand` | no file or path names a product brand |
| `plugin-kit check` | conformance T0 and T1, the doc file set, the forbidden patterns and no bundled kit |
| `npm run docs:check` | every generated doc section matches the manifest |

A full check loads the real host; run one at a time on a shared machine.

## The manifest first

Change `capabilities` in `package.json` before the code: a method, source or action, with its class, operations,
accounts and cost. Then the handler in `src/handlers/`, the provider call in `src/provider/`, and the tests. The
register refuses a handler the manifest does not declare, and a declared method without one.

## Generated docs

Generated sections sit between `<!-- generated:<section> -->` and `<!-- /generated:<section> -->`. Edit the manifest,
then run:

```sh
npx plugin-kit docs
```

`npm run check` fails when a section drifts. The five files that carry generated sections are `README.md`,
`docs/capabilities.md`, `docs/configuration.md`, `docs/accounts.md` and `docs/automations.md`.

## Fixtures

`fixtures/conformance.json` is the plugin's evidence to the conformance kit, recorded for two synthetic accounts. It
carries each declared action's preview and commit, and a valid grant with the four refusals the contract asks for.
Rebuild it with:

```sh
node test/fixtures/make-conformance.mjs
```

Then redact it with `npx plugin-kit record`, and confirm `npx plugin-kit record --check` exits 0 before committing.
For a real-account recording, use `npx plugin-kit record --account <alias>`; it redacts secrets and personal data
before writing.

## Synthetic provider fixture

`test/conformance/synthetic-fixture.ts` exports `createFixture(factory = syntheticProviderFixture)` and a trusted
Databricks fixture with two synthetic workspaces, `work` and `personal`. It supplies exact inputs for every non-commit
method, independently authored expected effects for all ten commit actions, and a strict synthetic HTTP transport for
the workspace host and bearer credential. The transport validates the method, route, query keys, JSON payload, active
alias, foreign-server names and that the actual SQL operation matches the requested commit or read tool before
dispatch, preserves caller values, returns the requested `LIMIT` rows (including a one-row table sample), derives
effects from the actual request and changed state, and records every ordered boundary attempt through the actual
factory callback. The permission answer callback accepts only a declared method with its exact resource list for a
synthetic alias and refuses foreign or malformed asks. `createFixture` captures an immutable reference before invoking
a supplied public factory and compares the factory's complete public data and recursively frozen own data descriptors
with it, including plugin identity, accounts, state, inputs, expected effects and any newer-kit `options`/`mcpStatus`
values. Newer-kit controls are validated and passed only when supplied; authority options stay refused.

`test/conformance/synthetic-fixture.test.ts` covers the public factory identity, exact responses, complete work and
personal state, all ten mutation effects, refused and malformed boundary calls, mislabelled SQL commits and reads,
SQL `LIMIT` rows, explicit null parameter encoding, fresh asks, missing and doubled effect controls, time filters,
persisted dynamic account storage with reopened registrations, and clean/instrumented contract-copy proofs for
recursive descriptors, actual returned adapters and hidden callback, tool-declaration or uncertainty substitutions.
`test/conformance/synthetic-fixture-host.test.ts` byte-checks the offline-packed entry against `dist/index.js`, loads
it through a model-free embedded OpenCode 2.6.7 SDK host whose queued activation uses `resume: false`, propagates
setup failures and verifies no model turn starts, and proves real RPC and tool callbacks: all ten actions with fresh
exact permission asks and no provider dispatch before approval, decline and refusal with no dispatch, approval once,
exact responses and complete work/personal sibling trees, ordered provider attempt traces, replay with zero second
attempts, save file bytes, the five ask reads, six sources, both event cursor restarts with wrong alias and owner
refusals, terminal continuation and a newly added row, dynamic account additions and removals with successful exact
`accounts_list` readback against reopened host storage, and a stock-path job run. These are focused offline checks:
they do not run the generic `plugin-kit check` or conformance worker, do not use a model, live provider, credential,
install, workflow or release, and do not claim release qualification. The generic `runConformance`/`plugin-kit` worker
activation, host-local save file bytes and host-local dynamic account storage/registration observation, and newer-kit
`options`/`mcpStatus` observation still require shared host support or the separate generic integration run; pinned
contract v0.8.3 has no model-free activation for that worker, so those paths are proven by the direct and packed-host
tests beside this fixture instead.

## More

[CONTRIBUTING.md](https://github.com/we-the-rebel-alliance/databricks-plugin/blob/master/CONTRIBUTING.md) has the commit
and pull request conventions.
