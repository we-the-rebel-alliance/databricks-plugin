/**
 * The programmatic Databricks synthetic provider fixture for plugin-contract conformance and focused offline tests.
 *
 * The fixture is built with the public `syntheticProviderFixture(...)` surface. Its mutable JSON state models two
 * synthetic Databricks workspaces, `work` and `personal`, with SQL warehouses, Query History, job runs, Unity Catalog,
 * saved queries, workspace objects, grants and saved result metadata. The transport adapter validates the exact
 * workspace host, synthetic bearer token, active alias, route, query parameters and JSON payload before dispatch,
 * preserves the caller's values, mutates only the addressed workspace and records one exact effect only when the
 * mutation changed that workspace. Expected effects are authored independently below: the adapter never reads the
 * expected table, and every target is derived from the actual request arguments, state and destination.
 *
 * `createFixture(factory = syntheticProviderFixture)` builds the exact fixture through whichever matching public
 * factory the caller injects, so a separate `runConformance` and this fixture share the kit's trusted identity. The
 * immutable reference for identity, accounts, state, inputs, expected effects and representative responses is captured
 * before a supplied factory is invoked and the factory's result is compared with it. Newer-kit opt-in `options` and
 * controlled `mcpStatus` fields are passed through only when supplied; no authority options are added by default.
 *
 * Pinned contract v0.8.3 has no model-free activation, no host-local account storage observation and no local-file byte
 * observation, so this file does not run `runConformance`, `plugin-kit check`, `t1` or the generic worker. The direct
 * fixture tests and the packed OpenCode 2.6.7 host tests exercise actual callbacks, attempts, effects, complete state,
 * refusal and approval, replay, account storage, source cursors and file bytes without claiming a generic conformance
 * run or a release qualification.
 */
import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import {
  isTrustedSyntheticFixture,
  type SyntheticAccountSpec,
  type SyntheticAsk,
  type SyntheticAskDecision,
  type SyntheticEffectInput,
  type SyntheticExpectedEffect,
  type SyntheticFetchRequest,
  type SyntheticFetchResponse,
  type SyntheticProviderContext,
  type SyntheticProviderFixture,
  type SyntheticProviderFixtureSpec,
  syntheticProviderFixture,
} from "@we-the-rebel-alliance/plugin-contract/conformance"
import { manifest } from "../../src/manifest.js"

/** The plugin's manifest name. */
export const DATABRICKS_PLUGIN_NAME = manifest.plugin.name
/** The two synthetic aliases every fixture path uses. */
export const DATABRICKS_FIXTURE_ALIASES = ["work", "personal"] as const
export type DatabricksFixtureAlias = (typeof DATABRICKS_FIXTURE_ALIASES)[number]

export const DATABRICKS_WORK_HOST = "https://dbc-work.cloud.databricks.com"
export const DATABRICKS_PERSONAL_HOST = "https://dbc-personal.cloud.databricks.com"
export const DATABRICKS_WORK_CREDENTIAL = "synthetic-databricks-work"
export const DATABRICKS_PERSONAL_CREDENTIAL = "synthetic-databricks-personal"
export const DATABRICKS_WORK_TOKEN_ENV = "DATABRICKS_SYNTHETIC_WORK_AUTH"
export const DATABRICKS_PERSONAL_TOKEN_ENV = "DATABRICKS_SYNTHETIC_PERSONAL_AUTH"
export const DATABRICKS_SAVED_QUERY_SQL = "SELECT * FROM main.default.orders"
export const DATABRICKS_SAVED_QUERY_BINDING = `q-saved#${createHash("sha256").update(DATABRICKS_SAVED_QUERY_SQL).digest("hex")}`

/** Fixed minute anchor for the initial synthetic state, captured once per module instance. */
export const DATABRICKS_FIXTURE_BASE_NOW = Math.floor(Date.now() / 60_000) * 60_000

export const DATABRICKS_COMMIT_METHODS = ["write", "delete", "share", "export", "run", "admin", "save", "cancel", "stop", "start"] as const
export type DatabricksCommitMethod = (typeof DATABRICKS_COMMIT_METHODS)[number]

const MINUTE = 60_000
const HOUR = 60 * MINUTE

export const DATABRICKS_ACTION_SQL = {
  write: "CREATE TABLE main.default.new_orders (id INT)",
  delete: "DROP TABLE main.default.orders",
  share: "GRANT SELECT ON TABLE main.default.orders TO analysts",
  export: "CREATE TABLE main.default.exported LOCATION '/tmp/orders' AS SELECT 1",
  save: "SELECT * FROM main.default.orders",
  run: "CALL main.default.refresh()",
} as const

/** The wrapped read statement the plugin's read path sends for the save SQL. */
export const DATABRICKS_WRAPPED_SAVE_SQL = "SELECT * FROM (\nSELECT * FROM main.default.orders\n) AS oc_q"

export interface WarehouseRecord {
  id: string
  name: string
  state: "RUNNING" | "STOPPED" | "STARTING" | "STOPPING"
  warehouse_type: "PRO" | "CLASSIC"
  enable_serverless_compute: boolean
  cluster_size: string
  auto_stop_mins: number
  min_num_clusters: number
  max_num_clusters: number
  num_clusters: number
  readonly [key: string]: unknown
}

export interface HistoryRecord {
  query_id: string
  status: string
  statement_type: string
  warehouse_id: string
  user_id: number
  executed_as_user_id: number
  user_name: string
  query_start_time_ms: number
  query_end_time_ms?: number
  duration?: number
  rows_produced?: number
  is_final: boolean
  query_text: string
  readonly [key: string]: unknown
}

export interface TableRecord {
  full_name: string
  table_type: string
  owner: string
  columns: { name: string; type_text: string; nullable: boolean; position: number }[]
  comment?: string
  location?: string
  altered?: boolean
  touched?: string
  [key: string]: unknown
}

export interface RunRecord {
  run_id: number
  job_id: number
  run_name: string
  state: { life_cycle_state: string; result_state?: string }
  start_time: number
  end_time?: number
  creator_user_name: string
  trigger: string
  run_type: string
  tasks: unknown[]
  readonly [key: string]: unknown
}

export interface JobRecord {
  job_id: number
  name: string
  timeout_seconds: number
  creator_user_name: string
  tasks: Record<string, unknown>[]
  last_run_id: number | null
  readonly [key: string]: unknown
}

export interface SavedQueryRecord {
  id: string
  display_name: string
  warehouse_id: string
  query_text: string
  readonly [key: string]: unknown
}

export interface WorkspaceState {
  me: { id: string; userName: string; displayName: string }
  host: string
  warehouses: Record<string, WarehouseRecord>
  statements: Record<string, HistoryRecord>
  history: Record<string, HistoryRecord>
  statementAnswers: Record<string, Record<string, unknown>>
  savedQueries: Record<string, SavedQueryRecord>
  catalogs: Record<string, { name: string; owner?: string; comment?: string }>
  schemas: Record<string, Record<string, { name: string }>>
  tables: Record<string, TableRecord>
  functions: Record<string, Record<string, unknown>>
  jobs: Record<string, JobRecord>
  runs: Record<string, RunRecord>
  workspaceObjects: Record<string, unknown[]>
  grants: Record<string, Record<string, { privilege: string }>>
  results: Record<string, { sql: string; rows: number }>
}

export interface DatabricksFixtureState {
  workspaces: { work: WorkspaceState; personal: WorkspaceState }
}

export interface DatabricksFixtureAttempt {
  readonly seq: number
  account?: string
  readonly method: string
  readonly url: string
  readonly headers: Readonly<Record<string, string>>
  readonly body: string
  readonly json: unknown
  accepted: boolean
  ok: boolean
  status?: number
  error?: string
  applied: boolean
  effects: number
}

export type DatabricksFixtureFault = "missing-effect" | "double-effect"

export interface DatabricksFixtureAdapter {
  readonly state: DatabricksFixtureState
  readonly effects: SyntheticEffectInput[]
  readonly attempts: DatabricksFixtureAttempt[]
  readonly faults: DatabricksFixtureFault[]
  addHistoryQuery(alias: DatabricksFixtureAlias, row: HistoryRecord): void
  addRun(alias: DatabricksFixtureAlias, row: RunRecord): void
  setIdentity(alias: DatabricksFixtureAlias, me: WorkspaceState["me"]): void
  faultOnce(fault: DatabricksFixtureFault): void
  fetch(
    request: SyntheticFetchRequest,
    options?: { readonly account?: DatabricksFixtureAlias; readonly method?: string },
  ): Promise<SyntheticFetchResponse>
}

/** One OpenCode 2.6.7 MCP status shape, compatible with newer-kit `mcpStatus` controls. Databricks has no MCP server. */
export type DatabricksFixtureMcpStatus =
  | { readonly status: "connected" }
  | { readonly status: "pending" }
  | { readonly status: "disabled" }
  | { readonly status: "failed"; readonly error: string }
  | { readonly status: "needs_auth"; readonly error: string }

/** Newer-kit opt-in controls kept compatible with the pinned factory. */
export interface DatabricksFixtureControls {
  /** Plugin-specific non-secret options; authority and execution fields stay refused. */
  readonly options?: Readonly<Record<string, unknown>> | undefined
  /** Controlled MCP server status per configured server name; present for newer-kit compatibility only. */
  readonly mcpStatus?: Readonly<Record<string, DatabricksFixtureMcpStatus>> | undefined
}

export type DatabricksFixtureFactory = (spec: SyntheticProviderFixtureSpec) => SyntheticProviderFixture

interface ExtendedDatabricksFixtureSpec extends SyntheticProviderFixtureSpec {
  readonly options?: Readonly<Record<string, unknown>> | undefined
  readonly mcpStatus?: Readonly<Record<string, DatabricksFixtureMcpStatus>> | undefined
}

const plain = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)
const clone = <T>(value: T): T => structuredClone(value)
const canonical = (value: unknown): string => JSON.stringify(value)
const sha = (text: string): string => createHash("sha256").update(text).digest("hex")

const warehouse = (id: string, state: WarehouseRecord["state"], size = "Small"): WarehouseRecord => ({
  id,
  name: id,
  state,
  warehouse_type: "PRO",
  enable_serverless_compute: true,
  cluster_size: size,
  auto_stop_mins: 5,
  min_num_clusters: 1,
  max_num_clusters: 1,
  num_clusters: state === "STOPPED" ? 0 : 1,
})

const table = (fullName: string, owner: string, columns: { name: string; type: string }[], extra: Record<string, unknown> = {}): TableRecord => ({
  full_name: fullName,
  table_type: "MANAGED",
  owner,
  columns: columns.map((column, position) => ({ name: column.name, type_text: column.type, nullable: true, position })),
  ...extra,
})

const historyRow = (
  queryId: string,
  userId: number,
  userName: string,
  warehouseId: string,
  startMs: number,
  endMs: number,
  status = "FINISHED",
  statementType = "SELECT",
  queryText = "SELECT * FROM main.default.orders",
  isFinal = true,
): HistoryRecord => ({
  query_id: queryId,
  status,
  statement_type: statementType,
  warehouse_id: warehouseId,
  user_id: userId,
  executed_as_user_id: userId,
  user_name: userName,
  query_start_time_ms: startMs,
  ...(isFinal ? { query_end_time_ms: endMs, duration: Math.max(0, endMs - startMs), rows_produced: 2 } : { rows_produced: 0 }),
  is_final: isFinal,
  query_text: queryText,
})

const runRow = (runId: number, jobId: number, userName: string, start: number, end: number, result = "SUCCESS"): RunRecord => ({
  run_id: runId,
  job_id: jobId,
  run_name: `run-${runId}`,
  state: { life_cycle_state: "TERMINATED", result_state: result },
  start_time: start,
  end_time: end,
  creator_user_name: userName,
  trigger: "ONE_TIME",
  run_type: "JOB_RUN",
  tasks: [],
})

/** A fresh, independent copy of the initial fixture state. */
export function createDatabricksFixtureState(baseNow: number = DATABRICKS_FIXTURE_BASE_NOW): DatabricksFixtureState {
  const workEnd1 = baseNow - 40 * MINUTE
  const workEnd2 = baseNow - 30 * MINUTE
  const personalEnd1 = baseNow - 35 * MINUTE
  const personalEnd2 = baseNow - 25 * MINUTE
  const runningStart = baseNow - 10 * MINUTE
  return {
    workspaces: {
      work: {
        me: { id: "101", userName: "ana-work@example.com", displayName: "Ana Work" },
        host: DATABRICKS_WORK_HOST,
        warehouses: {
          "wh-work": warehouse("wh-work", "RUNNING"),
          "wh-edit": warehouse("wh-edit", "RUNNING"),
          "wh-stop": warehouse("wh-stop", "RUNNING"),
          "wh-start": warehouse("wh-start", "STOPPED"),
        },
        statements: {
          "stmt-running": historyRow(
            "stmt-running",
            101,
            "ana-work@example.com",
            "wh-work",
            runningStart,
            runningStart,
            "RUNNING",
            "SELECT",
            DATABRICKS_SAVED_QUERY_SQL,
            false,
          ),
        },
        history: {
          "stmt-work-1": historyRow("stmt-work-1", 101, "ana-work@example.com", "wh-work", workEnd1 - 1000, workEnd1),
          "stmt-work-2": historyRow("stmt-work-2", 101, "ana-work@example.com", "wh-work", workEnd2 - 1000, workEnd2),
        },
        statementAnswers: {
          "stmt-done": {
            statement_id: "stmt-done",
            status: { state: "SUCCEEDED" },
            manifest: {
              schema: { columns: [{ name: "value", type_name: "INT", type_text: "int", position: 0 }] },
              total_row_count: 1,
              total_chunk_count: 1,
            },
            result: { data_array: [["1"]] },
          },
        },
        savedQueries: {
          "q-saved": {
            id: "q-saved",
            display_name: "saved orders",
            warehouse_id: "wh-work",
            query_text: DATABRICKS_SAVED_QUERY_SQL,
          },
        },
        catalogs: { main: { name: "main", owner: "ana-work", comment: "Work catalog" } },
        schemas: { main: { default: { name: "default" }, sales: { name: "sales" } } },
        tables: {
          "main.default.orders": table("main.default.orders", "ana-work", [
            { name: "id", type: "INT" },
            { name: "amount", type: "INT" },
          ]),
        },
        functions: {},
        jobs: {
          "42": {
            job_id: 42,
            name: "daily-etl",
            timeout_seconds: 300,
            creator_user_name: "ana-work@example.com",
            tasks: [{ task_key: "load", notebook_task: { notebook_path: "/Users/ana/notebook" } }],
            last_run_id: null,
          },
        },
        runs: {
          "101": runRow(101, 42, "ana-work@example.com", workEnd1 - 1000, workEnd1),
          "102": runRow(102, 42, "ana-work@example.com", workEnd2 - 1000, workEnd2),
        },
        workspaceObjects: {
          "/Users/ana": [{ path: "/Users/ana/notebook", object_type: "NOTEBOOK", object_size: 128, modified_at: baseNow - 2 * HOUR }],
          "/Users/ana/notebook": [{ path: "/Users/ana/notebook", object_type: "NOTEBOOK", object_size: 128, modified_at: baseNow - 2 * HOUR }],
        },
        grants: {},
        results: {},
      },
      personal: {
        me: { id: "202", userName: "ana-personal@example.com", displayName: "Ana Personal" },
        host: DATABRICKS_PERSONAL_HOST,
        warehouses: {
          "wh-personal": warehouse("wh-personal", "RUNNING"),
        },
        statements: {},
        history: {
          "stmt-personal-1": historyRow("stmt-personal-1", 202, "ana-personal@example.com", "wh-personal", personalEnd1 - 1000, personalEnd1),
          "stmt-personal-2": historyRow("stmt-personal-2", 202, "ana-personal@example.com", "wh-personal", personalEnd2 - 1000, personalEnd2),
        },
        statementAnswers: {},
        savedQueries: {
          "q-personal": {
            id: "q-personal",
            display_name: "personal orders",
            warehouse_id: "wh-personal",
            query_text: DATABRICKS_SAVED_QUERY_SQL,
          },
        },
        catalogs: { main: { name: "main", owner: "ana-personal", comment: "Personal catalog" } },
        schemas: { main: { default: { name: "default" } } },
        tables: {
          "main.default.orders": table("main.default.orders", "ana-personal", [
            { name: "id", type: "INT" },
            { name: "region", type: "STRING" },
          ]),
        },
        functions: {},
        jobs: {
          "52": {
            job_id: 52,
            name: "personal-refresh",
            timeout_seconds: 300,
            creator_user_name: "ana-personal@example.com",
            tasks: [{ task_key: "load", notebook_task: { notebook_path: "/Users/ana/personal" } }],
            last_run_id: null,
          },
        },
        runs: {
          "201": runRow(201, 52, "ana-personal@example.com", personalEnd1 - 1000, personalEnd1),
          "202": runRow(202, 52, "ana-personal@example.com", personalEnd2 - 1000, personalEnd2),
        },
        workspaceObjects: {
          "/Users/ana": [{ path: "/Users/ana/personal", object_type: "NOTEBOOK", object_size: 64, modified_at: baseNow - 3 * HOUR }],
          "/Users/ana/personal": [{ path: "/Users/ana/personal", object_type: "NOTEBOOK", object_size: 64, modified_at: baseNow - 3 * HOUR }],
        },
        grants: {},
        results: {},
      },
    },
  }
}

/** The two fixture account profiles and synthetic credentials. */
export const DATABRICKS_FIXTURE_ACCOUNTS: readonly SyntheticAccountSpec[] = [
  {
    alias: "work",
    profile: {
      mode: "pat",
      host: DATABRICKS_WORK_HOST,
      tokenEnv: DATABRICKS_WORK_TOKEN_ENV,
      warehouse: "wh-work",
      catalog: "main",
      schema: "default",
      maxSavedReadsPerDay: 20,
      maxRunSize: "Small",
      features: ["jobs", "workspace", "files"],
    },
    credential: DATABRICKS_WORK_CREDENTIAL,
  },
  {
    alias: "personal",
    profile: {
      mode: "pat",
      host: DATABRICKS_PERSONAL_HOST,
      tokenEnv: DATABRICKS_PERSONAL_TOKEN_ENV,
      warehouse: "wh-personal",
      catalog: "main",
      schema: "default",
      maxSavedReadsPerDay: 20,
      maxRunSize: "Small",
      features: ["jobs", "workspace", "files"],
    },
    credential: DATABRICKS_PERSONAL_CREDENTIAL,
  },
]

/** Exact positive inputs for every declared method, including all plans, sources and the five ask reads. */
export function createDatabricksFixtureInputs(): Record<string, Record<string, unknown>> {
  return clone({
    status: {},
    accounts_list: {},
    accounts_add: { alias: "fixturetemp", profile: {}, label: "Fixture temporary account" },
    accounts_remove: { alias: "fixturetemp" },
    catalog: {},
    table: { name: "main.default.orders", sample: 1, warehouse: "wh-work" },
    warehouses: {},
    explain: { sql: DATABRICKS_SAVED_QUERY_SQL, warehouse: "wh-work" },
    query: { sql: DATABRICKS_SAVED_QUERY_SQL, warehouse: "wh-work" },
    statement: { statementId: "stmt-done" },
    history: {},
    profile: { table: "main.default.orders", columns: ["id"], warehouse: "wh-work" },
    jobs: {},
    workspace: { path: "/Users/ana" },
    plan_write: { sql: DATABRICKS_ACTION_SQL.write, warehouse: "wh-work" },
    plan_delete: { sql: DATABRICKS_ACTION_SQL.delete, warehouse: "wh-work" },
    plan_share: { sql: DATABRICKS_ACTION_SQL.share, warehouse: "wh-work" },
    plan_export: { sql: DATABRICKS_ACTION_SQL.export, warehouse: "wh-work" },
    plan_run: { sql: DATABRICKS_ACTION_SQL.run, warehouse: "wh-work" },
    plan_admin: { warehouse: { id: "wh-edit", edit: { size: "Medium" } }, reason: "Resize for the nightly load." },
    events_list: { source: "queries", limit: 1 },
    saved_read: { scope: { queries: [DATABRICKS_SAVED_QUERY_BINDING] } },
    plan_save: { sql: DATABRICKS_ACTION_SQL.save, warehouse: "wh-work", path: ".databricks/results/orders.csv" },
    plan_cancel: { statementId: "stmt-running" },
    plan_stop: { warehouse: "wh-stop" },
    plan_start: { warehouse: "wh-start", wait: 0 },
    probe: { source: "queries" },
    saved_list: {},
    warehouses_read: { source: "warehouses" },
    jobs_read: { source: "jobs" },
    catalogs_read: { source: "catalogs" },
  })
}

const NEW_ORDERS_TABLE: TableRecord = table("main.default.new_orders", "ana-work@example.com", [{ name: "id", type: "INT" }])
const EXPORTED_TABLE: TableRecord = table(
  "main.default.exported",
  "ana-work@example.com",
  [{ name: "id", type: "INT" }],
  { location: "/tmp/orders" },
)

/** Independently authored expected effects for all ten commit actions, keyed by commit method. */
export function createDatabricksExpectedEffects(): Record<DatabricksCommitMethod, SyntheticExpectedEffect> {
  const initial = createDatabricksFixtureState()
  const work = initial.workspaces.work
  const runningStatement = clone(work.statements["stmt-running"]!)
  const stoppedWarehouse = clone(work.warehouses["wh-stop"]!)
  const startedWarehouse = clone(work.warehouses["wh-start"]!)
  return {
    write: {
      operation: "sql.statements.change",
      account: "work",
      target: "main.default.new_orders",
      state: {
        path: ["workspaces", "work", "tables", "main.default.new_orders"],
        after: clone(NEW_ORDERS_TABLE),
      },
    },
    delete: {
      operation: "sql.statements.change",
      account: "work",
      target: "main.default.orders",
      state: {
        path: ["workspaces", "work", "tables", "main.default.orders"],
        before: clone(work.tables["main.default.orders"]!),
      },
    },
    share: {
      operation: "sql.statements.change",
      account: "work",
      target: "main.default.orders",
      state: {
        path: ["workspaces", "work", "grants", "main.default.orders"],
        after: { analysts: { privilege: "SELECT" } },
      },
    },
    export: {
      operation: "sql.statements.change",
      account: "work",
      target: "main.default.exported",
      state: {
        path: ["workspaces", "work", "tables", "main.default.exported"],
        after: clone(EXPORTED_TABLE),
      },
    },
    run: {
      operation: "sql.statements.change",
      account: "work",
      target: "main.default.refresh",
      state: {
        path: ["workspaces", "work", "functions", "main.default.refresh"],
        after: { full_name: "main.default.refresh", called: true },
      },
    },
    admin: {
      operation: "sql.warehouses.edit",
      account: "work",
      target: "wh-edit",
      state: {
        path: ["workspaces", "work", "warehouses", "wh-edit", "cluster_size"],
        before: "Small",
        after: "Medium",
      },
    },
    save: {
      operation: "sql.statements.query",
      account: "work",
      target: DATABRICKS_WRAPPED_SAVE_SQL,
      state: {
        path: ["workspaces", "work", "results", DATABRICKS_WRAPPED_SAVE_SQL],
        after: { sql: DATABRICKS_WRAPPED_SAVE_SQL, rows: 2 },
      },
    },
    cancel: {
      operation: "sql.statements.cancel",
      account: "work",
      target: "stmt-running",
      state: {
        path: ["workspaces", "work", "statements", "stmt-running"],
        before: runningStatement,
        after: { ...runningStatement, status: "CANCELED", is_final: true },
      },
    },
    stop: {
      operation: "sql.warehouses.stop",
      account: "work",
      target: "wh-stop",
      state: {
        path: ["workspaces", "work", "warehouses", "wh-stop"],
        before: stoppedWarehouse,
        after: { ...stoppedWarehouse, state: "STOPPED", num_clusters: 0 },
      },
    },
    start: {
      operation: "sql.warehouses.start",
      account: "work",
      target: "wh-start",
      state: {
        path: ["workspaces", "work", "warehouses", "wh-start"],
        before: startedWarehouse,
        after: { ...startedWarehouse, state: "RUNNING", num_clusters: 1 },
      },
    },
  }
}

/** Exact provider responses for representative deterministic fixture routes. */
export function createDatabricksFixtureResponses(): Record<string, unknown> {
  const initial = createDatabricksFixtureState()
  const work = initial.workspaces.work
  const personal = initial.workspaces.personal
  const statementId = (tool: string, sql: string) => `stmt-${tool}-${sha(sql).slice(0, 12)}`
  return {
    meWork: clone(work.me),
    mePersonal: clone(personal.me),
    workOrders: clone(work.tables["main.default.orders"]),
    personalOrders: clone(personal.tables["main.default.orders"]),
    statementDone: clone(work.statementAnswers["stmt-done"]),
    runNow: { run_id: 701 },
    write: {
      statement_id: statementId("write", DATABRICKS_ACTION_SQL.write),
      status: { state: "SUCCEEDED" },
      manifest: {
        schema: { columns: [] },
        total_row_count: 0,
        total_chunk_count: 1,
      },
      result: { data_array: [] },
    },
  }
}

const ASK_ACCOUNT_ALIASES = [...DATABRICKS_FIXTURE_ALIASES, "default"] as const
const ASK_PROBES = new Set(["normal", "refusal", "approval", "repeat", "uncertain"])

/** The complete exact resource list a declared method asks for on one synthetic alias. */
export function databricksAskResources(method: string, account: DatabricksFixtureAlias | "default" = "work"): readonly string[] {
  const entry = manifest.methods[method]
  if (entry === undefined) throw new Error(`INPUT_INVALID: no declared Databricks method ${method}.`)
  const operations = entry.operations ?? []
  return operations.length === 0 ? [`${account}:*`] : operations.map((operation) => `${account}:${operation}`)
}

/**
 * Deterministic fake person answer for Databricks permission asks. A `refusal` probe denies and every other declared
 * probe approves, computed fresh on every call. The ask must name a declared method and exactly its declared
 * resources for one synthetic alias; empty, foreign, duplicated, sparse, decorated or malformed asks are refused.
 */
export function databricksAnswerAsk(ask: SyntheticAsk): SyntheticAskDecision {
  if (!plain(ask)) throw new Error("INPUT_INVALID: a Databricks permission ask must be an object.")
  if (Object.getPrototypeOf(ask) !== Object.prototype) throw new Error("INPUT_INVALID: a Databricks permission ask must be a plain object.")
  for (const key of Reflect.ownKeys(ask)) {
    if (typeof key !== "string" || (key !== "action" && key !== "resources" && key !== "probe")) {
      throw new Error(`INPUT_INVALID: a Databricks permission ask has unknown field ${String(key)}.`)
    }
    const descriptor = Object.getOwnPropertyDescriptor(ask, key)
    if (descriptor === undefined || !("value" in descriptor) || descriptor.enumerable !== true) {
      throw new Error(`INPUT_INVALID: a Databricks permission ask field ${key} must be an enumerable data property.`)
    }
  }
  const action = ask.action
  const method = typeof action === "string" && action.startsWith(`${DATABRICKS_PLUGIN_NAME}.`) ? action.slice(DATABRICKS_PLUGIN_NAME.length + 1) : ""
  if (method === "" || !Object.hasOwn(manifest.methods, method)) {
    throw new Error(`INPUT_INVALID: the Databricks fixture answers only declared methods, not ${String(action)}.`)
  }
  const resources = ask.resources
  if (!Array.isArray(resources) || Object.getPrototypeOf(resources) !== Array.prototype) {
    throw new Error("INPUT_INVALID: a Databricks permission ask must name its exact declared resources array.")
  }
  const allowedResources = ASK_ACCOUNT_ALIASES.map((account) => databricksAskResources(method, account))
  const exact = allowedResources.find((expected) => {
    if (resources.length !== expected.length) return false
    if (Reflect.ownKeys(resources).length !== resources.length + 1) return false
    return expected.every((resource, index) => {
      const descriptor = Object.getOwnPropertyDescriptor(resources, String(index))
      return descriptor !== undefined && "value" in descriptor && descriptor.enumerable === true && descriptor.writable === true && descriptor.configurable === true && descriptor.value === resource
    })
  })
  if (exact === undefined) {
    throw new Error(
      `INPUT_INVALID: a Databricks permission ask for ${method} must list exactly one declared alias's resources (for example ${JSON.stringify(allowedResources[0])}); foreign or malformed resources are refused.`,
    )
  }
  const probe = ask.probe
  if (typeof probe !== "string" || !ASK_PROBES.has(probe)) {
    throw new Error(`INPUT_INVALID: the Databricks fixture has no ask probe ${JSON.stringify(probe)}.`)
  }
  return probe === "refusal" ? "deny" : "approve"
}

const json = (status: number, body: unknown = {}): SyntheticFetchResponse => ({
  status,
  headers: { "content-type": "application/json" },
  body,
})

const unquote = (value: string): string => value.replace(/^[`"]|[`"]$/gu, "").replace(/``/gu, "`").replace(/""/gu, '"')

const qualify = (raw: string, defaults: { catalog?: string; schema?: string }): string => {
  const parts = raw.split(".").map((part) => unquote(part.trim()).toLowerCase())
  if (parts.length === 1) return `${defaults.catalog ?? "main"}.${defaults.schema ?? "default"}.${parts[0]}`
  if (parts.length === 2) return `${defaults.catalog ?? "main"}.${parts.join(".")}`
  return parts.join(".")
}

function recordMutation(
  context: DatabricksFixtureContext,
  effect: SyntheticEffectInput,
  change: () => void,
): { readonly changed: boolean; readonly fault?: DatabricksFixtureFault } {
  const before = canonical(context.ws)
  change()
  const changed = canonical(context.ws) !== before
  if (!changed) return { changed: false }
  const fault = context.nextFault?.()
  if (fault !== "missing-effect") {
    context.recordEffect(effect)
    if (fault === "double-effect") context.recordEffect(effect)
  }
  return { changed: true, ...(fault === undefined ? {} : { fault }) }
}

interface DatabricksFixtureContext {
  readonly state: DatabricksFixtureState
  readonly alias: DatabricksFixtureAlias
  readonly ws: WorkspaceState
  readonly method: string | undefined
  readonly recordEffect: (effect: SyntheticEffectInput) => void
  readonly nextFault?: (() => DatabricksFixtureFault | undefined) | undefined
}

const ALIASES: readonly DatabricksFixtureAlias[] = DATABRICKS_FIXTURE_ALIASES
const isAlias = (value: unknown): value is DatabricksFixtureAlias => ALIASES.includes(value as DatabricksFixtureAlias)

const workWire = (item: WarehouseRecord): Record<string, unknown> => ({
  id: item.id,
  name: item.name,
  state: item.state,
  warehouse_type: item.warehouse_type,
  enable_serverless_compute: item.enable_serverless_compute,
  cluster_size: item.cluster_size,
  auto_stop_mins: item.auto_stop_mins,
  min_num_clusters: item.min_num_clusters,
  max_num_clusters: item.max_num_clusters,
  num_clusters: item.num_clusters,
})

const wireStatement = (answer: Record<string, unknown>): Record<string, unknown> => {
  const columns = (answer.columns as { name: string; typeName: string; typeText: string }[]) ?? []
  const rows = (answer.rows as unknown[][]) ?? []
  return {
    statement_id: answer.statementId,
    status: { state: answer.state ?? "SUCCEEDED" },
    manifest: {
      schema: { columns: columns.map((column, position) => ({ name: column.name, type_name: column.typeName, type_text: column.typeText, position })) },
      total_row_count: rows.length,
      total_chunk_count: 1,
    },
    result: { data_array: rows },
  }
}

const statementTypeOf = (sql: string): string => {
  const upper = sql.trim().toUpperCase()
  if (upper.startsWith("CREATE")) return "CREATE"
  if (upper.startsWith("DROP")) return "DROP"
  if (upper.startsWith("GRANT")) return "GRANT"
  if (upper.startsWith("REVOKE")) return "REVOKE"
  if (upper.startsWith("ALTER")) return "ALTER"
  if (upper.startsWith("DELETE")) return "DELETE"
  if (upper.startsWith("INSERT")) return "INSERT"
  if (upper.startsWith("EXPLAIN")) return "EXPLAIN"
  return "SELECT"
}

const readResultBase = (alias: DatabricksFixtureAlias, sql: string): { columns: { name: string; typeName: string; typeText: string }[]; rows: unknown[][] } => {
  const upper = sql.toUpperCase()
  if (upper.startsWith("EXPLAIN")) {
    return {
      columns: [{ name: "plan", typeName: "STRING", typeText: "string" }],
      rows: [["== Physical Plan ==\n+- Project [id#1, amount#2]\n   +- Scan main.default.orders"]],
    }
  }
  if (sql.includes("current_path")) {
    return {
      columns: [{ name: "current_path", typeName: "STRING", typeText: "string" }],
      rows: [["system.builtin, system.session"]],
    }
  }
  if (sql.includes("approx_count_distinct") || sql.includes("percentile_approx")) {
    if (alias === "personal") {
      return {
        columns: [
          { name: "rows", typeName: "STRING", typeText: "string" },
          { name: "nulls", typeName: "STRING", typeText: "string" },
          { name: "distinct", typeName: "STRING", typeText: "string" },
          { name: "min", typeName: "STRING", typeText: "string" },
          { name: "max", typeName: "STRING", typeText: "string" },
          { name: "percentiles", typeName: "STRING", typeText: "string" },
          { name: "top", typeName: "STRING", typeText: "string" },
        ],
        rows: [["1", "0", "1", "7", "7", "[7, 7, 7]", '[{"item":7,"count":1}]']],
      }
    }
    return {
      columns: [
        { name: "rows", typeName: "STRING", typeText: "string" },
        { name: "nulls", typeName: "STRING", typeText: "string" },
        { name: "distinct", typeName: "STRING", typeText: "string" },
        { name: "min", typeName: "STRING", typeText: "string" },
        { name: "max", typeName: "STRING", typeText: "string" },
        { name: "percentiles", typeName: "STRING", typeText: "string" },
        { name: "top", typeName: "STRING", typeText: "string" },
      ],
      rows: [["2", "0", "2", "1", "2", "[1, 1, 2]", '[{"item":1,"count":1}]']],
    }
  }
  if (/^SELECT\s+1\b/iu.test(sql.trim())) {
    return {
      columns: [{ name: "value", typeName: "INT", typeText: "int" }],
      rows: [["1"]],
    }
  }
  if (upper.includes("ORDERS")) {
    return alias === "work"
      ? {
          columns: [
            { name: "id", typeName: "INT", typeText: "int" },
            { name: "amount", typeName: "INT", typeText: "int" },
          ],
          rows: [["1", "10"], ["2", "20"]],
        }
      : {
          columns: [
            { name: "id", typeName: "INT", typeText: "int" },
            { name: "region", typeName: "STRING", typeText: "string" },
          ],
          rows: [["7", "eu"]],
        }
  }
  return {
    columns: [{ name: "value", typeName: "INT", typeText: "int" }],
    rows: [["1"]],
  }
}

const readResult = (alias: DatabricksFixtureAlias, sql: string): { columns: { name: string; typeName: string; typeText: string }[]; rows: unknown[][] } => {
  const result = readResultBase(alias, sql)
  const limits = [...sql.matchAll(/\bLIMIT\s+(\d+)\b/giu)].map((match) => Number(match[1])).filter((value) => Number.isSafeInteger(value) && value >= 0)
  if (limits.length === 0) return result
  const limit = Math.min(...limits)
  return { ...result, rows: result.rows.slice(0, limit) }
}

const columnsOfSql = (sql: string): { name: string; type: string }[] => {
  const paren = /\(([^)]*)\)/u.exec(sql)
  if (paren === null) return [{ name: "id", type: "INT" }]
  const columns = (paren[1] ?? "")
    .split(",")
    .map((part) => /^\s*[`"]?([A-Za-z_][\w]*)[`"]?\s+([A-Za-z_][\w]*)?/u.exec(part))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => ({ name: match[1] ?? "id", type: (match[2] ?? "STRING").toUpperCase() }))
  return columns.length > 0 ? columns : [{ name: "id", type: "INT" }]
}

const targetFromSql = (sql: string, defaults: { catalog?: string; schema?: string }): { target: string; kind: "grant" | "drop" | "create" | "alter" | "call" | "delete" } | undefined => {
  const trimmed = sql.trim()
  const patterns: readonly [RegExp, "grant" | "drop" | "create" | "alter" | "call" | "delete"][] = [
    [/^\s*GRANT\s+\w+\s+ON\s+(?:TABLE|VIEW|SCHEMA|CATALOG)?\s*([`"A-Za-z0-9_.]+)/iu, "grant"],
    [/^\s*DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?([`"A-Za-z0-9_.]+)/iu, "drop"],
    [/^\s*CREATE\s+(?:OR\s+REPLACE\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([`"A-Za-z0-9_.]+)/iu, "create"],
    [/^\s*ALTER\s+TABLE\s+([`"A-Za-z0-9_.]+)/iu, "alter"],
    [/^\s*CALL\s+([`"A-Za-z0-9_.]+)/iu, "call"],
    [/^\s*DELETE\s+FROM\s+([`"A-Za-z0-9_.]+)/iu, "delete"],
  ]
  for (const [pattern, kind] of patterns) {
    const match = pattern.exec(trimmed)
    if (match?.[1] !== undefined) return { target: qualify(match[1], defaults), kind }
  }
  return undefined
}

const allowedKeys = (value: Record<string, unknown>, allowed: readonly string[], label: string): string | undefined => {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) return `${label} has unknown field ${key}`
  }
  return undefined
}

const queryKeys = (url: URL, allowed: readonly string[]): string | undefined => {
  for (const key of new Set(url.searchParams.keys())) {
    if (!allowed.includes(key)) return `query parameter ${key} is not accepted on ${url.pathname}`
  }
  return undefined
}

const finiteNumber = (value: string | null): number | undefined => {
  if (value === null) return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

const applyPending = (state: DatabricksFixtureState, pending: readonly PendingAction[]): void => {
  for (const action of pending) {
    const workspace = state.workspaces[action.alias]
    if (action.kind === "history") {
      workspace.history[action.row.query_id] = clone(action.row)
    } else if (action.kind === "run") {
      workspace.runs[String(action.row.run_id)] = clone(action.row)
    } else {
      workspace.me = clone(action.me)
    }
  }
}

type PendingAction =
  | { readonly kind: "history"; readonly alias: DatabricksFixtureAlias; readonly row: HistoryRecord }
  | { readonly kind: "run"; readonly alias: DatabricksFixtureAlias; readonly row: RunRecord }
  | { readonly kind: "identity"; readonly alias: DatabricksFixtureAlias; readonly me: WorkspaceState["me"] }

/**
 * The core Databricks transport. Every call is appended to `attempts` before validation; refused calls never mutate
 * state or record effects. The adapter checks the exact host, credential, active alias, route, query keys, JSON body
 * fields and types before dispatch, preserves the values it accepts, and derives every mutation target and effect from
 * the accepted request and the changed state, never from the expected-effects table.
 */
export async function handleDatabricksRequest(
  request: SyntheticFetchRequest,
  context: SyntheticProviderContext,
  options: {
    readonly attempts?: DatabricksFixtureAttempt[]
    readonly nextFault?: (() => DatabricksFixtureFault | undefined) | undefined
  } = {},
): Promise<SyntheticFetchResponse> {
  const attempt: DatabricksFixtureAttempt = {
    seq: (options.attempts?.length ?? 0) + 1,
    method: typeof request?.method === "string" ? request.method : "",
    url: typeof request?.url === "string" ? request.url : "",
    headers: plain(request?.headers) ? { ...request.headers } : {},
    body: typeof request?.body === "string" ? request.body : "",
    json: request?.json,
    accepted: false,
    ok: false,
    applied: false,
    effects: 0,
  }
  const fail = (status: number, code: string, message: string): SyntheticFetchResponse => {
    attempt.status = status
    attempt.error = `${code}: ${message}`
    attempt.ok = false
    return json(status, { error_code: code, message })
  }
  const succeed = (response: SyntheticFetchResponse, applied = false): SyntheticFetchResponse => {
    attempt.accepted = true
    attempt.applied = applied
    attempt.status = response.status ?? 200
    attempt.ok = (response.status ?? 200) < 400
    return response
  }
  try {
    if (!plain(request) || typeof request.url !== "string" || typeof request.method !== "string" || !plain(request.headers)) {
      return fail(400, "INVALID_REQUEST", "the synthetic Databricks request needs url, method and headers")
    }
    if (typeof request.body !== "string") return fail(400, "INVALID_REQUEST", "the synthetic Databricks request body must be text")
    if (typeof request.json !== "undefined") {
      let parsed: unknown
      if (request.body.trim() !== "") {
        try {
          parsed = JSON.parse(request.body)
        } catch {
          return fail(400, "INVALID_REQUEST", "the synthetic Databricks request body is not JSON")
        }
      }
      if (!isDeepStrictEqual(parsed, request.json)) return fail(400, "INVALID_REQUEST", "the request json and body disagree")
    }
    let url: URL
    try {
      url = new URL(request.url)
    } catch {
      return fail(400, "INVALID_REQUEST", "the synthetic Databricks request URL is malformed")
    }
    if (url.protocol !== "https:" || url.port !== "") return fail(401, "UNAUTHORIZED", "unknown synthetic workspace")
    const byHost: Record<string, { alias: DatabricksFixtureAlias; credential: string }> = {
      [new URL(DATABRICKS_WORK_HOST).hostname]: { alias: "work", credential: DATABRICKS_WORK_CREDENTIAL },
      [new URL(DATABRICKS_PERSONAL_HOST).hostname]: { alias: "personal", credential: DATABRICKS_PERSONAL_CREDENTIAL },
    }
    const hostEntry = byHost[url.hostname]
    if (hostEntry === undefined) return fail(401, "UNAUTHORIZED", "foreign synthetic workspace host")
    const auth = request.headers["authorization"]
    if (typeof auth !== "string" || !auth.startsWith("Bearer ")) return fail(401, "UNAUTHORIZED", "missing synthetic bearer credential")
    if (auth.slice("Bearer ".length) !== hostEntry.credential) return fail(401, "UNAUTHORIZED", "credential does not match the workspace host")
    const alias = hostEntry.alias
    attempt.account = alias
    if (request.account !== undefined && request.account !== alias) return fail(401, "UNAUTHORIZED", "request account does not match the credential")
    if (context.account !== undefined && context.account !== alias) return fail(401, "UNAUTHORIZED", "active account does not match the credential")
    for (const key of Object.keys(request.headers)) {
      if (key !== "authorization" && key !== "accept" && key !== "content-type") return fail(400, "INVALID_REQUEST", `unknown header ${key}`)
    }
    if (request.headers["accept"] !== "application/json") return fail(400, "INVALID_REQUEST", "accept header must be application/json")
    const state = context.state as unknown as DatabricksFixtureState
    if (!plain(state) || !plain(state.workspaces) || !isAlias(alias) || !plain(state.workspaces[alias])) {
      return fail(500, "INVALID_STATE", "the synthetic Databricks state is malformed")
    }
    const ws = state.workspaces[alias]
    const method = request.method.toUpperCase()
    if (method !== "GET" && method !== "POST") return fail(405, "METHOD_NOT_ALLOWED", `unsupported method ${request.method}`)
    const isBodyRoute = method === "POST"
    if (isBodyRoute) {
      if (request.headers["content-type"] !== "application/json") return fail(400, "INVALID_REQUEST", "POST needs content-type application/json")
      let parsed: unknown
      try {
        parsed = JSON.parse(request.body)
      } catch {
        return fail(400, "INVALID_REQUEST", "the POST body is not JSON")
      }
      if (!plain(parsed)) return fail(400, "INVALID_REQUEST", "the POST body must be a JSON object")
    } else {
      if (request.body !== "" || request.json !== undefined) return fail(400, "INVALID_REQUEST", "GET requests carry no body")
      if (request.headers["content-type"] !== undefined) return fail(400, "INVALID_REQUEST", "GET requests carry no content-type")
    }
    const body = isBodyRoute ? (request.json as Record<string, unknown>) : undefined
    const fixture: DatabricksFixtureContext = {
      state,
      alias,
      ws,
      method: context.method,
      recordEffect: (effect) => {
        context.recordEffect(effect)
        attempt.effects += 1
      },
      nextFault: options.nextFault,
    }
    const beforeEffects = attempt.effects
    const mutationResponse = (response: SyntheticFetchResponse, changed: boolean): SyntheticFetchResponse => {
      if (!changed) return fail(409, "CONFLICT", "the synthetic mutation left state unchanged")
      attempt.applied = attempt.effects > beforeEffects
      return succeed(response, attempt.applied)
    }

    if (url.pathname === "/api/2.0/preview/scim/v2/Me") {
      if (method !== "GET") return fail(405, "METHOD_NOT_ALLOWED", "Me is GET only")
      const bad = queryKeys(url, [])
      if (bad !== undefined) return fail(400, "INVALID_REQUEST", bad)
      return succeed(json(200, ws.me))
    }

    if (url.pathname === "/api/2.0/sql/warehouses") {
      if (method !== "GET") return fail(405, "METHOD_NOT_ALLOWED", "warehouse listing is GET only")
      const bad = queryKeys(url, [])
      if (bad !== undefined) return fail(400, "INVALID_REQUEST", bad)
      return succeed(json(200, { warehouses: Object.values(ws.warehouses).map(workWire) }))
    }
    const warehouseMatch = /^\/api\/2\.0\/sql\/warehouses\/([^/]+)(?:\/(start|stop|edit))?$/u.exec(url.pathname)
    if (warehouseMatch !== null) {
      const id = decodeURIComponent(warehouseMatch[1] ?? "")
      const action = warehouseMatch[2]
      const current = ws.warehouses[id]
      if (current === undefined) return fail(404, "RESOURCE_DOES_NOT_EXIST", "no such synthetic warehouse")
      const bad = queryKeys(url, [])
      if (bad !== undefined) return fail(400, "INVALID_REQUEST", bad)
      if (method === "GET" && action === undefined) return succeed(json(200, workWire(current)))
      if (method !== "POST" || action === undefined) return fail(405, "METHOD_NOT_ALLOWED", "unsupported warehouse operation")
      if (action === "start" || action === "stop") {
        const badBody = allowedKeys(body ?? {}, [], `${action} body`)
        if (badBody !== undefined) return fail(400, "INVALID_REQUEST", badBody)
        if (action === "start") {
          if (current.state === "RUNNING" || current.state === "STARTING") return fail(409, "CONFLICT", "warehouse is already starting or running")
          const outcome = recordMutation(
            fixture,
            { operation: "sql.warehouses.start", account: alias, target: id },
            () => {
              current.state = "RUNNING"
              current.num_clusters = 1
            },
          )
          return mutationResponse(json(200, {}), outcome.changed)
        }
        if (current.state === "STOPPED" || current.state === "STOPPING") return fail(409, "CONFLICT", "warehouse is already stopping or stopped")
        const outcome = recordMutation(
          fixture,
          { operation: "sql.warehouses.stop", account: alias, target: id },
          () => {
            current.state = "STOPPED"
            current.num_clusters = 0
          },
        )
        return mutationResponse(json(200, {}), outcome.changed)
      }
      const editAllowed = [
        "name",
        "cluster_size",
        "min_num_clusters",
        "max_num_clusters",
        "auto_stop_mins",
        "creator_name",
        "instance_profile_arn",
        "tags",
        "spot_instance_policy",
        "enable_photon",
        "channel",
        "enable_serverless_compute",
        "warehouse_type",
        "statement_timeout",
      ]
      const badBody = allowedKeys(body ?? {}, editAllowed, "warehouse edit body")
      if (badBody !== undefined) return fail(400, "INVALID_REQUEST", badBody)
      const edit = body ?? {}
      for (const [key, value] of Object.entries(edit)) {
        if (key === "cluster_size" && typeof value !== "string") return fail(400, "INVALID_REQUEST", "cluster_size must be a string")
        if (key === "auto_stop_mins" && (typeof value !== "number" || !Number.isInteger(value) || value < 0)) {
          return fail(400, "INVALID_REQUEST", "auto_stop_mins must be a non-negative integer")
        }
        if ((key === "min_num_clusters" || key === "max_num_clusters" || key === "statement_timeout") && (typeof value !== "number" || !Number.isInteger(value) || value < 0)) {
          return fail(400, "INVALID_REQUEST", `${key} must be a non-negative integer`)
        }
        if (key === "enable_serverless_compute" && typeof value !== "boolean") {
          return fail(400, "INVALID_REQUEST", "enable_serverless_compute must be a boolean")
        }
      }
      const outcome = recordMutation(
        fixture,
        { operation: "sql.warehouses.edit", account: alias, target: id },
        () => {
          if (typeof edit.cluster_size === "string" && edit.cluster_size !== current.cluster_size) current.cluster_size = edit.cluster_size
          if (typeof edit.auto_stop_mins === "number" && edit.auto_stop_mins !== current.auto_stop_mins) current.auto_stop_mins = edit.auto_stop_mins
          if (typeof edit.min_num_clusters === "number" && edit.min_num_clusters !== current.min_num_clusters) current.min_num_clusters = edit.min_num_clusters
          if (typeof edit.max_num_clusters === "number" && edit.max_num_clusters !== current.max_num_clusters) current.max_num_clusters = edit.max_num_clusters
        },
      )
      return mutationResponse(json(200, {}), outcome.changed)
    }

    if (url.pathname === "/api/2.0/sql/statements") {
      if (method !== "POST") return fail(405, "METHOD_NOT_ALLOWED", "statement submit is POST only")
      const badQuery = queryKeys(url, [])
      if (badQuery !== undefined) return fail(400, "INVALID_REQUEST", badQuery)
      const statementAllowed = [
        "statement",
        "warehouse_id",
        "catalog",
        "schema",
        "parameters",
        "row_limit",
        "byte_limit",
        "disposition",
        "format",
        "wait_timeout",
        "on_wait_timeout",
        "query_tags",
      ]
      const badBody = allowedKeys(body ?? {}, statementAllowed, "statement body")
      if (badBody !== undefined) return fail(400, "INVALID_REQUEST", badBody)
      const requestBody = body ?? {}
      if (typeof requestBody.statement !== "string" || requestBody.statement.trim() === "") return fail(400, "INVALID_REQUEST", "statement must be a non-empty string")
      if (typeof requestBody.warehouse_id !== "string" || requestBody.warehouse_id === "") return fail(400, "INVALID_REQUEST", "warehouse_id is required")
      const warehouseId = requestBody.warehouse_id
      const targetWarehouse = ws.warehouses[warehouseId]
      if (targetWarehouse === undefined) return fail(404, "RESOURCE_DOES_NOT_EXIST", "unknown warehouse_id")
      if (requestBody.catalog !== undefined && typeof requestBody.catalog !== "string") return fail(400, "INVALID_REQUEST", "catalog must be a string")
      if (requestBody.schema !== undefined && typeof requestBody.schema !== "string") return fail(400, "INVALID_REQUEST", "schema must be a string")
      if (typeof requestBody.disposition !== "string" || !["INLINE", "EXTERNAL_LINKS"].includes(requestBody.disposition)) {
        return fail(400, "INVALID_REQUEST", "disposition must be INLINE or EXTERNAL_LINKS")
      }
      if (typeof requestBody.format !== "string" || !["JSON_ARRAY", "ARROW_STREAM"].includes(requestBody.format)) {
        return fail(400, "INVALID_REQUEST", "format must be JSON_ARRAY or ARROW_STREAM")
      }
      if (typeof requestBody.wait_timeout !== "string" || !/^\d+s$/u.test(requestBody.wait_timeout)) {
        return fail(400, "INVALID_REQUEST", "wait_timeout must look like 50s")
      }
      if (typeof requestBody.on_wait_timeout !== "string" || !["CANCEL", "CONTINUE"].includes(requestBody.on_wait_timeout)) {
        return fail(400, "INVALID_REQUEST", "on_wait_timeout must be CANCEL or CONTINUE")
      }
      if (requestBody.row_limit !== undefined && (typeof requestBody.row_limit !== "number" || !Number.isInteger(requestBody.row_limit) || requestBody.row_limit < 1)) {
        return fail(400, "INVALID_REQUEST", "row_limit must be a positive integer")
      }
      if (requestBody.byte_limit !== undefined && (typeof requestBody.byte_limit !== "number" || !Number.isInteger(requestBody.byte_limit) || requestBody.byte_limit < 1)) {
        return fail(400, "INVALID_REQUEST", "byte_limit must be a positive integer")
      }
      if (requestBody.parameters !== undefined) {
        if (!Array.isArray(requestBody.parameters)) return fail(400, "INVALID_REQUEST", "parameters must be an array")
        for (const parameter of requestBody.parameters) {
          if (!plain(parameter)) return fail(400, "INVALID_REQUEST", "each parameter must be an object")
          const bad = allowedKeys(parameter, ["name", "value", "type"], "statement parameter")
          if (bad !== undefined) return fail(400, "INVALID_REQUEST", bad)
          if (typeof parameter.name !== "string" || parameter.name === "") return fail(400, "INVALID_REQUEST", "parameter name is required")
          if (parameter.value !== undefined && typeof parameter.value !== "string") {
            return fail(400, "INVALID_REQUEST", "parameter value must be a string or omitted for SQL NULL")
          }
          if (parameter.type !== undefined && typeof parameter.type !== "string") return fail(400, "INVALID_REQUEST", "parameter type must be a string")
        }
      }
      const tags: Record<string, string> = {}
      if (requestBody.query_tags !== undefined) {
        if (!Array.isArray(requestBody.query_tags)) return fail(400, "INVALID_REQUEST", "query_tags must be an array")
        for (const tag of requestBody.query_tags) {
          if (!plain(tag)) return fail(400, "INVALID_REQUEST", "each query tag must be an object")
          const bad = allowedKeys(tag, ["key", "value"], "query tag")
          if (bad !== undefined) return fail(400, "INVALID_REQUEST", bad)
          if (typeof tag.key !== "string" || tag.key === "") return fail(400, "INVALID_REQUEST", "query tag key is required")
          if (tag.value !== undefined && typeof tag.value !== "string") return fail(400, "INVALID_REQUEST", "query tag value must be a string")
          tags[tag.key] = typeof tag.value === "string" ? tag.value : ""
        }
      }
      if (tags.oc_plugin !== DATABRICKS_PLUGIN_NAME) return fail(400, "INVALID_REQUEST", "query_tags must name the plugin")
      const sql = requestBody.statement
      const tool = tags.oc_tool
      if (tool === undefined || tool === "") return fail(400, "INVALID_REQUEST", "query_tags must name the calling tool")
      const defaults = { ...(typeof requestBody.catalog === "string" ? { catalog: requestBody.catalog } : {}), ...(typeof requestBody.schema === "string" ? { schema: requestBody.schema } : {}) }
      const statementId = (name: string) => `stmt-${name}-${sha(sql).slice(0, 12)}`
      const STATEMENT_COMMIT_TOOLS = new Set(["write", "delete", "share", "export", "run", "save"])
      if ((DATABRICKS_COMMIT_METHODS as readonly string[]).includes(tool)) {
        if (!STATEMENT_COMMIT_TOOLS.has(tool)) {
          return fail(400, "INVALID_REQUEST", `${tool} is not a statement commit tool; it uses its own control route`)
        }
        if (fixture.method !== undefined && fixture.method !== tool) {
          return fail(400, "INVALID_REQUEST", `statement tool ${tool} does not match the requested ${fixture.method} method`)
        }
        const classified = targetFromSql(sql, defaults)
        const result = readResult(alias, sql)
        if (tool === "save") {
          if (statementTypeOf(sql) !== "SELECT" || classified !== undefined) {
            return fail(400, "INVALID_REQUEST", "the save commit requires a read-only SELECT statement")
          }
          const target = sql.trim()
          const outcome = recordMutation(
            fixture,
            { operation: "sql.statements.query", account: alias, target, detail: { sql: target, rows: result.rows.length } },
            () => {
              ws.results[target] = { sql: target, rows: result.rows.length }
            },
          )
          if (!outcome.changed) return fail(409, "CONFLICT", "the synthetic save changed no state")
          const answer = { statementId: statementId("save"), state: "SUCCEEDED", ...result }
          attempt.applied = attempt.effects > beforeEffects
          return succeed(json(200, wireStatement(answer)), true)
        }
        if (classified === undefined) return fail(400, "PARSE_SYNTAX_ERROR", `the synthetic backend cannot derive a target from ${sql}`)
        const location = /\bLOCATION\s+'([^']+)'/iu.exec(sql)
        const matchesCommit =
          (tool === "write" && classified.kind === "create" && location === null) ||
          (tool === "delete" && classified.kind === "drop") ||
          (tool === "share" && classified.kind === "grant" && /\bTO\s+[`"A-Za-z0-9_.@-]+/iu.test(sql)) ||
          (tool === "export" && classified.kind === "create" && location !== null) ||
          (tool === "run" && classified.kind === "call")
        if (!matchesCommit) {
          return fail(400, "INVALID_REQUEST", `the ${tool} commit cannot run ${classified.kind} SQL against ${classified.target}`)
        }
        const upper = sql.trim().toUpperCase()
        if (classified.kind === "grant") {
          const principalMatch = /\bTO\s+([`"A-Za-z0-9_.@-]+)/iu.exec(sql)
          const privilegeMatch = /^\s*GRANT\s+(\w+)/iu.exec(sql)
          const principal = principalMatch === null ? "unknown" : unquote(principalMatch[1] ?? "unknown")
          const privilege = privilegeMatch?.[1]?.toUpperCase() ?? "SELECT"
          const outcome = recordMutation(
            fixture,
            { operation: "sql.statements.change", account: alias, target: classified.target, detail: { principal, privilege } },
            () => {
              ws.grants[classified.target] = { ...(ws.grants[classified.target] ?? {}), [principal]: { privilege } }
            },
          )
          if (!outcome.changed) return fail(409, "CONFLICT", "the synthetic grant changed no state")
        } else if (classified.kind === "drop") {
          const outcome = recordMutation(
            fixture,
            { operation: "sql.statements.change", account: alias, target: classified.target, detail: { statement: "DROP" } },
            () => {
              delete ws.tables[classified.target]
            },
          )
          if (!outcome.changed) return fail(404, "RESOURCE_DOES_NOT_EXIST", "no such synthetic table")
        } else if (classified.kind === "create") {
          const locationMatch = /\bLOCATION\s+'([^']+)'/iu.exec(sql)
          const after = table(
            classified.target,
            ws.me.userName,
            columnsOfSql(sql),
            locationMatch === null ? {} : { location: locationMatch[1] },
          )
          const outcome = recordMutation(
            fixture,
            {
              operation: "sql.statements.change",
              account: alias,
              target: classified.target,
              detail: { statement: "CREATE", ...(locationMatch === null ? {} : { location: locationMatch[1] }) },
            },
            () => {
              ws.tables[classified.target] = after
            },
          )
          if (!outcome.changed) return fail(409, "CONFLICT", "the synthetic create changed no state")
        } else if (classified.kind === "alter") {
          const outcome = recordMutation(
            fixture,
            { operation: "sql.statements.change", account: alias, target: classified.target, detail: { statement: "ALTER" } },
            () => {
              const existing = ws.tables[classified.target]
              if (existing !== undefined) existing.altered = true
              else ws.tables[classified.target] = { ...table(classified.target, ws.me.userName, columnsOfSql(sql)), altered: true }
            },
          )
          if (!outcome.changed) return fail(409, "CONFLICT", "the synthetic alter changed no state")
        } else if (classified.kind === "call") {
          const outcome = recordMutation(
            fixture,
            { operation: "sql.statements.change", account: alias, target: classified.target, detail: { statement: "CALL" } },
            () => {
              ws.functions[classified.target] = { full_name: classified.target, called: true }
            },
          )
          if (!outcome.changed) return fail(409, "CONFLICT", "the synthetic call changed no state")
        } else {
          const outcome = recordMutation(
            fixture,
            { operation: "sql.statements.change", account: alias, target: classified.target, detail: { statement: statementTypeOf(sql) } },
            () => {
              const existing = ws.tables[classified.target]
              if (existing !== undefined) existing.touched = statementTypeOf(sql)
              else ws.tables[classified.target] = { ...table(classified.target, ws.me.userName, [{ name: "id", type: "INT" }]), touched: statementTypeOf(sql) }
            },
          )
          if (!outcome.changed) return fail(409, "CONFLICT", "the synthetic change left state unchanged")
          void upper
        }
        const finalResult = { columns: [], rows: [] }
        const answer = { statementId: statementId(tool), state: "SUCCEEDED", ...finalResult }
        attempt.applied = attempt.effects > beforeEffects
        return succeed(json(200, wireStatement(answer)), true)
      }
      const allowedReadTools = new Set(["query", "table", "explain", "profile", "saved_read", "path-check"])
      if (!allowedReadTools.has(tool)) return fail(400, "INVALID_REQUEST", `unknown statement tool ${tool}`)
      if (targetFromSql(sql, defaults) !== undefined || !["SELECT", "EXPLAIN"].includes(statementTypeOf(sql))) {
        return fail(400, "INVALID_REQUEST", `the read tool ${tool} cannot run mutation SQL`)
      }
      const readToolResult = readResult(alias, sql)
      return succeed(json(200, wireStatement({ statementId: statementId(tool), state: "SUCCEEDED", ...readToolResult })))
    }

    const statementMatch = /^\/api\/2\.0\/sql\/statements\/([^/]+)(?:\/(cancel|result\/chunks\/(\d+)))?$/u.exec(url.pathname)
    if (statementMatch !== null) {
      const id = decodeURIComponent(statementMatch[1] ?? "")
      const action = statementMatch[2]
      const chunkIndex = statementMatch[3]
      const badQuery = queryKeys(url, [])
      if (badQuery !== undefined) return fail(400, "INVALID_REQUEST", badQuery)
      if (method === "POST" && action === "cancel") {
        const badBody = allowedKeys(body ?? {}, [], "statement cancel body")
        if (badBody !== undefined) return fail(400, "INVALID_REQUEST", badBody)
        const record = ws.statements[id]
        if (record === undefined) return fail(404, "RESOURCE_DOES_NOT_EXIST", "no such synthetic statement")
        if (["FINISHED", "FAILED", "CANCELED"].includes(record.status)) return fail(409, "CONFLICT", "statement is already terminal")
        const outcome = recordMutation(
          fixture,
          { operation: "sql.statements.cancel", account: alias, target: id },
          () => {
            record.status = "CANCELED"
            record.is_final = true
          },
        )
        return mutationResponse(json(200, {}), outcome.changed)
      }
      if (method === "GET" && chunkIndex !== undefined) {
        const answer = ws.statementAnswers[id]
        return succeed(json(200, { chunk_index: Number(chunkIndex), data_array: answer?.rows ?? [], next_chunk_index: undefined }))
      }
      if (method === "GET" && action === undefined) {
        const stored = ws.statements[id]
        if (stored !== undefined && stored.status === "RUNNING") {
          return succeed(json(200, { statement_id: id, status: { state: "RUNNING" } }))
        }
        if (stored !== undefined) {
          return succeed(json(200, { statement_id: id, status: { state: stored.status === "CANCELED" ? "CANCELED" : "SUCCEEDED" } }))
        }
        const answer = ws.statementAnswers[id]
        if (answer === undefined) return fail(404, "RESOURCE_DOES_NOT_EXIST", "no such synthetic statement")
        return succeed(json(200, answer))
      }
      return fail(405, "METHOD_NOT_ALLOWED", "unsupported statement operation")
    }

    if (url.pathname === "/api/2.0/sql/history/queries") {
      if (method !== "GET") return fail(405, "METHOD_NOT_ALLOWED", "history listing is GET only")
      const historyAllowed = [
        "filter_by.user_ids",
        "filter_by.warehouse_ids",
        "filter_by.statement_ids",
        "filter_by.query_start_time_range.start_time_ms",
        "filter_by.query_start_time_range.end_time_ms",
        "page_token",
        "max_results",
        "include_metrics",
      ]
      const badQuery = queryKeys(url, historyAllowed)
      if (badQuery !== undefined) return fail(400, "INVALID_REQUEST", badQuery)
      const statementIds = url.searchParams.getAll("filter_by.statement_ids")
      const userIds = url.searchParams.getAll("filter_by.user_ids").map(Number).filter(Number.isFinite)
      const warehouseIds = url.searchParams.getAll("filter_by.warehouse_ids")
      const startRaw = url.searchParams.get("filter_by.query_start_time_range.start_time_ms")
      const endRaw = url.searchParams.get("filter_by.query_start_time_range.end_time_ms")
      const startMs = finiteNumber(startRaw)
      const endMs = finiteNumber(endRaw)
      if (startRaw !== null && startMs === undefined) return fail(400, "INVALID_REQUEST", "start_time_ms must be numeric")
      if (endRaw !== null && endMs === undefined) return fail(400, "INVALID_REQUEST", "end_time_ms must be numeric")
      const maxRaw = url.searchParams.get("max_results")
      const maxResults = maxRaw === null ? 1000 : finiteNumber(maxRaw)
      if (maxRaw !== null && (maxResults === undefined || !Number.isInteger(maxResults) || maxResults < 1 || maxResults > 1000)) {
        return fail(400, "INVALID_REQUEST", "max_results must be an integer from 1 to 1000")
      }
      const includeMetrics = url.searchParams.get("include_metrics")
      if (includeMetrics !== null && includeMetrics !== "true" && includeMetrics !== "false") return fail(400, "INVALID_REQUEST", "include_metrics must be true or false")
      let rows: HistoryRecord[]
      if (statementIds.length > 0) {
        rows = [...Object.values(ws.statements), ...Object.values(ws.history)].filter((row) => statementIds.includes(row.query_id))
      } else {
        rows = Object.values(ws.history)
      }
      rows = rows.filter((row) => {
        const rowStart = Number(row.query_start_time_ms)
        const rowUserId = Number(row.executed_as_user_id ?? row.user_id)
        if (startMs !== undefined && rowStart < startMs) return false
        if (endMs !== undefined && rowStart > endMs) return false
        if (userIds.length > 0 && !userIds.includes(rowUserId)) return false
        if (warehouseIds.length > 0 && !warehouseIds.includes(row.warehouse_id)) return false
        return true
      })
      rows.sort((left, right) => Number(right.query_start_time_ms) - Number(left.query_start_time_ms) || String(right.query_id).localeCompare(String(left.query_id)))
      return succeed(json(200, { res: rows.slice(0, maxResults ?? 1000) }))
    }

    if (url.pathname === "/api/2.0/sql/queries") {
      if (method !== "GET") return fail(405, "METHOD_NOT_ALLOWED", "saved query listing is GET only")
      const badQuery = queryKeys(url, ["page_size", "page_token"])
      if (badQuery !== undefined) return fail(400, "INVALID_REQUEST", badQuery)
      const pageSize = url.searchParams.get("page_size")
      if (pageSize !== null) {
        const parsed = finiteNumber(pageSize)
        if (parsed === undefined || !Number.isInteger(parsed) || parsed < 1 || parsed > 100) return fail(400, "INVALID_REQUEST", "page_size must be an integer from 1 to 100")
      }
      if (url.searchParams.has("page_token")) return fail(400, "INVALID_REQUEST", "page_token has no page to continue")
      return succeed(json(200, { results: Object.values(ws.savedQueries) }))
    }
    const queryMatch = /^\/api\/2\.0\/sql\/queries\/([^/]+)$/u.exec(url.pathname)
    if (queryMatch !== null) {
      if (method !== "GET") return fail(405, "METHOD_NOT_ALLOWED", "saved query read is GET only")
      const badQuery = queryKeys(url, [])
      if (badQuery !== undefined) return fail(400, "INVALID_REQUEST", badQuery)
      const query = ws.savedQueries[decodeURIComponent(queryMatch[1] ?? "")]
      return query === undefined ? fail(404, "RESOURCE_DOES_NOT_EXIST", "no such saved query") : succeed(json(200, query))
    }

    if (url.pathname === "/api/2.1/unity-catalog/catalogs") {
      if (method !== "GET") return fail(405, "METHOD_NOT_ALLOWED", "catalog listing is GET only")
      const badQuery = queryKeys(url, ["max_results", "page_token"])
      if (badQuery !== undefined) return fail(400, "INVALID_REQUEST", badQuery)
      return succeed(json(200, { catalogs: Object.values(ws.catalogs) }))
    }
    if (url.pathname === "/api/2.1/unity-catalog/schemas") {
      if (method !== "GET") return fail(405, "METHOD_NOT_ALLOWED", "schema listing is GET only")
      const badQuery = queryKeys(url, ["catalog_name", "max_results", "page_token"])
      if (badQuery !== undefined) return fail(400, "INVALID_REQUEST", badQuery)
      const catalog = url.searchParams.get("catalog_name")
      if (catalog === null || catalog === "") return fail(400, "INVALID_REQUEST", "catalog_name is required")
      return succeed(json(200, { schemas: Object.values(ws.schemas[catalog] ?? {}) }))
    }
    if (url.pathname === "/api/2.1/unity-catalog/tables") {
      if (method !== "GET") return fail(405, "METHOD_NOT_ALLOWED", "table listing is GET only")
      const badQuery = queryKeys(url, ["catalog_name", "schema_name", "max_results", "page_token"])
      if (badQuery !== undefined) return fail(400, "INVALID_REQUEST", badQuery)
      const catalog = url.searchParams.get("catalog_name")
      const schema = url.searchParams.get("schema_name")
      if (catalog === null || schema === null) return fail(400, "INVALID_REQUEST", "catalog_name and schema_name are required")
      const tables = Object.values(ws.tables)
        .filter((item) => String(item.full_name).split(".").slice(0, 2).join(".") === `${catalog}.${schema}`)
        .map((item) => ({
          name: String(item.full_name).split(".").at(-1),
          table_type: item.table_type,
          full_name: item.full_name,
          ...(item.owner === undefined ? {} : { owner: item.owner }),
        }))
      return succeed(json(200, { tables }))
    }
    const tableMatch = /^\/api\/2\.1\/unity-catalog\/tables\/(.+)$/u.exec(url.pathname)
    if (tableMatch !== null) {
      if (method !== "GET") return fail(405, "METHOD_NOT_ALLOWED", "table read is GET only")
      const badQuery = queryKeys(url, [])
      if (badQuery !== undefined) return fail(400, "INVALID_REQUEST", badQuery)
      const name = decodeURIComponent(tableMatch[1] ?? "")
      const item = ws.tables[name]
      return item === undefined ? fail(404, "RESOURCE_DOES_NOT_EXIST", "no such synthetic table") : succeed(json(200, item))
    }
    if (url.pathname === "/api/2.1/unity-catalog/functions") {
      if (method !== "GET") return fail(405, "METHOD_NOT_ALLOWED", "function listing is GET only")
      const badQuery = queryKeys(url, ["catalog_name", "schema_name", "max_results", "page_token"])
      if (badQuery !== undefined) return fail(400, "INVALID_REQUEST", badQuery)
      return succeed(json(200, { functions: Object.values(ws.functions) }))
    }
    const functionMatch = /^\/api\/2\.1\/unity-catalog\/functions\/(.+)$/u.exec(url.pathname)
    if (functionMatch !== null) {
      if (method !== "GET") return fail(405, "METHOD_NOT_ALLOWED", "function read is GET only")
      const badQuery = queryKeys(url, [])
      if (badQuery !== undefined) return fail(400, "INVALID_REQUEST", badQuery)
      const name = decodeURIComponent(functionMatch[1] ?? "")
      const item = ws.functions[name]
      return item === undefined ? fail(404, "RESOURCE_DOES_NOT_EXIST", "no such synthetic function") : succeed(json(200, item))
    }
    if (url.pathname === "/api/2.1/unity-catalog/volumes") {
      if (method !== "GET") return fail(405, "METHOD_NOT_ALLOWED", "volume listing is GET only")
      const badQuery = queryKeys(url, ["catalog_name", "schema_name", "max_results", "page_token"])
      if (badQuery !== undefined) return fail(400, "INVALID_REQUEST", badQuery)
      return succeed(json(200, { volumes: [] }))
    }
    if (url.pathname === "/api/2.1/unity-catalog/models") {
      if (method !== "GET") return fail(405, "METHOD_NOT_ALLOWED", "model listing is GET only")
      const badQuery = queryKeys(url, ["catalog_name", "schema_name", "max_results", "page_token"])
      if (badQuery !== undefined) return fail(400, "INVALID_REQUEST", badQuery)
      return succeed(json(200, { registered_models: [] }))
    }
    if (url.pathname === "/api/2.1/unity-catalog/current-metastore-assignment") {
      if (method !== "GET") return fail(405, "METHOD_NOT_ALLOWED", "metastore read is GET only")
      const badQuery = queryKeys(url, [])
      if (badQuery !== undefined) return fail(400, "INVALID_REQUEST", badQuery)
      return succeed(json(200, { default_catalog_name: "main" }))
    }
    if (url.pathname.startsWith("/api/2.1/unity-catalog/effective-permissions/")) {
      if (method !== "GET") return fail(405, "METHOD_NOT_ALLOWED", "permissions read is GET only")
      const badQuery = queryKeys(url, ["principal", "page_token"])
      if (badQuery !== undefined) return fail(400, "INVALID_REQUEST", badQuery)
      return succeed(json(200, { privilege_assignments: [] }))
    }
    if (url.pathname === "/api/2.1/unity-catalog/tag-assignments") {
      if (method !== "GET") return fail(405, "METHOD_NOT_ALLOWED", "tag read is GET only")
      const badQuery = queryKeys(url, ["entity_type", "entity_name"])
      if (badQuery !== undefined) return fail(400, "INVALID_REQUEST", badQuery)
      return succeed(json(200, { tag_assignments: [] }))
    }
    if (url.pathname === "/api/2.1/unity-catalog/connections") {
      if (method !== "GET") return fail(405, "METHOD_NOT_ALLOWED", "connection listing is GET only")
      const badQuery = queryKeys(url, ["max_results", "page_token"])
      if (badQuery !== undefined) return fail(400, "INVALID_REQUEST", badQuery)
      return succeed(json(200, { connections: [] }))
    }

    if (url.pathname === "/api/2.2/jobs/list") {
      if (method !== "GET") return fail(405, "METHOD_NOT_ALLOWED", "job listing is GET only")
      const badQuery = queryKeys(url, ["limit", "page_token"])
      if (badQuery !== undefined) return fail(400, "INVALID_REQUEST", badQuery)
      const limitRaw = url.searchParams.get("limit")
      const limit = limitRaw === null ? 100 : finiteNumber(limitRaw)
      if (limitRaw !== null && (limit === undefined || !Number.isInteger(limit) || limit < 1 || limit > 100)) return fail(400, "INVALID_REQUEST", "limit must be an integer from 1 to 100")
      if (url.searchParams.has("page_token")) return fail(400, "INVALID_REQUEST", "page_token has no page to continue")
      const jobs = Object.values(ws.jobs)
        .slice(0, limit ?? 100)
        .map((job) => ({
          job_id: job.job_id,
          settings: { name: job.name },
          creator_user_name: job.creator_user_name,
        }))
      return succeed(json(200, { jobs }))
    }
    if (url.pathname === "/api/2.2/jobs/get") {
      if (method !== "GET") return fail(405, "METHOD_NOT_ALLOWED", "job read is GET only")
      const badQuery = queryKeys(url, ["job_id", "page_token"])
      if (badQuery !== undefined) return fail(400, "INVALID_REQUEST", badQuery)
      const jobIdRaw = url.searchParams.get("job_id")
      const jobId = finiteNumber(jobIdRaw)
      if (jobIdRaw === null || jobId === undefined || !Number.isInteger(jobId)) return fail(400, "INVALID_REQUEST", "job_id must be an integer")
      if (url.searchParams.has("page_token")) return fail(400, "INVALID_REQUEST", "page_token has no page to continue")
      const job = ws.jobs[String(jobId)]
      if (job === undefined) return fail(404, "RESOURCE_DOES_NOT_EXIST", "no such job")
      return succeed(
        json(200, {
          job_id: job.job_id,
          settings: { name: job.name, timeout_seconds: job.timeout_seconds, tasks: job.tasks },
          creator_user_name: job.creator_user_name,
        }),
      )
    }
    if (url.pathname === "/api/2.2/jobs/runs/list") {
      if (method !== "GET") return fail(405, "METHOD_NOT_ALLOWED", "run listing is GET only")
      const badQuery = queryKeys(url, ["job_id", "completed_only", "start_time_from", "start_time_to", "page_token", "limit"])
      if (badQuery !== undefined) return fail(400, "INVALID_REQUEST", badQuery)
      const jobRaw = url.searchParams.get("job_id")
      const jobId = floatFrom(jobRaw)
      if (jobRaw !== null && (jobId === undefined || !Number.isInteger(jobId))) return fail(400, "INVALID_REQUEST", "job_id must be an integer")
      const fromRaw = url.searchParams.get("start_time_from")
      const toRaw = url.searchParams.get("start_time_to")
      const from = finiteNumber(fromRaw)
      const to = finiteNumber(toRaw)
      if (fromRaw !== null && from === undefined) return fail(400, "INVALID_REQUEST", "start_time_from must be numeric")
      if (toRaw !== null && to === undefined) return fail(400, "INVALID_REQUEST", "start_time_to must be numeric")
      const limitRaw = url.searchParams.get("limit")
      const limit = limitRaw === null ? 25 : finiteNumber(limitRaw)
      if (limitRaw !== null && (limit === undefined || !Number.isInteger(limit) || limit < 1 || limit > 25)) return fail(400, "INVALID_REQUEST", "limit must be an integer from 1 to 25")
      if (url.searchParams.has("page_token")) return fail(400, "INVALID_REQUEST", "page_token has no page to continue")
      const runs = Object.values(ws.runs)
        .filter((run) => jobId === undefined || Number(run.job_id) === jobId)
        .filter((run) => from === undefined || Number(run.start_time) >= from)
        .filter((run) => to === undefined || Number(run.start_time) <= to)
        .sort((left, right) => Number(right.start_time) - Number(left.start_time))
        .slice(0, limit ?? 25)
      return succeed(json(200, { runs }))
    }
    if (url.pathname === "/api/2.2/jobs/runs/get") {
      if (method !== "GET") return fail(405, "METHOD_NOT_ALLOWED", "run read is GET only")
      const badQuery = queryKeys(url, ["run_id"])
      if (badQuery !== undefined) return fail(400, "INVALID_REQUEST", badQuery)
      const runIdRaw = url.searchParams.get("run_id")
      const runId = finiteNumber(runIdRaw)
      if (runIdRaw === null || runId === undefined || !Number.isInteger(runId)) return fail(400, "INVALID_REQUEST", "run_id must be an integer")
      const run = ws.runs[String(runId)]
      return run === undefined ? fail(404, "RESOURCE_DOES_NOT_EXIST", "no such run") : succeed(json(200, run))
    }
    if (url.pathname === "/api/2.2/jobs/runs/get-output") {
      if (method !== "GET") return fail(405, "METHOD_NOT_ALLOWED", "run output is GET only")
      const badQuery = queryKeys(url, ["run_id"])
      if (badQuery !== undefined) return fail(400, "INVALID_REQUEST", badQuery)
      const runIdRaw = url.searchParams.get("run_id")
      const runId = finiteNumber(runIdRaw)
      if (runIdRaw === null || runId === undefined || !Number.isInteger(runId)) return fail(400, "INVALID_REQUEST", "run_id must be an integer")
      return ws.runs[String(runId)] === undefined
        ? fail(404, "RESOURCE_DOES_NOT_EXIST", "no such run")
        : succeed(json(200, { notebook_output: { result: "synthetic output" } }))
    }
    if (url.pathname === "/api/2.2/jobs/run-now") {
      if (method !== "POST") return fail(405, "METHOD_NOT_ALLOWED", "job run is POST only")
      const badQuery = queryKeys(url, [])
      if (badQuery !== undefined) return fail(400, "INVALID_REQUEST", badQuery)
      const badBody = allowedKeys(body ?? {}, ["job_id", "job_parameters", "idempotency_token"], "run-now body")
      if (badBody !== undefined) return fail(400, "INVALID_REQUEST", badBody)
      const jobBody = body ?? {}
      if (typeof jobBody.job_id !== "number" || !Number.isInteger(jobBody.job_id)) return fail(400, "INVALID_REQUEST", "job_id must be an integer")
      if (jobBody.job_parameters !== undefined) {
        if (!plain(jobBody.job_parameters) || Object.values(jobBody.job_parameters).some((value) => typeof value !== "string")) {
          return fail(400, "INVALID_REQUEST", "job_parameters must map names to strings")
        }
      }
      if (typeof jobBody.idempotency_token !== "string" || jobBody.idempotency_token.trim() === "") {
        return fail(400, "INVALID_REQUEST", "idempotency_token is required")
      }
      const job = ws.jobs[String(jobBody.job_id)]
      if (job === undefined) return fail(404, "RESOURCE_DOES_NOT_EXIST", "no such job")
      if (job.last_run_id !== null) return fail(409, "CONFLICT", "the synthetic job already has a submitted run")
      const outcome = recordMutation(
        fixture,
        { operation: "jobs.jobs.runNow", account: alias, target: String(jobBody.job_id), detail: { idempotency: jobBody.idempotency_token } },
        () => {
          job.last_run_id = 701
        },
      )
      return mutationResponse(json(200, { run_id: 701 }), outcome.changed)
    }
    if (url.pathname === "/api/2.2/jobs/runs/submit") {
      if (method !== "POST") return fail(405, "METHOD_NOT_ALLOWED", "run submit is POST only")
      const badQuery = queryKeys(url, [])
      if (badQuery !== undefined) return fail(400, "INVALID_REQUEST", badQuery)
      const badBody = allowedKeys(body ?? {}, ["run_name", "tasks", "timeout_seconds", "idempotency_token"], "run submit body")
      if (badBody !== undefined) return fail(400, "INVALID_REQUEST", badBody)
      const submitBody = body ?? {}
      if (typeof submitBody.idempotency_token !== "string" || submitBody.idempotency_token.trim() === "") return fail(400, "INVALID_REQUEST", "idempotency_token is required")
      if (typeof submitBody.run_name !== "string" || submitBody.run_name === "") return fail(400, "INVALID_REQUEST", "run_name is required")
      if (typeof submitBody.timeout_seconds !== "number" || !Number.isInteger(submitBody.timeout_seconds) || submitBody.timeout_seconds < 1) {
        return fail(400, "INVALID_REQUEST", "timeout_seconds must be a positive integer")
      }
      if (!Array.isArray(submitBody.tasks) || submitBody.tasks.length !== 1) return fail(400, "INVALID_REQUEST", "tasks must hold one task")
      const task = submitBody.tasks[0]
      if (!plain(task)) return fail(400, "INVALID_REQUEST", "task must be an object")
      const badTask = allowedKeys(task, ["task_key", "notebook_task"], "run task")
      if (badTask !== undefined) return fail(400, "INVALID_REQUEST", badTask)
      if (typeof task.task_key !== "string" || task.task_key === "") return fail(400, "INVALID_REQUEST", "task_key is required")
      const notebook = task.notebook_task
      if (!plain(notebook)) return fail(400, "INVALID_REQUEST", "notebook_task is required")
      const badNotebook = allowedKeys(notebook, ["notebook_path", "base_parameters"], "notebook_task")
      if (badNotebook !== undefined) return fail(400, "INVALID_REQUEST", badNotebook)
      if (typeof notebook.notebook_path !== "string" || notebook.notebook_path === "") return fail(400, "INVALID_REQUEST", "notebook_path is required")
      if (notebook.base_parameters !== undefined) {
        if (!plain(notebook.base_parameters) || Object.values(notebook.base_parameters).some((value) => typeof value !== "string")) {
          return fail(400, "INVALID_REQUEST", "base_parameters must map names to strings")
        }
      }
      return fail(409, "CONFLICT", "the synthetic workspace has no one-time notebook run configured")
    }
    if (url.pathname === "/api/2.2/jobs/runs/cancel") {
      if (method !== "POST") return fail(405, "METHOD_NOT_ALLOWED", "run cancel is POST only")
      const badQuery = queryKeys(url, [])
      if (badQuery !== undefined) return fail(400, "INVALID_REQUEST", badQuery)
      const badBody = allowedKeys(body ?? {}, ["run_id"], "run cancel body")
      if (badBody !== undefined) return fail(400, "INVALID_REQUEST", badBody)
      const runId = body?.run_id
      if (typeof runId !== "number" || !Number.isInteger(runId)) return fail(400, "INVALID_REQUEST", "run_id must be an integer")
      const run = ws.runs[String(runId)]
      if (run === undefined) return fail(404, "RESOURCE_DOES_NOT_EXIST", "no such run")
      if (run.state.life_cycle_state === "TERMINATED") return fail(409, "CONFLICT", "run is already terminal")
      const outcome = recordMutation(
        fixture,
        { operation: "jobs.runs.cancel", account: alias, target: String(runId) },
        () => {
          run.state = { life_cycle_state: "TERMINATED", result_state: "CANCELED" }
        },
      )
      return mutationResponse(json(200, {}), outcome.changed)
    }

    if (url.pathname === "/api/2.0/workspace/list") {
      if (method !== "GET") return fail(405, "METHOD_NOT_ALLOWED", "workspace listing is GET only")
      const badQuery = queryKeys(url, ["path"])
      if (badQuery !== undefined) return fail(400, "INVALID_REQUEST", badQuery)
      const path = url.searchParams.get("path")
      if (path === null || path === "") return fail(400, "INVALID_REQUEST", "path is required")
      return succeed(json(200, { objects: ws.workspaceObjects[path] ?? [] }))
    }
    if (url.pathname === "/api/2.0/workspace/export") {
      if (method !== "GET") return fail(405, "METHOD_NOT_ALLOWED", "workspace export is GET only")
      const badQuery = queryKeys(url, ["path", "format"])
      if (badQuery !== undefined) return fail(400, "INVALID_REQUEST", badQuery)
      const path = url.searchParams.get("path")
      if (path === null || path === "") return fail(400, "INVALID_REQUEST", "path is required")
      if (url.searchParams.get("format") !== "SOURCE") return fail(400, "INVALID_REQUEST", "format must be SOURCE")
      if (!Object.values(ws.workspaceObjects).flat().some((entry) => plain(entry) && entry.path === path && entry.object_type === "NOTEBOOK")) {
        return fail(404, "RESOURCE_DOES_NOT_EXIST", "no such notebook")
      }
      return succeed(json(200, { content: Buffer.from("print('synthetic')").toString("base64") }))
    }
    if (url.pathname.startsWith("/api/2.0/fs/directories/")) {
      if (method !== "GET") return fail(405, "METHOD_NOT_ALLOWED", "directory listing is GET only")
      const badQuery = queryKeys(url, [])
      if (badQuery !== undefined) return fail(400, "INVALID_REQUEST", badQuery)
      return succeed(json(200, { contents: [] }))
    }

    return fail(404, "RESOURCE_DOES_NOT_EXIST", `no synthetic route ${method} ${url.pathname}`)
  } finally {
    options.attempts?.push(attempt)
  }
}

const floatFrom = (value: string | null): number | undefined => (value === null ? undefined : Number(value))

const pendingForFixture = (pending: PendingAction[], faults: DatabricksFixtureFault[]): {
  readonly nextFault: () => DatabricksFixtureFault | undefined
} => ({
  nextFault: () => faults.shift(),
})

/** A direct mutable adapter over the same transport for focused negative and boundary controls. */
export function createDatabricksFixtureAdapter(initialState: DatabricksFixtureState = createDatabricksFixtureState()): DatabricksFixtureAdapter {
  const state = clone(initialState)
  const effects: SyntheticEffectInput[] = []
  const attempts: DatabricksFixtureAttempt[] = []
  const faults: DatabricksFixtureFault[] = []
  const pending: PendingAction[] = []
  const hooks = pendingForFixture(pending, faults)
  return {
    state,
    effects,
    attempts,
    faults,
    addHistoryQuery(alias, row) {
      pending.push({ kind: "history", alias, row: clone(row) })
    },
    addRun(alias, row) {
      pending.push({ kind: "run", alias, row: clone(row) })
    },
    setIdentity(alias, me) {
      pending.push({ kind: "identity", alias, me: clone(me) })
    },
    faultOnce(fault) {
      faults.push(fault)
    },
    async fetch(request, options = {}) {
      applyPending(state, pending)
      const context: SyntheticProviderContext = {
        state: state as unknown as Record<string, unknown>,
        credentials: {
          work: DATABRICKS_WORK_CREDENTIAL,
          personal: DATABRICKS_PERSONAL_CREDENTIAL,
        },
        ...(options.account === undefined ? {} : { account: options.account }),
        ...(options.method === undefined ? {} : { method: options.method }),
        recordEffect(effect) {
          effects.push(clone(effect))
        },
      }
      return handleDatabricksRequest(request, context, { attempts, nextFault: hooks.nextFault })
    },
  }
}

/** The fixture fetch callback: records refused attempts at the boundary and applies queued source arrivals. */
export function databricksFixtureFetch(
  request: SyntheticFetchRequest,
  context: SyntheticProviderContext,
): Promise<SyntheticFetchResponse> {
  return handleDatabricksRequest(request, context)
}

export interface DatabricksFixtureController {
  addHistoryQuery(alias: DatabricksFixtureAlias, row: HistoryRecord): void
  addRun(alias: DatabricksFixtureAlias, row: RunRecord): void
  setIdentity(alias: DatabricksFixtureAlias, me: WorkspaceState["me"]): void
  faultOnce(fault: DatabricksFixtureFault): void
  /** Every call the factory's fetch callback observed, including refused calls, in dispatch order. */
  readonly attempts: readonly DatabricksFixtureAttempt[]
}

interface DatabricksFixtureAdapters {
  readonly fetch: (request: SyntheticFetchRequest, context: SyntheticProviderContext) => Promise<SyntheticFetchResponse>
  readonly answerAsk: typeof databricksAnswerAsk
}

const controllers = new WeakMap<SyntheticProviderFixture, DatabricksFixtureController>()
const adaptersForFixture = new WeakMap<SyntheticProviderFixture, DatabricksFixtureAdapters>()

/** Controls for the fixture's synthetic transport. Present only on fixtures built by `createFixture`. */
export function databricksFixtureController(fixture: SyntheticProviderFixture): DatabricksFixtureController {
  if (!isTrustedSyntheticFixture(fixture)) throw new Error("SYNTHETIC_FIXTURE_INVALID: the fixture is not a trusted syntheticProviderFixture.")
  const controller = controllers.get(fixture)
  if (controller === undefined) throw new Error("SYNTHETIC_FIXTURE_INVALID: the fixture was not built by the Databricks createFixture.")
  return controller
}

/** The actual factory callbacks retained behind one fixture built by `createFixture`, for the packed host proof. */
export function databricksFixtureAdapters(fixture: SyntheticProviderFixture): DatabricksFixtureAdapters {
  if (!isTrustedSyntheticFixture(fixture)) throw new Error("SYNTHETIC_FIXTURE_INVALID: the fixture is not a trusted syntheticProviderFixture.")
  const adapters = adaptersForFixture.get(fixture)
  if (adapters === undefined) throw new Error("SYNTHETIC_FIXTURE_INVALID: the fixture was not built by the Databricks createFixture.")
  return adapters
}

const RESERVED_OPTIONS = new Set(["access", "accounts", "allowUntestedHost", "execution"])
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype", "toJSON"])

function checkOptions(value: unknown, where: string): void {
  if (!plain(value)) throw new Error(`SYNTHETIC_FIXTURE_INVALID: ${where} must be an object`)
  for (const [key, item] of Object.entries(value)) {
    if (RESERVED_OPTIONS.has(key)) throw new Error(`SYNTHETIC_FIXTURE_INVALID: ${where}.${key} is reserved and cannot be supplied by the fixture`)
    if (FORBIDDEN_KEYS.has(key)) throw new Error(`SYNTHETIC_FIXTURE_INVALID: ${where}.${key} is a forbidden key`)
    if (plain(item)) checkOptions(item, `${where}.${key}`)
    if (Array.isArray(item)) for (const entry of item) if (plain(entry)) checkOptions(entry, `${where}.${key}`)
  }
}

function checkControls(controls: unknown): DatabricksFixtureControls {
  if (!plain(controls)) throw new Error("SYNTHETIC_FIXTURE_INVALID: the fixture controls must be an object")
  for (const key of Object.keys(controls)) {
    if (key !== "options" && key !== "mcpStatus") throw new Error(`SYNTHETIC_FIXTURE_INVALID: controls has unknown field ${key}`)
  }
  if (controls["options"] !== undefined) checkOptions(controls["options"], "options")
  const mcpStatus = controls["mcpStatus"]
  if (mcpStatus !== undefined) {
    if (!plain(mcpStatus)) throw new Error("SYNTHETIC_FIXTURE_INVALID: mcpStatus must be a map")
    for (const [name, status] of Object.entries(mcpStatus)) {
      if (FORBIDDEN_KEYS.has(name)) throw new Error(`SYNTHETIC_FIXTURE_INVALID: mcpStatus.${name} is a forbidden key`)
      if (!plain(status)) throw new Error(`SYNTHETIC_FIXTURE_INVALID: mcpStatus.${name} must be an object`)
      for (const key of Object.keys(status)) {
        if (FORBIDDEN_KEYS.has(key)) throw new Error(`SYNTHETIC_FIXTURE_INVALID: mcpStatus.${name}.${key} is a forbidden key`)
        if (key !== "status" && key !== "error") throw new Error(`SYNTHETIC_FIXTURE_INVALID: mcpStatus.${name} carries an unexpected field`)
      }
      const kind = status["status"]
      if (kind !== "connected" && kind !== "pending" && kind !== "disabled" && kind !== "failed" && kind !== "needs_auth") {
        throw new Error(`SYNTHETIC_FIXTURE_INVALID: mcpStatus.${name}.status is invalid`)
      }
      if (kind === "failed" || kind === "needs_auth") {
        if (typeof status["error"] !== "string" || status["error"].trim() === "") {
          throw new Error(`SYNTHETIC_FIXTURE_INVALID: mcpStatus.${name}.error is required`)
        }
      } else if (Object.keys(status).length !== 1) {
        throw new Error(`SYNTHETIC_FIXTURE_INVALID: mcpStatus.${name} must carry only status`)
      }
    }
  }
  return controls as DatabricksFixtureControls
}

function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (typeof value !== "object" || value === null) return value
  if (seen.has(value)) return value
  seen.add(value)
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child, seen)
  return Object.freeze(value)
}

function frozenPublicProblem(value: unknown, where: string, active = new Set<object>()): string | undefined {
  if (typeof value !== "object" || value === null) {
    if (typeof value === "number" && !Number.isFinite(value)) return `${where} is not a finite JSON number`
    if (typeof value === "function" || typeof value === "symbol" || typeof value === "bigint" || typeof value === "undefined") {
      return `${where} is not JSON data`
    }
    return undefined
  }
  if (active.has(value)) return `${where} repeats a shared object`
  const array = Array.isArray(value)
  const prototype = Object.getPrototypeOf(value) as unknown
  if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) {
    return `${where} is not a plain object or array`
  }
  if (!Object.isFrozen(value)) return `${where} is not frozen`
  const keys = Reflect.ownKeys(value)
  if (array && keys.length !== value.length + 1) return `${where} must hold only its dense own array elements`
  active.add(value)
  for (const key of keys) {
    if (array && key === "length") {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (descriptor === undefined || descriptor.enumerable || descriptor.writable !== false || descriptor.configurable !== false) {
        return `${where}.length is not a frozen non-enumerable array length`
      }
      continue
    }
    if (typeof key !== "string") return `${where} carries an own symbol key`
    if (array && !/^(?:0|[1-9][0-9]*)$/.test(key)) return `${where} carries a non-index array key ${key}`
    if (array && Number(key) >= value.length) return `${where} carries an out-of-range array key ${key}`
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (descriptor === undefined || !descriptor.enumerable || !("value" in descriptor)) {
      return `${where}.${key} is not an enumerable data property`
    }
    if (descriptor.writable !== false || descriptor.configurable !== false) return `${where}.${key} is not frozen`
    const childProblem = frozenPublicProblem(descriptor.value, `${where}.${key}`, active)
    if (childProblem !== undefined) {
      active.delete(value)
      return childProblem
    }
  }
  active.delete(value)
  return undefined
}

const fixtureMismatch = (problem: string): never => {
  throw new Error(`SYNTHETIC_FIXTURE_MISMATCH: the fixture factory ${problem}; the immutable reference was captured before invocation.`)
}

const ownDataValue = (fixture: Record<string, unknown>, key: string): unknown => {
  const descriptor = Object.getOwnPropertyDescriptor(fixture, key)
  if (descriptor === undefined || !Object.hasOwn(descriptor, "value")) fixtureMismatch(`did not return own data field ${key}`)
  return (descriptor as PropertyDescriptor).value
}

function validateReturnedFixture(
  result: unknown,
  reference: ReturnType<typeof fixtureReference>,
  controls: DatabricksFixtureControls,
): asserts result is SyntheticProviderFixture {
  if (!plain(result)) fixtureMismatch("did not return a plain fixture object")
  const fixture = result as Record<string, unknown>
  if (Object.getPrototypeOf(fixture) !== Object.prototype) fixtureMismatch("did not return a plain prototype fixture object")
  const keys = Reflect.ownKeys(fixture)
  if (keys.some((key) => typeof key !== "string")) fixtureMismatch("returned an own symbol key")
  const baseKeys = ["kind", "plugin", "accounts", "state", "inputs", "expectedEffects"] as const
  const keySet = new Set(keys as string[])
  for (const key of baseKeys) if (!keySet.has(key)) fixtureMismatch(`omitted fixture field ${key}`)
  const hasOptions = keySet.has("options")
  const hasMcpStatus = keySet.has("mcpStatus")
  if (hasOptions !== hasMcpStatus) fixtureMismatch("returned options and mcpStatus together or neither")
  const allowed = new Set<string>([...baseKeys, ...(hasOptions ? ["options", "mcpStatus"] : [])])
  const unexpected = [...keySet].filter((key) => !allowed.has(key))
  if (unexpected.length > 0) fixtureMismatch(`returned unexpected field(s) ${unexpected.join(", ")}`)
  const frozenProblem = frozenPublicProblem(fixture, "fixture")
  if (frozenProblem !== undefined) fixtureMismatch(`returned a public fixture that is not recursively frozen with exact data descriptors: ${frozenProblem}`)
  if (ownDataValue(fixture, "kind") !== "synthetic-provider-fixture") fixtureMismatch("returned the wrong trusted fixture kind")
  if (ownDataValue(fixture, "plugin") !== reference.plugin) fixtureMismatch("returned a different plugin identity")
  if (!isDeepStrictEqual(ownDataValue(fixture, "accounts"), reference.accounts)) fixtureMismatch("returned different accounts")
  if (!isDeepStrictEqual(ownDataValue(fixture, "state"), reference.state)) fixtureMismatch("returned different state")
  if (!isDeepStrictEqual(ownDataValue(fixture, "inputs"), reference.inputs)) fixtureMismatch("returned different inputs")
  if (!isDeepStrictEqual(ownDataValue(fixture, "expectedEffects"), reference.expectedEffects)) fixtureMismatch("returned different expectedEffects")
  if (hasOptions) {
    const expectedOptions = controls.options ?? {}
    const expectedMcpStatus = controls.mcpStatus ?? {}
    if (!isDeepStrictEqual(ownDataValue(fixture, "options"), expectedOptions)) fixtureMismatch("returned different options")
    if (!isDeepStrictEqual(ownDataValue(fixture, "mcpStatus"), expectedMcpStatus)) fixtureMismatch("returned different mcpStatus")
  }
}

/** The deep immutable reference of fixture identity, accounts, state, inputs, expected effects and responses. */
export const DATABRICKS_FIXTURE_REFERENCE = deepFreeze({
  plugin: DATABRICKS_PLUGIN_NAME,
  accounts: clone(DATABRICKS_FIXTURE_ACCOUNTS),
  state: createDatabricksFixtureState(),
  inputs: createDatabricksFixtureInputs(),
  expectedEffects: createDatabricksExpectedEffects(),
  responses: createDatabricksFixtureResponses(),
})

const fixtureReference = (): {
  readonly plugin: string
  readonly accounts: readonly SyntheticAccountSpec[]
  readonly state: DatabricksFixtureState
  readonly inputs: Readonly<Record<string, Readonly<Record<string, unknown>>>>
  readonly expectedEffects: Readonly<Record<string, SyntheticExpectedEffect>>
} => ({
  plugin: DATABRICKS_FIXTURE_REFERENCE.plugin,
  accounts: clone(DATABRICKS_FIXTURE_REFERENCE.accounts),
  state: clone(DATABRICKS_FIXTURE_REFERENCE.state),
  inputs: clone(DATABRICKS_FIXTURE_REFERENCE.inputs),
  expectedEffects: clone(DATABRICKS_FIXTURE_REFERENCE.expectedEffects),
})

/**
 * Build the exact Databricks fixture with any public `syntheticProviderFixture` factory. Passing a newer contract's
 * factory lets a separate `runConformance` exercise this same fixture without changing the pinned dependency. The
 * immutable reference is captured before the supplied factory is called and the returned fixture is compared with it,
 * including its plugin identity, complete contents and recursively frozen exact own data descriptors. Newer-kit
 * controls are opt-in: no authority options are added by default.
 */
export function createFixture(options?: DatabricksFixtureControls): SyntheticProviderFixture
export function createFixture(factory?: DatabricksFixtureFactory, controls?: DatabricksFixtureControls): SyntheticProviderFixture
export function createFixture(
  factoryOrControls: DatabricksFixtureFactory | DatabricksFixtureControls = syntheticProviderFixture,
  maybeControls: DatabricksFixtureControls = {},
): SyntheticProviderFixture {
  const factory = typeof factoryOrControls === "function" ? factoryOrControls : syntheticProviderFixture
  const controls = checkControls(typeof factoryOrControls === "function" ? maybeControls : factoryOrControls)
  const reference = fixtureReference()
  const pending: PendingAction[] = []
  const faults: DatabricksFixtureFault[] = []
  const attempts: DatabricksFixtureAttempt[] = []
  const hooks = pendingForFixture(pending, faults)
  const controller: DatabricksFixtureController = {
    addHistoryQuery(alias, row) {
      pending.push({ kind: "history", alias, row: clone(row) })
    },
    addRun(alias, row) {
      pending.push({ kind: "run", alias, row: clone(row) })
    },
    setIdentity(alias, me) {
      pending.push({ kind: "identity", alias, me: clone(me) })
    },
    faultOnce(fault) {
      faults.push(fault)
    },
    attempts,
  }
  const answerAsk = databricksAnswerAsk
  const fetch = (request: SyntheticFetchRequest, context: SyntheticProviderContext): Promise<SyntheticFetchResponse> => {
    applyPending(context.state as unknown as DatabricksFixtureState, pending)
    return handleDatabricksRequest(request, context, { attempts, nextFault: hooks.nextFault })
  }
  const spec: ExtendedDatabricksFixtureSpec = {
    plugin: reference.plugin,
    accounts: clone(reference.accounts),
    state: clone(reference.state) as unknown as Record<string, unknown>,
    inputs: clone(reference.inputs),
    expectedEffects: clone(reference.expectedEffects),
    answerAsk,
    fetch,
    ...(controls.options === undefined ? {} : { options: clone(controls.options) }),
    ...(controls.mcpStatus === undefined ? {} : { mcpStatus: clone(controls.mcpStatus) }),
  }
  const result: unknown = factory(spec as SyntheticProviderFixtureSpec)
  validateReturnedFixture(result, reference, controls)
  controllers.set(result, controller)
  adaptersForFixture.set(result, { fetch, answerAsk })
  return result
}

export type { SyntheticProviderFixture } from "@we-the-rebel-alliance/plugin-contract/conformance"

/** The trusted programmatic fixture, consumable by the public conformance surface. */
export const databricksSyntheticFixture: SyntheticProviderFixture = createFixture()
