/**
 * The handler schemas: every method's input and output shape, and the shapes they share. Every result has `state`, and
 * on failure `error` (a code from src/domain/errors.ts), `message`
 * and `next` built only from the plugin's own words and validated identifiers; Databricks' text is only in
 * `providerError`. Every success answer has `trust: "untrusted"`; an error or refusal is not a success answer.
 */
import * as z from "zod"
import { CODES, WARNINGS } from "../domain/errors.js"
import type { MethodName } from "../methods.js"
import { AddedAccountSchema } from "../options.js"

// ── shared ───────────────────────────────────────────────────────────────

export const AccountInput = z.string().min(1).max(32).regex(/^[a-z][a-z0-9]{0,31}$/u, "an account alias: lower-case letters and digits, starting with a letter").optional()

/** A warehouse id: hex, as Databricks issues them. */
export const WarehouseId = z.string().min(1).max(64).regex(/^[A-Za-z0-9-]+$/, "a warehouse id")

/** `catalog.schema.table`, each part a Unity Catalog name. */
export const FullName = z.string().min(5).max(767)

export const ResultState = z.enum(["ok", "running", "planned", "refused", "failed", "cancelled"])

export const ProviderErrorSchema = z.object({
  errorCode: z.string().optional(),
  sqlState: z.string().optional(),
  message: z.string().optional(),
  trust: z.literal("untrusted"),
})

const codes = CODES as [string, ...string[]]
const warningCodes = Object.keys(WARNINGS) as [string, ...string[]]

export const Warning = z.object({ code: z.enum(warningCodes), message: z.string() })

/** What every result carries. */
export const Base = {
  state: ResultState,
  error: z.enum(codes).optional(),
  message: z.string().optional(),
  next: z.string().optional(),
  warnings: z.array(Warning).optional(),
  providerError: ProviderErrorSchema.optional(),
  /** RATE_LIMITED: the seconds to wait before the same call. */
  retryAfterSec: z.number().min(0).optional(),
}

/** On every success answer. An error or refusal result is not a success answer and carries no trust marker. */
export const Untrusted = { trust: z.literal("untrusted") }

/** How a call is billed (design §4): control-plane REST, a running warehouse, or outside the warehouse. */


/**
 * Which guarantee holds for reads (design §3.4, §5.6): the person's identity, a service principal, or a role requested
 * at sign-in. A role is assumed at sign-in; plugin-contract v0 carries no separate role certification, so there is no
 * `"role"` value to earn.
 */
export const Enforcement = z.enum(["role-requested", "identity", "service-principal"])
export type EnforcementKind = z.output<typeof Enforcement>

export const WarehouseState = z.enum(["STARTING", "RUNNING", "STOPPING", "STOPPED", "DELETING", "DELETED"])
export const WarehouseType = z.enum(["serverless", "pro", "classic"])
export const WarehouseSize = z.enum(["2X-Small", "X-Small", "Small", "Medium", "Large", "X-Large", "2X-Large", "3X-Large", "4X-Large"])

/** A named, typed statement parameter (`:name`); positional markers are refused (design §5.1). */
export const Param = z.object({
  name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/),
  /** `null` is SQL NULL: sent without `value`, which the Statement Execution API reads as NULL. */
  value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
  type: z.string().max(64).optional(),
})

export const Column = z.object({ name: z.string(), type: z.string(), nullable: z.boolean().optional(), comment: z.string().optional(), mask: z.string().optional() })

/** What a statement used of the warehouse, with configured estimate rates in whole USD microdollars. */
export const WarehouseUse = z.object({
  id: WarehouseId,
  name: z.string().optional(),
  kind: z.string().optional(),
  dbuPerHour: z.number().optional(),
  usdPerHourMicros: z.number().int().min(0).optional(),
  usdPerHour: z.number().optional(),
})

export const Truncation = z.object({ rows: z.boolean().optional(), cells: z.boolean().optional(), bytes: z.boolean().optional() })

const SqlText = z.string().min(1).max(1024 * 1024)
const Wait = z.number().int().min(0).max(600)

// ── inputs ───────────────────────────────────────────────────────────────

/** One plan input for every class; each class's plan method refuses a change of another class. */
const PlanInput = z.strictObject({
  account: AccountInput,
  sql: SqlText.optional(),
  job: z.strictObject({ jobId: z.number().int(), params: z.record(z.string(), z.string()).optional() }).optional(),
  notebook: z.strictObject({ path: z.string().min(1).max(4096), params: z.record(z.string(), z.string()).optional() }).optional(),
  warehouse: z.union([WarehouseId, z.strictObject({ id: WarehouseId, edit: z.strictObject({ size: WarehouseSize.optional(), autoStopMinutes: z.number().int().min(0).max(10080).optional(), minClusters: z.number().int().min(1).optional(), maxClusters: z.number().int().min(1).optional(), statementTimeoutSeconds: z.number().int().min(0).optional() }) })]).optional(),
  params: z.array(Param).optional(),
  catalog: z.string().max(255).optional(),
  schema: z.string().max(255).optional(),
  reason: z.string().max(2000).optional(),
})

/** The only input a commit takes: the planId its preview answered. */
const CommitInput = z.strictObject({ planId: z.string().min(1).max(128) })

export const Inputs = {
  status: z.strictObject({ account: AccountInput }),
  accounts_list: z.strictObject({}),
  accounts_add: z.strictObject({
    alias: z.string().regex(/^[a-z][a-z0-9]{0,31}$/u).optional(),
    profile: AddedAccountSchema.optional(),
    label: z.string().min(1).max(160).optional(),
    ownerId: z.string().min(1).max(320).optional(),
  }),
  accounts_remove: z.strictObject({
    alias: z.string().regex(/^[a-z][a-z0-9]{0,31}$/u),
  }),
  catalog: z.strictObject({
    account: AccountInput,
    catalog: z.string().max(255).optional(),
    schema: z.string().max(255).optional(),
    filter: z.string().max(255).optional(),
    limit: z.number().int().min(1).max(1000).optional(),
    pageToken: z.string().max(4096).optional(),
  }),
  table: z.strictObject({
    account: AccountInput,
    name: FullName,
    sample: z.number().int().min(1).max(20).optional(),
    lineage: z.boolean().optional(),
    warehouse: WarehouseId.optional(),
  }),
  warehouses: z.strictObject({ account: AccountInput }),
  explain: z.strictObject({ account: AccountInput, sql: SqlText, params: z.array(Param).optional(), extended: z.boolean().optional(), warehouse: WarehouseId.optional(), catalog: z.string().optional(), schema: z.string().optional() }),
  query: z.strictObject({
    account: AccountInput,
    sql: SqlText,
    params: z.array(Param).optional(),
    warehouse: WarehouseId.optional(),
    catalog: z.string().max(255).optional(),
    schema: z.string().max(255).optional(),
    maxRows: z.number().int().min(1).max(500).optional(),
    wait: Wait.optional(),
  }),
  statement: z.strictObject({ account: AccountInput, statementId: z.string().min(1).max(128), chunk: z.number().int().min(0).optional(), wait: Wait.optional() }),
  history: z.strictObject({ account: AccountInput, since: z.string().max(40).optional(), status: z.enum(["QUEUED", "RUNNING", "FINISHED", "FAILED", "CANCELED"]).optional(), limit: z.number().int().min(1).max(100).optional() }),
  profile: z.strictObject({
    account: AccountInput,
    table: FullName.optional(),
    sql: SqlText.optional(),
    columns: z.array(z.string().max(255)).min(1).max(50),
    samplePercent: z.number().min(0.01).max(100).optional(),
    warehouse: WarehouseId.optional(),
  }),
  jobs: z.strictObject({ account: AccountInput, jobId: z.number().int().optional(), runId: z.number().int().optional(), output: z.boolean().optional(), limit: z.number().int().min(1).max(100).optional(), pageToken: z.string().max(4096).optional() }),
  workspace: z.strictObject({ account: AccountInput, path: z.string().min(1).max(4096), export: z.boolean().optional() }),
  plan_write: PlanInput,
  plan_delete: PlanInput,
  plan_share: PlanInput,
  plan_export: PlanInput,
  plan_run: PlanInput,
  plan_admin: PlanInput,
  /** A control plan names one object this account already owns; its commit takes only the planId. */
  plan_save: z.strictObject({
    account: AccountInput,
    sql: SqlText,
    params: z.array(Param).optional(),
    format: z.enum(["csv", "jsonl", "parquet", "arrow"]).optional(),
    /** An empty path is refused: a save with no name would preview `pending.<format>` and write `<statementId>.<format>`. */
    path: z.string().min(1).max(4096).optional(),
    overwrite: z.boolean().optional(),
    warehouse: WarehouseId.optional(),
    catalog: z.string().max(255).optional(),
    schema: z.string().max(255).optional(),
  }),
  plan_cancel: z.strictObject({ account: AccountInput, statementId: z.string().min(1).max(128).optional(), runId: z.number().int().optional() }),
  plan_stop: z.strictObject({ account: AccountInput, warehouse: WarehouseId }),
  plan_start: z.strictObject({ account: AccountInput, warehouse: WarehouseId, wait: Wait.optional() }),
  events_list: z.strictObject({
    account: AccountInput,
    /** The contract makes `source` optional and accepts a date-only `since`; the handler defaults to queries. */
    source: z.string().max(64).optional(),
    cursor: z.string().max(65536).optional(),
    since: z.string().optional(),
    limit: z.number().int().min(1).max(500).optional(),
    scope: z.record(z.string(), z.array(z.string())).optional(),
  }),
  saved_read: z.strictObject({
    account: AccountInput,
    /** The confirmed binding, with exactly one `id#sha256` in `queries`. No caller query or hash override exists. */
    scope: z.record(z.string(), z.array(z.string())).optional(),
  }),
  save: CommitInput,
  write: CommitInput,
  delete: CommitInput,
  share: CommitInput,
  export: CommitInput,
  run: CommitInput,
  admin: CommitInput,
  cancel: CommitInput,
  stop: CommitInput,
  start: CommitInput,
  probe: z.strictObject({ account: AccountInput, source: z.string().max(64).optional() }),
  saved_list: z.strictObject({ account: AccountInput, source: z.string().max(64).optional() }),
  warehouses_read: z.strictObject({ account: AccountInput, source: z.string().max(64).optional() }),
  jobs_read: z.strictObject({ account: AccountInput, source: z.string().max(64).optional() }),
  catalogs_read: z.strictObject({ account: AccountInput, source: z.string().max(64).optional() }),
} as const satisfies Record<MethodName, z.ZodType>

// ── outputs ──────────────────────────────────────────────────────────────

/** The plan handler's private answer; the register publishes its preview fields and mints the planId. */
const PlanOutput = z.object({
  ...Base,
  method: z.string().optional(),
  output: z.unknown().optional(),
  /** The contract's confirmation limits (§8): 20 lines, each 500 characters at most. */
  changes: z.array(z.string().min(1).max(500)).max(20).optional(),
  cost: z.unknown().optional(),
  trust: z.literal("untrusted"),
  plan: z.unknown().optional(),
})

/** The source contract's `table` snapshot for a free control-plane list read. */
const SnapshotOutput = z.object({
  data: z.object({
    columns: z.array(z.object({ key: z.string(), label: z.string() })).max(8),
    rows: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))).max(100),
    truncated: z.boolean().optional(),
  }),
  asOf: z.string(),
  cost: z
    .object({
      units: z.array(z.object({ per: z.string(), count: z.number().int().min(0) })).optional(),
      usd: z.number().min(0).optional(),
      usd_micros: z.number().int().min(0).optional(),
    })
    .optional(),
  trust: z.literal("untrusted"),
})

export const Outputs = {
  // `status` and `saved_list` use the contract's closed STATUS_SCHEMA and LIST_OPTIONS_SCHEMA in handlers/index.ts;
  // these entries only complete the method table.
  status: z.unknown(),
  accounts_list: z.strictObject({
    accounts: z.array(
      z.strictObject({
        account: z.string().min(1),
        integration: z.string().min(1),
        mode: z.enum(["interactive", "pat", "m2m", "cli", "broker"]),
        host: z.string().min(1).optional(),
        credentialID: z.string().min(1).optional(),
        label: z.string().min(1).optional(),
        active: z.boolean(),
      }),
    ),
    ...Untrusted,
  }),
  accounts_add: z.strictObject({
    alias: z.string().min(1),
    name: z.string().min(1),
    addedAt: z.string().min(1),
    label: z.string().min(1).optional(),
    ownerId: z.string().min(1).optional(),
    problems: z.array(z.string()),
  }),
  accounts_remove: z.strictObject({
    alias: z.string().min(1),
    name: z.string().min(1),
    removed: z.literal(true),
    problems: z.array(z.string()),
  }),
  catalog: z.object({
    ...Base,
    ...Untrusted,
    level: z.enum(["catalogs", "schemas", "objects"]),
    items: z.array(z.object({ name: z.string(), kind: z.string(), comment: z.string().optional(), owner: z.string().optional(), format: z.string().optional(), updatedAt: z.string().optional() })),
    nextPageToken: z.string().optional(),
  }),
  table: z.object({
    ...Base,
    ...Untrusted,
    name: z.string(),
    tableType: z.string().optional(),
    format: z.string().optional(),
    comment: z.string().optional(),
    owner: z.string().optional(),
    columns: z.array(Column),
    partitionColumns: z.array(z.string()).optional(),
    rowFilter: z.string().optional(),
    viewDefinition: z.string().optional(),
    viewDependencies: z.array(z.object({ kind: z.string(), name: z.string() })).optional(),
    updatedAt: z.string().optional(),
    sample: z.object({ columns: z.array(z.string()), rows: z.array(z.array(z.unknown())) }).optional(),
    lineage: z.array(z.object({ source: z.string(), target: z.string(), at: z.string().optional() })).optional(),
    warehouse: WarehouseUse.optional(),
  }),
  warehouses: z.object({
    ...Base,
    ...Untrusted,
    items: z.array(z.object({
      id: WarehouseId,
      name: z.string(),
      type: WarehouseType,
      size: z.string(),
      state: WarehouseState,
      autoStopMinutes: z.number().optional(),
      minClusters: z.number().optional(),
      maxClusters: z.number().optional(),
      statementTimeoutSeconds: z.number().optional(),
      dbuPerHour: z.number().optional(),
      usdPerHourMicros: z.number().int().min(0).optional(),
      usdPerHour: z.number().optional(),
      mayStart: z.boolean(),
      whyNot: z.string().optional(),
    })),
  }),
  explain: z.object({ ...Base, ...Untrusted, sent: z.string().optional(), operators: z.array(z.string()).optional(), tables: z.array(z.string()).optional(), warehouse: WarehouseUse.optional() }),
  query: z.object({
    ...Base,
    ...Untrusted,
    enforcement: Enforcement.optional(),
    columns: z.array(z.object({ name: z.string(), type: z.string() })).optional(),
    rows: z.array(z.array(z.unknown())).optional(),
    returned: z.number().optional(),
    totalRows: z.number().optional(),
    truncated: Truncation.optional(),
    statementId: z.string().optional(),
    url: z.string().optional(),
    warehouse: WarehouseUse.optional(),
    durationMs: z.number().optional(),
  }),
  statement: z.object({ ...Base, ...Untrusted, statementId: z.string(), url: z.string().optional(), status: z.enum(["PENDING", "RUNNING", "SUCCEEDED", "FAILED", "CANCELED", "CLOSED"]).optional(), columns: z.array(z.object({ name: z.string(), type: z.string() })).optional(), rows: z.array(z.array(z.unknown())).optional(), chunk: z.number().optional(), nextChunk: z.number().optional() }),
  history: z.object({ ...Base, ...Untrusted, items: z.array(z.object({ id: z.string(), status: z.string(), statementType: z.string().optional(), warehouse: z.string().optional(), durationMs: z.number().optional(), rows: z.number().optional(), readBytes: z.number().optional(), tags: z.record(z.string(), z.string()).optional(), sql: z.string().optional() })) }),
  profile: z.object({ ...Base, ...Untrusted, rows: z.number().optional(), columns: z.array(z.object({ name: z.string(), nulls: z.number().optional(), distinct: z.number().optional(), min: z.unknown().optional(), max: z.unknown().optional(), percentiles: z.array(z.unknown()).optional(), top: z.array(z.object({ value: z.unknown(), count: z.number() })).optional() })).optional(), statementId: z.string().optional(), warehouse: WarehouseUse.optional() }),
  jobs: z.object({ ...Base, ...Untrusted, jobs: z.array(z.object({ id: z.number(), name: z.string(), creator: z.string().optional(), schedule: z.string().optional(), lastRunState: z.string().optional() })).optional(), runs: z.array(z.object({ id: z.number(), url: z.string().optional(), state: z.string(), startedAt: z.string().optional(), durationMs: z.number().optional() })).optional(), run: z.object({ id: z.number(), url: z.string().optional(), tasks: z.array(z.object({ key: z.string(), state: z.string(), durationMs: z.number().optional(), error: z.string().optional() })), output: z.string().optional() }).optional(), nextPageToken: z.string().optional() }),
  workspace: z.object({ ...Base, ...Untrusted, items: z.array(z.object({ path: z.string(), kind: z.string(), size: z.number().optional(), modifiedAt: z.string().optional() })).optional(), source: z.string().optional(), cut: z.boolean().optional() }),
  plan_write: PlanOutput,
  plan_delete: PlanOutput,
  plan_share: PlanOutput,
  plan_export: PlanOutput,
  plan_run: PlanOutput,
  plan_admin: PlanOutput,
  plan_save: PlanOutput,
  plan_cancel: PlanOutput,
  plan_stop: PlanOutput,
  plan_start: PlanOutput,
  /** The source contract's events page, as the RPC method answers it (review of #8: the widened output). */
  events_list: z.object({
    ...Base,
    ...Untrusted,
    source: z.enum(["queries", "runs"]).optional(),
    account: z.string().optional(),
    owner: z.object({ id: z.string(), label: z.string() }).optional(),
    events: z.array(z.unknown()),
    cursor: z.string().optional(),
    more: z.boolean().optional(),
    scope: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional(),
    gap: z.object({ reason: z.enum(["window-truncated", "expired"]), since: z.string() }).optional(),
    failed: z.array(z.unknown()).optional(),
    refused: z.array(z.unknown()).optional(),
    plugin: z.string().optional(),
  }),
  saved_read: SnapshotOutput,
  warehouses_read: SnapshotOutput,
  jobs_read: SnapshotOutput,
  catalogs_read: SnapshotOutput,
  save: z.object({ ...Base, ...Untrusted, output: z.unknown().optional(), path: z.string().optional(), format: z.enum(["csv", "jsonl", "parquet", "arrow"]).optional(), rows: z.number().optional(), bytes: z.number().optional(), sha256: z.string().optional(), statementId: z.string().optional(), warehouse: WarehouseUse.optional(), charts: z.object({ path: z.string(), format: z.string(), rows: z.number(), fitsCharts: z.boolean() }).optional() }),
  write: z.object({ ...Base, ...Untrusted, output: z.unknown().optional(), statementId: z.string().optional(), url: z.string().optional(), rowsAffected: z.number().optional(), durationMs: z.number().optional(), warehouse: WarehouseUse.optional() }),
  delete: z.object({ ...Base, ...Untrusted, output: z.unknown().optional(), statementId: z.string().optional(), url: z.string().optional(), rowsAffected: z.number().optional(), durationMs: z.number().optional(), warehouse: WarehouseUse.optional() }),
  share: z.object({ ...Base, ...Untrusted, output: z.unknown().optional(), statementId: z.string().optional(), url: z.string().optional(), rowsAffected: z.number().optional(), durationMs: z.number().optional(), warehouse: WarehouseUse.optional() }),
  export: z.object({ ...Base, ...Untrusted, output: z.unknown().optional(), statementId: z.string().optional(), url: z.string().optional(), rowsAffected: z.number().optional(), durationMs: z.number().optional(), warehouse: WarehouseUse.optional() }),
  run: z.object({ ...Base, ...Untrusted, output: z.unknown().optional(), statementId: z.string().optional(), url: z.string().optional(), runId: z.number().optional(), rowsAffected: z.number().optional(), durationMs: z.number().optional(), warehouse: WarehouseUse.optional() }),
  admin: z.object({ ...Base, ...Untrusted, output: z.unknown().optional(), statementId: z.string().optional(), url: z.string().optional(), rowsAffected: z.number().optional(), durationMs: z.number().optional(), warehouse: WarehouseUse.optional() }),
  cancel: z.object({ ...Base, ...Untrusted, output: z.unknown().optional(), cancelled: z.string().optional() }),
  stop: z.object({ ...Base, ...Untrusted, output: z.unknown().optional(), warehouse: WarehouseId.optional(), stopped: z.boolean().optional() }),
  start: z.object({
    ...Base,
    ...Untrusted,
    output: z.unknown().optional(),
    warehouse: WarehouseId.optional(),
    status: z.string().optional(),
    kind: z.string().optional(),
    wait: z.number().optional(),
    dbuPerHour: z.number().optional(),
    usdPerHour: z.number().optional(),
    usdPerHourMicros: z.number().int().min(0).optional(),
  }),
  probe: z.object({ account: z.string(), owner: z.object({ id: z.string(), label: z.string() }), scopes: z.array(z.string()).optional(), trust: z.literal("untrusted") }),
  saved_list: z.unknown(),
} as const satisfies Record<MethodName, z.ZodType>

export type Input<T extends MethodName> = z.output<(typeof Inputs)[T]>

/** The §5.6 write disclosure and the masks-and-filters disclosure (review round 3, LOW 1), from src/disclosures.ts. */
export { POLICY_DISCLOSURE, WRITE_DISCLOSURE } from "../disclosures.js"
