# Configuration

Every option is set under the plugin's `options` in `opencode.json`. `access` sets the generated permission rules:
`all` allows methods by default, `ask-changes` asks for every mutating method and `read-only` denies every mutating
method, while `effect: "deny"` and your own OpenCode rules always apply. `accounts` maps an alias to its workspace
profile.

<!-- generated:configuration -->
| Option | Type | Default | Description |
|---|---|---|---|
| `access` | `all` \| `ask-changes` \| `read-only` | `"all"` | Access level: all allows methods by default, ask-changes asks for mutating methods, read-only denies them; effect deny and user rules always apply. |
| `host` | string | none | The default workspace URL from operator settings, such as https://dbc-1234.cloud.databricks.com. |
| `accounts` | object | none | One profile per account alias; each alias is one Databricks workspace. |
| `allowCustomHost` | boolean | `false` | Allow a workspace host that is not a Databricks domain, such as a private link. |
| `maxStartSize` | `2X-Small` \| `X-Small` \| `Small` \| `Medium` \| `Large` \| `X-Large` \| `2X-Large` \| `3X-Large` \| `4X-Large` | `"Small"` | The largest warehouse databricks.start may start. |
| `maxStartAutoStopMinutes` | integer | `15` | The longest auto-stop databricks.start may accept. |
| `maxRunSize` | `2X-Small` \| `X-Small` \| `Small` \| `Medium` \| `Large` \| `X-Large` \| `2X-Large` \| `3X-Large` \| `4X-Large` | none | The largest warehouse a read may run on. Required before databricks.saved runs. |
| `maxSavedReadsPerDay` | integer | none | Maximum databricks.saved reads per account and UTC day. Required before databricks.saved runs; set 0 to disable. |
| `maxRunSeconds` | integer | `600` | How long a read may keep polling before it is cancelled. |
| `wait` | integer | `50` | Seconds a statement submit waits before it answers running. |
| `budget` | object | none | An optional local daily or per-session start and DBU budget; it is not host spend authority. |
| `usdPerDbu` | object | `{"serverless":0.7,"pro":0.55,"classic":0.22}` | Estimated dollars per DBU, by warehouse kind, for conditional cost bounds; the defaults and configured values have no verified source or date. |
| `maxRows` | integer | `50` | Rows a read returns inline. |
| `maxInlineBytes` | value | `"32KiB"` | Bytes a read returns inline. |
| `maxSaveRows` | integer | `1000000` | Rows databricks.save writes. |
| `maxSaveBytes` | value | `"256MiB"` | Bytes databricks.save writes. |
| `resultsDir` | string | `".databricks/results"` | The only directory databricks.save writes under. |
| `inlinePii` | `warn` \| `save-only` | `"warn"` | How a column tagged as PII is treated inline. |
| `dependencyDepth` | integer | `4` | How deep a view's dependencies are resolved. |
| `runTimeoutSeconds` | integer | `3600` | The timeout for a one-time notebook run. |
| `admin` | object | `{"enabled":true,"requireReason":true}` | Whether admin plans are enabled, and whether they need a reason. |
| `allowUntestedHost` | boolean | `false` | Accepted and has no effect. Other OpenCode releases than 2.6.7 start and report untested status. |
| `oauth` | object | none | Optional redirect and client metadata settings for connected apps. Validated locally and not forwarded as a shared client ID to Databricks workspace OAuth endpoints. |
<!-- /generated:configuration -->

An example with two accounts:

```json
{
  "plugins": [
    {
      "package": "github:we-the-rebel-alliance/databricks-plugin#v0.0.10",
      "options": {
        "access": "ask-changes",
        "accounts": {
          "work": { "host": "https://dbc-1234abcd-5678.cloud.databricks.com", "warehouse": "wh-small", "catalog": "main", "schema": "default" },
          "personal": { "host": "https://dbc-9876fedc-5432.cloud.databricks.com" }
        }
      }
    }
  ]
}
```
