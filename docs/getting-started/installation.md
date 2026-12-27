# Installation

## Before you start

- OpenCode `2.6.7`. `v0.0.0-beta.5` is a beta release for OpenCode 2.6.7.
- A Databricks workspace, and the URL from its browser address bar.
- An account admin who can create an OAuth app connection for the workspace. The plugin uses a public client, with no
  secret.

The person who signs in needs only the permissions their Databricks role already gives them. The plugin never widens
them.

## Install

```sh
opencode plugin add github:we-the-rebel-alliance/databricks-plugin#v0.0.0-beta.5
```

Or add the package to `opencode.json(c)`:

```json
{
  "plugins": [{ "package": "github:we-the-rebel-alliance/databricks-plugin#v0.0.0-beta.5" }]
}
```

Install from a release tag. There is no `master` install: the tag carries the committed `dist/index.js` and the
contract pin.

## Sign in

Run `/connect` and choose Databricks, or run the CLI form:

```sh
opencode auth login databricks
```

In an app without a terminal, open its list of providers in the settings and sign in there.

The form asks for:

| Field | What to enter |
|---|---|
| Workspace URL | The workspace's address, starting with `https://`. |
| OAuth client ID | The public client ID of the app connection the account admin created. |
| API scopes | Fine-grained (recommended), or All APIs for an app made in the account console. |
| Role to assume | Optional. The numeric group ID of an RBAC role, ideally one with only `USE` and `SELECT`. |

The host owns the sign-in screen, redirect, listener and connection state. Review the requested scopes there; after
approval the host verifies the selected account, workspace and attempt, then reports the scopes Databricks actually
granted, which may be fewer than requested. An approval alone is only a receipt, never proof of a connected account.
A token answer without a scope list grants no unproved scope until a later verified answer lists it.

The plugin opens no listener and renders no callback page. After approving in the browser, copy the full address from
the browser's address bar and paste it into the host's sign-in prompt, even if the page cannot load. A host may supply
its own relay redirect and port through the hidden deployment fields; the plugin has no redirect options. See
[Configuration](../configuration.md).

The plugin holds no password and no token in its options. OpenCode's credential store holds the sign-in; a headless
account names an environment variable or a CLI profile in its options instead. Changing an alias's host or role makes
its stored sign-in unusable until the person signs in again for the alias.

## Check it

`status` reports the plugin and every alias as `ready`, `needs_sign_in` or `error`. `probe` names the signed-in owner
of one alias and the scopes its sign-in actually holds:

```json
{ "account": "default" }
```

With one account, `probe` may leave out `account`. See [Accounts](../accounts.md) for more than one.

## Next

- [Quick start](quickstart.md) reads the first table.
- [Configuration](../configuration.md) sets access, accounts and limits.
- [Errors](../reference/errors.md) explains a refusal.
