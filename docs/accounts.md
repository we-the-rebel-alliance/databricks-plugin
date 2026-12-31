# Accounts

The plugin holds the credentials: one OpenCode integration per alias. `default` is `databricks`; another alias `work`
is `databricks-work`. Sign in with `/connect` or `opencode auth login databricks-work`.

With one account, `account` may be omitted. With more than one, a method that takes an account refuses a call without
one (`ACCOUNT_REQUIRED`), and an alias the plugin does not have is `ACCOUNT_UNKNOWN`.

Each alias is one workspace. `probe` answers its owner without reading content, and `accounts_list` lists every configured alias with its integration, mode, non-secret connection details and `active` state without mutating active credentials. Revoking or disconnecting one alias clears only that alias's cached token state and summary without affecting any other alias.

A sign-in the host holds is used while its access token is valid. Once it expires the plugin refuses with
`NEEDS_SIGN_IN` rather than trying to renew a refresh token it does not hold; sign in again from the host that holds it.

The host owns the sign-in form, redirect, listener, sign-in screen and connection state. The plugin opens no listener
and serves no callback page; it returns the authorise URL and a host-driven paste path for the redirect address the
browser shows. At review the form lists the scopes the connection requests; an approval is a receipt, and the host
verifies the selected account, workspace, alias and attempt before it reports the connection as ready. The scopes
Databricks actually grants may be narrower than requested, and `probe` reports the granted scopes, never the requested
ones in their place. Changing an alias's workspace or role makes its stored sign-in unusable until the person signs
in again for that alias. Screen fixtures for the neutral and synthetic alternate-brand pages, and for a receipt that
names another account, are in `fixtures/screens/`.

<!-- generated:accounts -->
Accounts are held by the **integration** mechanism: the plugin holds the credentials.

| Field | Type | Required |
|---|---|---|
| `host` | string | no |
| `mode` | `interactive` \| `pat` \| `m2m` \| `cli` \| `broker` | no |
| `clientId` | string | no |
| `role` | string | no |
| `warehouse` | string | no |
| `catalog` | string | no |
| `schema` | string | no |
| `maxRunSize` | `2X-Small` \| `X-Small` \| `Small` \| `Medium` \| `Large` \| `X-Large` \| `2X-Large` \| `3X-Large` \| `4X-Large` | no |
| `maxSavedReadsPerDay` | integer | no |
| `scopes` | `fine` \| `all-apis` | no |
| `features` | array | no |
| `fence` | object | no |
| `inline` | object | no |
| `tokenEnv` | string | no |
| `credential` | object | no |
| `clientSecretEnv` | string | no |
| `profile` | string | no |
<!-- /generated:accounts -->
