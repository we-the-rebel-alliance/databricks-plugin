// Builds the conformance fixture from synthetic accounts. The provider is not reached: the pages and snapshots are the
// shapes the handlers answer, checked by the same `acceptAnswer` a consumer uses. Run with `node`, then
// `npx plugin-kit record` to redact the personal fields the kit detects.
import { readFileSync, writeFileSync } from "node:fs"
import { createHash, generateKeyPairSync } from "node:crypto"
import { encodeBoundCursor } from "@we-the-rebel-alliance/plugin-contract/cursor"
import { eventsListResult, makeEvent } from "@we-the-rebel-alliance/plugin-contract/events"
import { accountStatuses, statusAnswer } from "@we-the-rebel-alliance/plugin-contract/accounts"
import { signGrant } from "@we-the-rebel-alliance/plugin-contract/grant"
import { manifestHash } from "@we-the-rebel-alliance/plugin-contract/manifest"

const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"))
const manifest = pkg.capabilities
const asOf = "2026-11-20T09:00:00.000Z"
const workOwner = { id: "mailto:ana.silva@example.com", label: "Ana Silva" }
const workHost = "https://dbc-1.cloud.databricks.com"
const workUserId = "42"
const personalOwner = { id: "mailto:ana.silva@personal.example", label: "Ana Silva (personal)" }
const identityHash = (host, ownerId, userId = "") => createHash("sha256").update(JSON.stringify([host, ownerId, userId])).digest("hex").slice(0, 16)

const event = (source, account, external_id, kind, occurred_at, title, labels, url = null, ids = undefined) =>
  makeEvent({
    source,
    account,
    external_id,
    kind,
    ...(ids === undefined ? {} : { ids }),
    occurred_at,
    actors: [{ role: "author", id: account === "work" ? workOwner.id : personalOwner.id, name: account === "work" ? workOwner.label : personalOwner.label }],
    title,
    text: "",
    url,
    labels,
  })

const page = (source, account, owner, events) =>
  eventsListResult(
    { source, account, owner },
    events,
    encodeBoundCursor({ plugin: "databricks", source, account }, { e: 1, l: 1, o: identityHash(workHost, owner.id, workUserId) }),
    false,
    { asOf },
  )

const queryEvent = event(
  "queries",
  "work",
  "query-work-1",
  "x-databricks/query",
  "2026-11-19T10:15:00.000Z",
  "SELECT count(*) FROM main.default.orders",
  ["SELECT", "FINISHED"],
  "https://dbc-1.cloud.databricks.com/sql/history/query-work-1",
  { queryId: "query-work-1", statementId: "query-work-1", warehouseId: "wh-small" },
)
const runEvent = event(
  "runs",
  "work",
  "run-work-1",
  "x-databricks/run",
  "2026-11-19T11:00:00.000Z",
  "Job nightly-refresh run 1 succeeded",
  ["SUCCESS"],
  "https://dbc-1.cloud.databricks.com/jobs/7/runs/101",
  { runId: 101, jobId: 7 },
)

const grantedScopes = ["sql", "unity-catalog", "query-history", "openid", "email", "profile", "offline_access", "jobs"]
const probe = (source, answer) => ({ answer: { ...(source === undefined ? {} : { source }), account: "work", owner: workOwner, scopes: grantedScopes, trust: "untrusted", ...answer } })

const status = statusAnswer({
  manifest,
  version: pkg.version,
  hostVersion: "2.6.7",
  accounts: accountStatuses(
    [
      { alias: "work", profile: {} },
      { alias: "personal", profile: {} },
    ],
    { work: { state: "ready", owner: workOwner }, personal: { state: "ready", owner: personalOwner } },
  ),
  problems: [],
  unguardedAgents: [],
})

/** One action's recorded preview and commit, with the outcome under `output` as the action's schema expects. */
function recorded(id, change, preview, commit) {
  const outcome = { state: commit.state, trust: "untrusted", ...commit.fields }
  return {
    id,
    preview: { answer: { output: { state: "planned", trust: "untrusted", ...preview }, changes: [change], cost: { usd_micros: 0, kind: "bound" }, trust: "untrusted" } },
    commit: { answer: { ...outcome, output: outcome } },
  }
}

const actions = [
  recorded(
    "databricks.write",
    "Add the note column to main.default.orders.",
    { sql: "ALTER TABLE main.default.orders ADD COLUMNS (note STRING)", warehouse: "wh-small" },
    { state: "ok", fields: { statementId: "statement_fixture_write", rowsAffected: 0 } },
  ),
  recorded(
    "databricks.delete",
    "Drop main.default.orders.",
    { sql: "DROP TABLE main.default.orders", warehouse: "wh-small" },
    { state: "ok", fields: { statementId: "statement_fixture_delete" } },
  ),
  recorded(
    "databricks.share",
    "Grant SELECT on main.default.orders to analysts.",
    { sql: "GRANT SELECT ON TABLE main.default.orders TO analysts", warehouse: "wh-small" },
    { state: "ok", fields: { statementId: "statement_fixture_share" } },
  ),
  recorded(
    "databricks.export",
    "Export main.default.orders to a local file.",
    { sql: "SELECT * FROM main.default.orders", warehouse: "wh-small" },
    { state: "ok", fields: { statementId: "statement_fixture_export", rowsAffected: 42 } },
  ),
  recorded(
    "databricks.run",
    "Run job 42.",
    { kind: "job", jobId: 42 },
    { state: "running", fields: { runId: 7 } },
  ),
  recorded(
    "databricks.admin",
    "Set warehouse wh-small to Small.",
    { warehouse: "wh-small", edit: { size: "Small" } },
    { state: "ok", fields: {} },
  ),
  recorded(
    "databricks.save",
    "Write the orders result as csv under the results directory.",
    { kind: "save", format: "csv", path: "results/orders.csv", rows: 1000000, bytes: 268435456 },
    { state: "ok", fields: { path: "results/orders.csv", format: "csv", rows: 42, bytes: 1024 } },
  ),
  recorded(
    "databricks.cancel",
    "Cancel the statement stmt_fixture_1.",
    { kind: "cancel", target: { kind: "statement", id: "stmt_fixture_1", state: "RUNNING", owner: "42" } },
    { state: "ok", fields: { cancelled: "statement stmt_fixture_1" } },
  ),
  recorded(
    "databricks.stop",
    "Stop the warehouse wh-small.",
    { kind: "stop", warehouse: { id: "wh-small", state: "RUNNING", size: "Small", autoStopMinutes: 5 }, stopped: false },
    { state: "ok", fields: { warehouse: "wh-small", stopped: true } },
  ),
  recorded(
    "databricks.start",
    "Start the warehouse wh-small.",
    { kind: "start", wait: 5, warehouse: { id: "wh-small", state: "STOPPED", size: "Small", autoStopMinutes: 5 } },
    { state: "ok", fields: { warehouse: "wh-small", status: "RUNNING" } },
  ),
]


// The grant recording is test data: a fresh host key signs the cases, and only its public key is kept in the fixture.
const hostKeys = generateKeyPairSync("ed25519")
const hostPublicKey = hostKeys.publicKey.export({ type: "spki", format: "pem" }).toString()
const manifestDigest = manifestHash(manifest)
const grantNow = 1_800_000_000
const grantRequest = (audience = pkg.name) => ({
  act: "databricks.write",
  actions: { "databricks.write": "required" },
  audience,
  consumer: "consumer:inbox",
  capability: "databricks.write",
  account: "work",
  scope: {},
  manifest: manifestDigest,
  now: grantNow,
})
const grantToken = (input, overrides = {}) =>
  signGrant({
    key: hostKeys.privateKey,
    kid: "host_2026_12",
    audience: pkg.name,
    consumer: "consumer:inbox",
    capability: "databricks.write",
    account: "work",
    scope: {},
    act: "databricks.write",
    input,
    manifest: manifestDigest,
    iat: grantNow - 5,
    exp: grantNow + 55,
    jti: "databricks_fixture_valid_1",
    cfm: true,
    ...overrides,
  })
const signed = grantToken({ planId: "plan_fixture_1" })
const grants = {
  publicKey: hostPublicKey,
  cases: [
    { name: "valid", token: signed, input: { planId: "plan_fixture_1" }, request: grantRequest(), store: { used: [] }, expect: { ok: true } },
    {
      name: "wrong-audience",
      token: grantToken({ planId: "plan_fixture_1" }, { audience: "@we-the-rebel-alliance/other-plugin", jti: "databricks_fixture_wrong_audience_1" }),
      input: { planId: "plan_fixture_1" },
      request: grantRequest(),
      store: { used: [] },
      expect: { ok: false, code: "GRANT_AUDIENCE_MISMATCH" },
    },
    {
      name: "digest-mismatch",
      token: grantToken({ planId: "plan_fixture_1" }, { jti: "databricks_fixture_digest_1" }),
      input: { planId: "plan_fixture_2" },
      request: grantRequest(),
      store: { used: [] },
      expect: { ok: false, code: "GRANT_DIGEST_MISMATCH" },
    },
    {
      name: "expired",
      token: grantToken({ planId: "plan_fixture_1" }, { iat: grantNow - 120, exp: grantNow - 60, jti: "databricks_fixture_expired_1" }),
      input: { planId: "plan_fixture_1" },
      request: grantRequest(),
      store: { used: [] },
      expect: { ok: false, code: "GRANT_EXPIRED" },
    },
    {
      name: "replayed",
      token: signed,
      input: { planId: "plan_fixture_1" },
      request: grantRequest(),
      store: { used: ["databricks_fixture_valid_1"] },
      expect: { ok: false, code: "GRANT_REPLAYED" },
    },
  ],
}

const fixture = {
  $comment: "Recorded from two synthetic accounts; the provider is not reached. The pages and snapshots are the shapes the handlers answer.",
  plugin: pkg.name,
  namespace: manifest.plugin.summary,
  accounts: {
    real: true,
    aliases: ["work", "personal"],
    required: { method: "catalog", code: "ACCOUNT_REQUIRED" },
    unknown: { method: "catalog", account: "nobodyhere", code: "ACCOUNT_UNKNOWN" },
    cursors: [{ method: "events_list", account: "work", other: "personal", code: "CURSOR_INVALID" }],
    ownerSwap: {
      method: "events_list",
      account: "work",
      previousOwner: "databricks:42",
      nextOwner: "databricks:99",
      code: "CURSOR_INVALID",
    },
    isolation: {
      method: "events_list",
      first: "work",
      second: "personal",
      isolated: true,
    },
  },
  sources: {
    "databricks.queries": {
      cases: [{ name: "the work account's own statements", input: { source: "queries", account: "work" }, expect: "page", answer: page("queries", "work", workOwner, [queryEvent]) }],
      probe: probe("queries"),
    },
    "databricks.runs": {
      cases: [{ name: "the work account's finished runs", input: { source: "runs", account: "work" }, expect: "page", answer: page("runs", "work", workOwner, [runEvent]) }],
      probe: probe("runs"),
    },
    "databricks.saved": {
      snapshot: {
        answer: {
          data: { columns: [{ key: "name", label: "name" }, { key: "count", label: "count" }], rows: [{ name: "orders", count: 42 }] },
          asOf,
          cost: { units: [{ per: "dbu", count: 1 }], usd_micros: 1250000 },
          trust: "untrusted",
        },
      },
      probe: probe(undefined),
      suggest: {
        answer: {
          options: [{ id: `query-1#${"0".repeat(64)}`, label: "Orders per day" }],
        },
      },
    },
    "databricks.warehouses": {
      snapshot: {
        answer: {
          data: {
            columns: [
              { key: "id", label: "id" },
              { key: "name", label: "name" },
              { key: "state", label: "state" },
              { key: "size", label: "size" },
              { key: "type", label: "type" },
              { key: "autoStopMinutes", label: "autoStopMinutes" },
              { key: "usdPerHour", label: "usdPerHour" },
              { key: "mayStart", label: "mayStart" },
            ],
            rows: [{ id: "wh-small", name: "Small warehouse", state: "RUNNING", size: "Small", type: "serverless", autoStopMinutes: 5, usdPerHour: 0.7, mayStart: true }],
          },
          asOf,
          trust: "untrusted",
        },
      },
      probe: probe("warehouses"),
    },
    "databricks.jobs": {
      snapshot: {
        answer: {
          data: {
            columns: [
              { key: "id", label: "id" },
              { key: "name", label: "name" },
              { key: "creator", label: "creator" },
              { key: "lastRunState", label: "lastRunState" },
            ],
            rows: [{ id: 7, name: "nightly-refresh", creator: "Ana Silva", lastRunState: "SUCCESS" }],
          },
          asOf,
          trust: "untrusted",
        },
      },
      probe: probe("jobs"),
    },
    "databricks.catalogs": {
      snapshot: {
        answer: {
          data: {
            columns: [
              { key: "name", label: "name" },
              { key: "comment", label: "comment" },
              { key: "owner", label: "owner" },
            ],
            rows: [{ name: "main", comment: "Main catalog", owner: "Ana Silva" }],
          },
          asOf,
          trust: "untrusted",
        },
      },
      probe: probe("catalogs"),
    },
  },
  actions,
  grants,
  events: { emitted: ["changed"], status },
  rpc: {
    inputs: {
      accounts_add: {
        alias: "a0123456789ab",
        profile: {},
        label: "Dynamic workspace",
      },
      accounts_remove: {
        alias: "a0123456789ab",
      },
      /** Every plan's input, so T1 can prove a commit refuses an allow rule with no planId and accepts one it minted. */
      plan_write: { sql: "CREATE TABLE main.default.orders (id INT)", warehouse: "wh-small" },
      plan_delete: { sql: "DROP TABLE main.default.orders", warehouse: "wh-small" },
      plan_share: { sql: "GRANT SELECT ON TABLE main.default.orders TO analysts", warehouse: "wh-small" },
      plan_export: { sql: "SELECT * FROM main.default.orders", warehouse: "wh-small" },
      plan_run: { job: { jobId: 42 } },
      plan_admin: { warehouse: { id: "wh-small", edit: { size: "Small" } }, reason: "Resize for the nightly load." },
      plan_save: { sql: "SELECT 1", warehouse: "wh-small" },
      plan_cancel: { statementId: "stmt_fixture_1" },
      plan_stop: { warehouse: "wh-small" },
      plan_start: { warehouse: "wh-small" },
      save: { planId: "plan_fixture_save" },
      cancel: { planId: "plan_fixture_cancel" },
      stop: { planId: "plan_fixture_stop" },
      start: { planId: "plan_fixture_start" },
    },
    calls: ["write", "delete", "share", "export", "run", "admin", "save", "cancel", "stop", "start", "accounts_add", "accounts_remove"].map((method) => ({
      method,
      ask: "denied",
      expect: { code: "PERMISSION_DENIED" },
    })),
  },
}

writeFileSync(new URL("../../fixtures/conformance.json", import.meta.url), JSON.stringify(fixture, null, 2) + "\n")
console.log("wrote fixtures/conformance.json")
