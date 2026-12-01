# Release

A release is an annotated tag `v<version>` on a `master` commit whose CI passed. Only the owner decides a release; an
agent never pushes a tag on its own.

## Cut a release

Prepare the release in one pull request:

1. Set the version in `package.json` and `package-lock.json`.
2. Write the `CHANGELOG.md` section.
3. Run `npx plugin-kit docs` if the manifest changed.
4. Run `npm run check` and `mkdocs build --strict`.

After the pull request merges and `master` is green, the owner runs:

```sh
npx plugin-kit release <version>
```

The command requires `package.json` and `CHANGELOG.md` to be ready, runs the checks and creates the annotated tag.
`package.json` and the tag must name the same version.

## What CI publishes

The `release` workflow runs on the tag, checks the version, packs the release files and creates the GitHub Release with:

- the npm tarball;
- `conformance.json`, from `npx plugin-kit check --json`;
- `SHA256SUMS`, over the tarball and the conformance report, each named by its bare file name so
  `sha256sum -c SHA256SUMS` passes in the folder a person downloads.

The workflow checks the files against `SHA256SUMS` before it creates the Release.

There is no npm publish. A consumer installs the tag:

```sh
opencode plugin add github:we-the-rebel-alliance/databricks-plugin#v<version>
```

## Before a release

- `npm run check` is green on `master`.
- `CHANGELOG.md` names the change.
- The docs build with `mkdocs build --strict`.
