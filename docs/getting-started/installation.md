# Installation

## Before you start

- OpenCode `>=2.4.1 <2.5.0`. The plugin is tested on 2.4.5; another release is refused with `HOST_UNTESTED`.
- A Databricks workspace, and the URL from its browser address bar.
- An account admin who can create an OAuth app connection for the workspace. The plugin uses a public client, with no
  secret.

The person who signs in needs only the permissions their Databricks role already gives them. The plugin never widens
them.

## Install

```sh
opencode plugin add github:we-the-rebel-alliance/databricks-plugin#v0.0.3
```

Or add the package to `opencode.json(c)`:

```json
{
  "plugins": [{ "package": "github:we-the-rebel-alliance/databricks-plugin#v0.0.3" }]
}
```

Install from a release tag. There is no `master` install: the tag carries the committed `dist/index.js` and the
contract pin.

## Sign in

Run `/connect` and choose Databricks, or run the CLI form:

```sh
opencode auth login databricks
```

The form asks for:

| Field | What to enter |
|---|---|
| Workspace URL | The workspace's address, starting with `https://`. |
| OAuth client ID | The public client ID of the app connection the account admin created. |
| API scopes | Fine-grained (recommended), or All APIs for an app made in the account console. |
| Role to assume | Optional. The numeric group ID of an RBAC role, ideally one with only `USE` and `SELECT`. |

The sign-in opens a browser and waits on `http://localhost:8765/callback`. On a host that runs OpenCode elsewhere, set
`redirectUri` and `callbackPort` under the plugin's options. See [Configuration](../configuration.md).

The plugin holds no password and no token in its options. OpenCode's credential store holds the sign-in; a headless
account names an environment variable or a CLI profile in its options instead.

## Check it

`status` reports the plugin and every alias as `ready`, `needs_sign_in` or `error`. `probe` names the signed-in
credential of one alias:

```json
{ "account": "default" }
```

With one account, `probe` may leave out `account`. See [Accounts](../accounts.md) for more than one.

## Next

- [Quick start](quickstart.md) reads the first table.
- [Configuration](../configuration.md) sets access, accounts and limits.
- [Errors](../reference/errors.md) explains a refusal.
