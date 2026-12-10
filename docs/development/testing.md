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
| `npm run test:unit` | the method table, the declared actions, access rules, schemas, the read path, both events sources, the warehouse start, the host version every page states, the brand guard and the dev dependency set |
| `npm run test:host` | every packaged skill is registered on the real OpenCode 2.4.5 host |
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

## More

[CONTRIBUTING.md](https://github.com/we-the-rebel-alliance/databricks-plugin/blob/master/CONTRIBUTING.md) has the commit
and pull request conventions.
