// Builds the conformance fixture from synthetic accounts. The provider is not reached: the pages and snapshots are the
// shapes the handlers answer, checked by the same `acceptAnswer` a consumer uses. Run with `node`, then
// `npx plugin-kit record` to redact the personal fields the kit detects.
import { readFileSync, writeFileSync } from "node:fs"
import { generateKeyPairSync } from "node:crypto"
import { encodeBoundCursor } from "@we-the-rebel-alliance/plugin-contract/cursor"
import { eventsListResult, makeEvent } from "@we-the-rebel-alliance/plugin-contract/events"
import { accountStatuses, statusAnswer } from "@we-the-rebel-alliance/plugin-contract/accounts"
import { signGrant } from "@we-the-rebel-alliance/plugin-contract/grant"
import { manifestHash } from "@we-the-rebel-alliance/plugin-contract/manifest"

const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"))
const manifest = pkg.capabilities
const asOf = "2026-11-20T09:00:00.000Z"
const workOwner = { id: "mailto:ana.silva@example.com", label: "Ana Silva" }
const personalOwner = { id: "mailto:ana.silva@personal.example", label: "Ana Silva (personal)" }

const event = (source, account, external_id, kind, occurred_at, title, labels) =>
  makeEvent({
    source,
    account,
    external_id,
    kind,
    occurred_at,
    actors: [{ role: "author", id: account === "work" ? workOwner.id : personalOwner.id, name: account === "work" ? workOwner.label : personalOwner.label }],
    title,
    text: "",
    labels,
  })

const page = (source, account, owner, events) =>
  eventsListResult(
    { source, account, owner },
    events,
    encodeBoundCursor({ plugin: "databricks", source, account }, { e: 1, l: 1 }),
    false,
    { asOf },
  )

const queryEvent = event("queries", "work", "query-work-1", "x-databricks/query", "2026-11-19T10:15:00.000Z", "SELECT count(*) FROM main.default.orders", ["SELECT", "FINISHED"])
const runEvent = event("runs", "work", "run-work-1", "x-databricks/run", "2026-11-19T11:00:00.000Z", "Job nightly-refresh run 1 succeeded", ["SUCCESS"])

const probe = (source, answer) => ({ answer: { ...(source === undefined ? {} : { source }), account: "work", owner: workOwner, trust: "untrusted", ...answer } })

const status = statusAnswer({
  manifest,
  version: pkg.version,
  hostVersion: "2.4.1",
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

const actions = [
  {
    id: "databricks.write",
    preview: {
      answer: {
        output: { sql: "ALTER TABLE main.default.orders ADD COLUMNS (note STRING)", warehouse: "wh-small" },
        changes: ["Add the note column to main.default.orders."],
        trust: "untrusted",
      },
    },
    commit: { answer: { state: "ok", trust: "untrusted", statementId: "statement_fixture_write", rowsAffected: 0 } },
  },
  {
    id: "databricks.delete",
    preview: {
      answer: {
        output: { sql: "DROP TABLE main.default.orders", warehouse: "wh-small" },
        changes: ["Drop main.default.orders."],
        trust: "untrusted",
      },
    },
    commit: { answer: { state: "ok", trust: "untrusted", statementId: "statement_fixture_delete" } },
  },
  {
    id: "databricks.share",
    preview: {
      answer: {
        output: { sql: "GRANT SELECT ON TABLE main.default.orders TO analysts", warehouse: "wh-small" },
        changes: ["Grant SELECT on main.default.orders to analysts."],
        trust: "untrusted",
      },
    },
    commit: { answer: { state: "ok", trust: "untrusted", statementId: "statement_fixture_share" } },
  },
  {
    id: "databricks.export",
    preview: {
      answer: {
        output: { sql: "SELECT * FROM main.default.orders", warehouse: "wh-small" },
        changes: ["Export main.default.orders to a local file."],
        trust: "untrusted",
      },
    },
    commit: { answer: { state: "ok", trust: "untrusted", statementId: "statement_fixture_export", rowsAffected: 42 } },
  },
  {
    id: "databricks.run",
    preview: {
      answer: {
        output: { kind: "job", jobId: 42 },
        changes: ["Run job 42."],
        trust: "untrusted",
      },
    },
    commit: { answer: { state: "running", trust: "untrusted", runId: 7 } },
  },
  {
    id: "databricks.admin",
    preview: {
      answer: {
        output: { warehouse: "wh-small", edit: { size: "Small" } },
        changes: ["Set warehouse wh-small to Small."],
        trust: "untrusted",
      },
    },
    commit: { answer: { state: "ok", trust: "untrusted" } },
  },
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
    real: false,
    aliases: ["work", "personal"],
    required: { method: "catalog", code: "ACCOUNT_REQUIRED" },
    unknown: { method: "catalog", account: "nobodyhere", code: "ACCOUNT_UNKNOWN" },
    cursors: [{ method: "events_list", account: "work", other: "personal", code: "CURSOR_INVALID" }],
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
          cost: { units: [{ per: "statement", count: 1 }] },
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
  },
  actions,
  grants,
  events: { emitted: ["changed"], status },
  rpc: {
    inputs: {
      save: { sql: "SELECT 1" },
      start: { warehouse: "wh-small" },
      stop: { warehouse: "wh-small" },
    },
  },
}

writeFileSync(new URL("../../fixtures/conformance.json", import.meta.url), JSON.stringify(fixture, null, 2) + "\n")
console.log("wrote fixtures/conformance.json")
