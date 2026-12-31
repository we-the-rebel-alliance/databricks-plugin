/**
 * An independently readable synthetic Databricks workspace API for qualification and conformance probes. Nothing here
 * reaches the network. Two workspaces hold separate invented state; every mutating call changes that state before it
 * records one exact effect, so a dropped success response, a retry or a fresh process can be checked against the
 * backend's own state rather than against a call counter alone.
 */
import { createHash } from "node:crypto"
import { appendFileSync } from "node:fs"
import type {
  SyntheticFetchRequest,
  SyntheticFetchResponse,
  SyntheticProviderContext,
  SyntheticProviderFixture,
  SyntheticEffectInput,
} from "@we-the-rebel-alliance/plugin-contract/kit"
import { syntheticProviderFixture } from "@we-the-rebel-alliance/plugin-contract/kit"

export const WORK_HOST = "https://dbc-work.cloud.databricks.com"
export const PERSONAL_HOST = "https://dbc-personal.cloud.databricks.com"
export const WORK_CREDENTIAL = "synthetic-work-access"
export const PERSONAL_CREDENTIAL = "synthetic-personal-access"
export const SAVED_QUERY_SQL = "SELECT * FROM main.default.orders"
export const SAVED_QUERY_BINDING = `q-saved#${createHash("sha256").update(SAVED_QUERY_SQL).digest("hex")}`

export const MUTATING_METHODS = ["admin", "cancel", "delete", "export", "run", "save", "share", "start", "stop", "write"] as const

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
  [key: string]: unknown
}

export interface AuditEntry {
  operation: string
  account: string
  target: string
  method?: string
  changed?: boolean
  detail?: Record<string, unknown>
}

export interface WorkspaceState {
  me: { id: string; userName: string; displayName: string }
  host: string
  warehouses: Record<string, WarehouseRecord>
  statements: Record<string, Record<string, unknown>>
  statementAnswers: Record<string, Record<string, unknown>>
  savedQueries: Record<string, { id: string; display_name: string; warehouse_id: string; query_text: string }>
  catalogs: Record<string, { name: string; owner?: string; comment?: string }>
  schemas: Record<string, Record<string, { name: string }>>
  tables: Record<string, Record<string, unknown>>
  functions: Record<string, Record<string, unknown>>
  history: Record<string, unknown>[]
  jobs: Record<string, Record<string, unknown>>
  runs: Record<string, Record<string, unknown>>
  workspaceObjects: Record<string, unknown[]>
  grants: Record<string, Record<string, unknown>>
  results: Record<string, Record<string, unknown>>
  audit: AuditEntry[]
  transitions: AuditEntry[]
}

export interface SyntheticState {
  workspaces: { work: WorkspaceState; personal: WorkspaceState }
}

export interface BackendControl {
  /** Drop the first successful answer after a mutation of this method applied its effect. */
  dropFirstSuccess(method: string): void
  clearDrops(): void
  /** Fail the next call of this method with HTTP status before any effect. */
  failBefore(method: string, status?: number): void
  clearFailures(): void
  /** Seed a running Query History row for the next provider request, to model an overlap across pages. */
  seedRunningQuery(alias: "work" | "personal", id: string, startMs: number): void
  /** Finish a running Query History row for the next provider request. */
  finishQuery(alias: "work" | "personal", id: string, endMs: number): void
}

type PendingStateAction =
  | { readonly kind: "seedRunningQuery"; readonly alias: "work" | "personal"; readonly id: string; readonly startMs: number }
  | { readonly kind: "finishQuery"; readonly alias: "work" | "personal"; readonly id: string; readonly endMs: number }

const warehouse = (id: string, state: WarehouseRecord["state"] = "RUNNING", size = "Small"): WarehouseRecord => ({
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

const table = (fullName: string, owner: string, columns: { name: string; type: string }[]) => ({
  full_name: fullName,
  table_type: "MANAGED",
  owner,
  columns: columns.map((column, position) => ({ name: column.name, type_text: column.type, nullable: true, position })),
})

const historyRow = (
  queryId: string,
  userId: number,
  userName: string,
  warehouseId: string,
  startMs: number,
  status = "FINISHED",
  statementType = "SELECT",
  queryTags: { key: string; value: string }[] | undefined = undefined,
  queryText = "SELECT * FROM main.default.orders",
) => ({
  query_id: queryId,
  status,
  statement_type: statementType,
  warehouse_id: warehouseId,
  user_id: userId,
  executed_as_user_id: userId,
  user_name: userName,
  query_start_time_ms: startMs,
  query_end_time_ms: status === "RUNNING" ? undefined : startMs + 1000,
  duration: 1000,
  rows_produced: 2,
  is_final: status !== "RUNNING",
  ...(queryTags === undefined ? {} : { query_tags: queryTags }),
  query_text: queryText,
})

const runRow = (runId: number, jobId: number, userName: string, start: number, result = "SUCCESS") => ({
  run_id: runId,
  job_id: jobId,
  run_name: `run-${runId}`,
  state: { life_cycle_state: "TERMINATED", result_state: result },
  start_time: start,
  end_time: start + 1000,
  creator_user_name: userName,
  trigger: "ONE_TIME",
  run_type: "JOB_RUN",
  tasks: [],
})

export function initialState(now = Date.now()): SyntheticState {
  const t1 = now - 40 * 60_000
  const t2 = now - 30 * 60_000
  const t3 = now - 20 * 60_000
  const t4 = now - 10 * 60_000
  return {
    workspaces: {
      work: {
        me: { id: "101", userName: "ana@work.example", displayName: "Ana Work" },
        host: WORK_HOST,
        warehouses: {
          "wh-work": warehouse("wh-work"),
          "wh-edit": warehouse("wh-edit"),
          "wh-stop": warehouse("wh-stop"),
          "wh-start": warehouse("wh-start", "STOPPED"),
        },
        statements: {
          "stmt-running": historyRow("stmt-running", 101, "ana@work.example", "wh-work", t4, "RUNNING", "SELECT"),
        },
        statementAnswers: {},
        savedQueries: {
          "q-saved": { id: "q-saved", display_name: "saved orders", warehouse_id: "wh-work", query_text: SAVED_QUERY_SQL },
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
        history: [
          historyRow("stmt-work-2", 101, "ana@work.example", "wh-work", t2 + 1000),
          historyRow("stmt-work-1", 101, "ana@work.example", "wh-work", t1 + 1000),
        ],
        jobs: {
          "42": {
            job_id: 42,
            name: "daily-etl",
            timeout_seconds: 300,
            creator_user_name: "ana@work.example",
            tasks: [{ task_key: "load", notebook_task: { notebook_path: "/Users/ana/notebook" } }],
            last_run_id: null,
          },
        },
        runs: {
          "101": runRow(101, 42, "ana@work.example", t1),
          "102": runRow(102, 42, "ana@work.example", t2),
          "103": {
            run_id: 103,
            job_id: 42,
            run_name: "run-103",
            state: { life_cycle_state: "RUNNING" },
            start_time: t3,
            creator_user_name: "ana@work.example",
            trigger: "ONE_TIME",
            run_type: "JOB_RUN",
            tasks: [],
          },
        },
        workspaceObjects: {
          "/Users/ana": [{ path: "/Users/ana/notebook", object_type: "NOTEBOOK" }],
        },
        grants: {},
        results: {},
        audit: [],
        transitions: [],
      },
      personal: {
        me: { id: "202", userName: "ana@personal.example", displayName: "Ana Personal" },
        host: PERSONAL_HOST,
        warehouses: { "wh-personal": warehouse("wh-personal") },
        statements: {},
        statementAnswers: {},
        savedQueries: {
          "q-personal": { id: "q-personal", display_name: "personal orders", warehouse_id: "wh-personal", query_text: SAVED_QUERY_SQL },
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
        history: [
          historyRow("stmt-personal-2", 202, "ana@personal.example", "wh-personal", t4 + 1000),
          historyRow("stmt-personal-1", 202, "ana@personal.example", "wh-personal", t3 + 1000),
        ],
        jobs: {
          "52": {
            job_id: 52,
            name: "personal-refresh",
            timeout_seconds: 300,
            creator_user_name: "ana@personal.example",
            tasks: [{ task_key: "load", notebook_task: { notebook_path: "/Users/ana/personal" } }],
            last_run_id: null,
          },
        },
        runs: {
          "201": runRow(201, 52, "ana@personal.example", t3),
          "202": runRow(202, 52, "ana@personal.example", t4),
        },
        workspaceObjects: {},
        grants: {},
        results: {},
        audit: [],
        transitions: [],
      },
    },
  }
}

const json = (status: number, body: unknown = {}): SyntheticFetchResponse => ({
  status,
  headers: { "content-type": "application/json" },
  body,
})

const wireWarehouse = (item: WarehouseRecord) => ({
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

const wireStatement = (answer: Record<string, unknown>) => {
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

const readResult = (alias: string, sql: string): { columns: { name: string; typeName: string; typeText: string }[]; rows: unknown[][] } => {
  const upper = sql.toUpperCase()
  if (upper.startsWith("EXPLAIN")) {
    return {
      columns: [{ name: "plan", typeName: "STRING", typeText: "string" }],
      rows: [["== Physical Plan ==\n+- Project [id#1, amount#2]\n   +- Scan main.default.orders"]],
    }
  }
  if (sql.includes("approx_count_distinct") || sql.includes("percentile_approx")) {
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
  if (sql.includes("current_path")) {
    return {
      columns: [{ name: "current_path", typeName: "STRING", typeText: "string" }],
      rows: [["system.builtin, system.session"]],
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

const unquote = (value: string): string => value.replace(/^[`"]|[`"]$/gu, "").replace(/``/gu, "`").replace(/""/gu, '"')

const qualify = (raw: string, body: Record<string, unknown>): string => {
  const parts = raw.split(".").map((part) => unquote(part.trim()).toLowerCase())
  if (parts.length === 1) return `${typeof body.catalog === "string" ? body.catalog : "main"}.${typeof body.schema === "string" ? body.schema : "default"}.${parts[0]}`
  if (parts.length === 2) return `${typeof body.catalog === "string" ? body.catalog : "main"}.${parts.join(".")}`
  return parts.join(".")
}

const createTargetOf = (sql: string): string | undefined => {
  const match = /^\s*CREATE\s+(?:OR\s+REPLACE\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([`"A-Za-z0-9_.]+)/iu.exec(sql)
  return match?.[1]
}

const changeTargetOf = (sql: string, body: Record<string, unknown>): string | undefined => {
  const patterns = [
    /^\s*(?:CREATE\s+(?:OR\s+REPLACE\s+)?TABLE|DROP\s+TABLE|ALTER\s+TABLE|TRUNCATE\s+TABLE|DELETE\s+FROM|MERGE\s+INTO)\s+(?:IF\s+EXISTS\s+|IF\s+NOT\s+EXISTS\s+)?([`"A-Za-z0-9_.]+)/iu,
    /\b(?:GRANT|REVOKE)\b[\s\S]*?\bON\s+(?:TABLE|VIEW|SCHEMA|CATALOG)?\s*([`"A-Za-z0-9_.]+)/iu,
    /^\s*CALL\s+([`"A-Za-z0-9_.]+)/iu,
  ]
  for (const pattern of patterns) {
    const match = pattern.exec(sql)
    if (match?.[1] !== undefined) return qualify(match[1], body)
  }
  return undefined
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

const submissionTarget = (sql: string, body: Record<string, unknown>): string | undefined => {
  const created = createTargetOf(sql)
  return created === undefined ? changeTargetOf(sql, body) : qualify(created, body)
}

const queryParam = (url: URL, key: string): string | undefined => url.searchParams.get(key) ?? undefined
const queryList = (url: URL, key: string): string[] => url.searchParams.getAll(key)

/** Build the backend plus its control and independent readable state. */
export function createSyntheticBackend(
  initial: SyntheticState = initialState(),
  options: { readonly usageLogPath?: string; readonly usageMicros?: number } = {},
) {
  const state: SyntheticState = structuredClone(initial)
  let usageLogPath = options.usageLogPath
  let usageMicros = options.usageMicros ?? 1_000
  const drops = new Set<string>()
  const failures = new Map<string, number>()
  const pendingState: PendingStateAction[] = []
  const effects: SyntheticEffectInput[] = []
  const requests: { method: string; url: string; account?: string; body?: unknown }[] = []
  let statementCounter = 0
  let runCounter = 0
  let currentMethod: string | undefined

  const control: BackendControl = {
    dropFirstSuccess(method) {
      drops.add(method)
    },
    clearDrops() {
      drops.clear()
    },
    failBefore(method, status = 503) {
      failures.set(method, status)
    },
    clearFailures() {
      failures.clear()
    },
    seedRunningQuery(alias, id, startMs) {
      pendingState.push({ kind: "seedRunningQuery", alias, id, startMs })
    },
    finishQuery(alias, id, endMs) {
      pendingState.push({ kind: "finishQuery", alias, id, endMs })
    },
  }

  const applyPendingState = (root: SyntheticState) => {
    while (pendingState.length > 0) {
      const action = pendingState.shift()
      if (action === undefined) break
      const ws = root.workspaces[action.alias]
      if (action.kind === "seedRunningQuery") {
        if (!ws.history.some((row) => row.query_id === action.id)) {
          ws.history.unshift({
            query_id: action.id,
            status: "RUNNING",
            statement_type: "SELECT",
            warehouse_id: action.alias === "work" ? "wh-work" : "wh-personal",
            user_id: Number(ws.me.id),
            executed_as_user_id: Number(ws.me.id),
            user_name: ws.me.userName,
            query_start_time_ms: action.startMs,
            duration: undefined,
            rows_produced: 0,
            is_final: false,
            query_text: "SELECT * FROM main.default.orders",
          })
        }
      } else {
        const row = ws.history.find((entry) => entry.query_id === action.id)
        if (row !== undefined) {
          row.status = "FINISHED"
          row.query_end_time_ms = action.endMs
          row.is_final = true
          row.duration = Math.max(0, action.endMs - Number(row.query_start_time_ms ?? action.endMs))
          row.rows_produced = 1
        }
      }
    }
  }

  const workspaceFor = (
    request: SyntheticFetchRequest,
    url: URL,
    root: SyntheticState,
  ): { alias: "work" | "personal"; ws: WorkspaceState } | undefined => {
    const byToken = request.headers.authorization?.startsWith("Bearer ")
      ? request.headers.authorization.slice("Bearer ".length)
      : undefined
    const credentials: readonly [ "work" | "personal", string, string ][] = [
      ["work", new URL(WORK_HOST).hostname, WORK_CREDENTIAL],
      ["personal", new URL(PERSONAL_HOST).hostname, PERSONAL_CREDENTIAL],
    ]
    const matched = credentials.find(([alias, host, credential]) =>
      url.hostname === host &&
      byToken === credential &&
      (request.account === undefined || request.account === alias),
    )
    if (matched === undefined) return undefined
    const alias = matched[0]
    return { alias, ws: root.workspaces[alias] }
  }

  const maybeDrop = (method: string | undefined) => {
    if (method !== undefined && drops.has(method)) {
      drops.delete(method)
      throw new Error("UNAVAILABLE: the synthetic provider applied the effect and then dropped the success response.")
    }
  }

  const maybeFail = (method: string | undefined) => {
    if (method === undefined) return
    const status = failures.get(method)
    if (status === undefined) return
    failures.delete(method)
    throw new Error(`UNAVAILABLE: the synthetic provider failed with HTTP ${status} before applying an effect.`)
  }

  const handle = async (
    request: SyntheticFetchRequest,
    context: SyntheticProviderContext,
    root: SyntheticState,
  ): Promise<SyntheticFetchResponse> => {
    const url = new URL(request.url)
    const method = request.method.toUpperCase()
    const resolved = workspaceFor(request, url, root)
    if (resolved === undefined) return json(401, { error_code: "UNAUTHORIZED", message: "unknown synthetic workspace" })
    applyPendingState(root)
    const { alias, ws } = resolved
    requests.push({ method, url: request.url, account: alias, ...(request.json === undefined ? {} : { body: request.json }) })
    const callMethod = context.method
    maybeFail(callMethod)

    const mutate = (
      change: () => void,
      effect: { operation: string; target: string; detail?: Record<string, unknown> },
    ) => {
      const before = JSON.stringify(ws)
      change()
      const changed = JSON.stringify(ws) !== before
      const entry: AuditEntry = {
        operation: effect.operation,
        account: alias,
        target: effect.target,
        ...(callMethod === undefined ? {} : { method: callMethod }),
        changed,
        ...(effect.detail === undefined ? {} : { detail: effect.detail }),
      }
      ws.audit.push(entry)
      if (changed) ws.transitions.push(entry)
      context.recordEffect({
        operation: effect.operation,
        target: effect.target,
        account: alias,
        ...(effect.detail === undefined ? {} : { detail: { ...effect.detail, changed } }),
      })
      if (usageLogPath !== undefined) {
        const actualUsage = effect.operation === "sql.warehouses.edit" ? 0 : usageMicros
        appendFileSync(
          usageLogPath,
          `${JSON.stringify({
            account: alias,
            method: callMethod,
            operation: effect.operation,
            target: effect.target,
            usageMicros: actualUsage,
          })}\n`,
        )
      }
    }

    if (method === "GET" && url.pathname === "/api/2.0/preview/scim/v2/Me") {
      return json(200, ws.me)
    }

    if (method === "GET" && url.pathname === "/api/2.0/sql/warehouses") {
      return json(200, { warehouses: Object.values(ws.warehouses).map(wireWarehouse) })
    }
    const warehouseMatch = /^\/api\/2\.0\/sql\/warehouses\/([^/]+)(?:\/(start|stop|edit))?$/u.exec(url.pathname)
    if (warehouseMatch !== null) {
      const id = decodeURIComponent(warehouseMatch[1] ?? "")
      const action = warehouseMatch[2]
      const current = ws.warehouses[id]
      if (current === undefined) return json(404, { error_code: "RESOURCE_DOES_NOT_EXIST", message: "no warehouse" })
      if (method === "GET" && action === undefined) return json(200, wireWarehouse(current))
      if (method === "POST" && action === "start") {
        mutate(() => {
          current.state = "RUNNING"
          current.num_clusters = 1
        }, { operation: "sql.warehouses.start", target: id })
        maybeDrop(callMethod)
        return json(200, {})
      }
      if (method === "POST" && action === "stop") {
        mutate(() => {
          current.state = "STOPPED"
          current.num_clusters = 0
        }, { operation: "sql.warehouses.stop", target: id })
        maybeDrop(callMethod)
        return json(200, {})
      }
      if (method === "POST" && action === "edit") {
        const body = (request.json ?? {}) as Record<string, unknown>
        mutate(() => {
          if (typeof body.cluster_size === "string") current.cluster_size = body.cluster_size
          if (typeof body.auto_stop_mins === "number") current.auto_stop_mins = body.auto_stop_mins
          if (typeof body.min_num_clusters === "number") current.min_num_clusters = body.min_num_clusters
          if (typeof body.max_num_clusters === "number") current.max_num_clusters = body.max_num_clusters
        }, { operation: "sql.warehouses.edit", target: id })
        maybeDrop(callMethod)
        return json(200, {})
      }
    }

    if (method === "POST" && url.pathname === "/api/2.0/sql/statements") {
      const body = (request.json ?? {}) as Record<string, unknown>
      const sql = typeof body.statement === "string" ? body.statement : ""
      const tags = Array.isArray(body.query_tags)
        ? Object.fromEntries(
            (body.query_tags as { key?: unknown; value?: unknown }[])
              .filter((tag): tag is { key: string; value?: string } => typeof tag?.key === "string")
              .map((tag) => [tag.key, typeof tag.value === "string" ? tag.value : ""]),
          )
        : {}
      const tool = typeof tags.oc_tool === "string" ? tags.oc_tool : callMethod
      const statementId = `stmt-${tool ?? "read"}-${++statementCounter}`
      if (tool !== undefined && (MUTATING_METHODS as readonly string[]).includes(tool)) {
        const result = readResult(alias, sql)
        if (tool === "save") {
          const target = sql.trim()
          mutate(() => {
            ws.results[target] = { format: "csv", rows: result.rows.length, sql }
          }, { operation: "sql.statements.query", target, detail: { sql: target } })
        } else {
          const target = submissionTarget(sql, body)
          if (target === undefined) return json(400, { error_code: "PARSE_SYNTAX_ERROR", message: `the synthetic backend cannot derive a target from: ${sql}` })
          const upper = sql.trim().toUpperCase()
          const locationMatch = /\bLOCATION\s+'([^']+)'/iu.exec(sql)
          const principalMatch = /\bTO\s+([`"A-Za-z0-9_.@-]+)/iu.exec(sql)
          const principal = principalMatch === null ? "unknown" : unquote(principalMatch[1] ?? "unknown")
          const privilegeMatch = /^\s*GRANT\s+(\w+)/iu.exec(sql)
          const privilege = privilegeMatch?.[1]?.toUpperCase() ?? "SELECT"
          if (upper.startsWith("GRANT") || upper.startsWith("REVOKE")) {
            mutate(() => {
              if (upper.startsWith("GRANT")) {
                ws.grants[target] = { ...(ws.grants[target] ?? {}), [principal]: { privilege } }
              } else {
                const current = ws.grants[target]
                if (current !== undefined) delete current[principal]
              }
            }, { operation: "sql.statements.change", target, detail: { principal, privilege } })
          } else if (upper.startsWith("DROP TABLE")) {
            mutate(() => {
              delete ws.tables[target]
            }, { operation: "sql.statements.change", target, detail: { statement: "DROP" } })
          } else if (upper.startsWith("CREATE TABLE") && locationMatch !== null) {
            mutate(() => {
              ws.tables[target] = { ...table(target, ws.me.userName, columnsOfSql(sql)), location: locationMatch[1] }
            }, { operation: "sql.statements.change", target, detail: { statement: "CREATE", location: locationMatch[1] } })
          } else if (upper.startsWith("CREATE TABLE")) {
            mutate(() => {
              ws.tables[target] = table(target, ws.me.userName, columnsOfSql(sql))
            }, { operation: "sql.statements.change", target, detail: { statement: "CREATE" } })
          } else if (upper.startsWith("ALTER TABLE")) {
            mutate(() => {
              ws.tables[target] = { ...(ws.tables[target] ?? table(target, ws.me.userName, [{ name: "id", type: "INT" }])), altered: true }
            }, { operation: "sql.statements.change", target, detail: { statement: "ALTER" } })
          } else if (upper.startsWith("CALL")) {
            mutate(() => {
              ws.functions[target] = { full_name: target, called: true }
            }, { operation: "sql.statements.change", target, detail: { statement: "CALL" } })
          } else if (upper.startsWith("DELETE FROM")) {
            mutate(() => {
              const item = ws.tables[target]
              if (item !== undefined) item.deleted = true
            }, { operation: "sql.statements.change", target, detail: { statement: "DELETE" } })
          } else {
            mutate(() => {
              ws.tables[target] = { ...(ws.tables[target] ?? table(target, ws.me.userName, [{ name: "id", type: "INT" }])), touched: statementTypeOf(sql) }
            }, { operation: "sql.statements.change", target, detail: { statement: statementTypeOf(sql) } })
          }
        }
        const answer = {
          statementId,
          state: "SUCCEEDED",
          columns: result.columns,
          rows: result.rows,
        }
        ws.statementAnswers[statementId] = answer
        ws.history.unshift(
          historyRow(
            statementId,
            Number(ws.me.id),
            ws.me.userName,
            typeof body.warehouse_id === "string" ? body.warehouse_id : "wh-work",
            Date.now() - 2000,
            "FINISHED",
            statementTypeOf(sql),
            Array.isArray(body.query_tags) ? (body.query_tags as { key: string; value: string }[]) : undefined,
            sql,
          ),
        )
        maybeDrop(tool)
        return json(200, wireStatement(answer))
      }
      const result = readResult(alias, sql)
      return json(200, wireStatement({ statementId, state: "SUCCEEDED", ...result }))
    }
    const statementMatch = /^\/api\/2\.0\/sql\/statements\/([^/]+)(?:\/(cancel|result\/chunks\/(\d+)))?$/u.exec(url.pathname)
    if (statementMatch !== null) {
      const id = decodeURIComponent(statementMatch[1] ?? "")
      const action = statementMatch[2]
      if (method === "POST" && action === "cancel") {
        const record = ws.statements[id]
        if (record === undefined) return json(404, { error_code: "RESOURCE_DOES_NOT_EXIST", message: "no statement" })
        mutate(() => {
          record.status = "CANCELED"
          record.is_final = true
        }, { operation: "sql.statements.cancel", target: id })
        maybeDrop(callMethod)
        return json(200, {})
      }
      if (method === "GET" && action?.startsWith("result/chunks/")) {
        const answer = ws.statementAnswers[id]
        return json(200, { chunk_index: Number(statementMatch[3]), data_array: answer?.rows ?? [], next_chunk_index: undefined })
      }
      if (method === "GET") {
        const stored = ws.statements[id]
        if (stored !== undefined && stored.status === "RUNNING") {
          return json(200, { statement_id: id, status: { state: "RUNNING" } })
        }
        const answer = ws.statementAnswers[id]
        if (answer === undefined) return json(404, { error_code: "RESOURCE_DOES_NOT_EXIST", message: "no statement" })
        return json(200, wireStatement(answer))
      }
    }

    if (method === "GET" && url.pathname === "/api/2.0/sql/history/queries") {
      const statementIds = queryList(url, "filter_by.statement_ids")
      const userIds = queryList(url, "filter_by.user_ids").map(Number).filter(Number.isFinite)
      const warehouseIds = queryList(url, "filter_by.warehouse_ids")
      const startMs = Number(queryParam(url, "filter_by.query_start_time_range.start_time_ms") ?? Number.NaN)
      const endMs = Number(queryParam(url, "filter_by.query_start_time_range.end_time_ms") ?? Number.NaN)
      let rows: Record<string, unknown>[]
      if (statementIds.length > 0) {
        rows = [...Object.values(ws.statements), ...ws.history].filter((row) => statementIds.includes(String(row.query_id)))
      } else {
        rows = [...ws.history]
      }
      rows = rows.filter((row) => {
        const rowStart = Number(row.query_start_time_ms ?? 0)
        const rowUserId = Number(row.user_id ?? row.executed_as_user_id ?? 0)
        const rowWarehouse = typeof row.warehouse_id === "string" ? row.warehouse_id : undefined
        if (Number.isFinite(startMs) && rowStart < startMs) return false
        if (Number.isFinite(endMs) && rowStart > endMs) return false
        if (userIds.length > 0 && !userIds.includes(rowUserId)) return false
        if (warehouseIds.length > 0 && (rowWarehouse === undefined || !warehouseIds.includes(rowWarehouse))) return false
        return true
      })
      rows.sort((a, b) => Number(b.query_start_time_ms ?? 0) - Number(a.query_start_time_ms ?? 0))
      const limit = Number(queryParam(url, "max_results") ?? 1000)
      return json(200, { res: rows.slice(0, Number.isFinite(limit) ? limit : 1000), next_page_token: undefined })
    }

    if (method === "GET" && url.pathname === "/api/2.0/sql/queries") {
      return json(200, { results: Object.values(ws.savedQueries), next_page_token: undefined })
    }
    const queryMatch = /^\/api\/2\.0\/sql\/queries\/([^/]+)$/u.exec(url.pathname)
    if (queryMatch !== null && method === "GET") {
      const query = ws.savedQueries[decodeURIComponent(queryMatch[1] ?? "")]
      return query === undefined ? json(404, { error_code: "RESOURCE_DOES_NOT_EXIST", message: "no query" }) : json(200, query)
    }

    if (method === "GET" && url.pathname === "/api/2.1/unity-catalog/catalogs") {
      return json(200, { catalogs: Object.values(ws.catalogs), next_page_token: undefined })
    }
    if (method === "GET" && url.pathname === "/api/2.1/unity-catalog/schemas") {
      const catalog = url.searchParams.get("catalog_name") ?? ""
      return json(200, { schemas: Object.values(ws.schemas[catalog] ?? {}), next_page_token: undefined })
    }
    if (method === "GET" && url.pathname === "/api/2.1/unity-catalog/tables") {
      const catalog = url.searchParams.get("catalog_name") ?? ""
      const schema = url.searchParams.get("schema_name") ?? ""
      const tables = Object.values(ws.tables)
        .filter((item) => String(item.full_name).split(".").slice(0, 2).join(".") === `${catalog}.${schema}`)
        .map((item) => ({
          name: String(item.full_name).split(".").at(-1),
          table_type: item.table_type,
          full_name: item.full_name,
          ...(item.owner === undefined ? {} : { owner: item.owner }),
        }))
      return json(200, { tables, next_page_token: undefined })
    }
    const tableMatch = /^\/api\/2\.1\/unity-catalog\/tables\/(.+)$/u.exec(url.pathname)
    if (tableMatch !== null && method === "GET") {
      const name = decodeURIComponent(tableMatch[1] ?? "")
      const item = ws.tables[name]
      return item === undefined
        ? json(404, { error_code: "RESOURCE_DOES_NOT_EXIST", message: "no table" })
        : json(200, item)
    }
    if (method === "GET" && url.pathname === "/api/2.1/unity-catalog/functions") {
      return json(200, { functions: Object.values(ws.functions), next_page_token: undefined })
    }
    const functionMatch = /^\/api\/2\.1\/unity-catalog\/functions\/(.+)$/u.exec(url.pathname)
    if (functionMatch !== null && method === "GET") {
      const name = decodeURIComponent(functionMatch[1] ?? "")
      const item = ws.functions[name]
      return item === undefined ? json(404, { error_code: "RESOURCE_DOES_NOT_EXIST", message: "no function" }) : json(200, item)
    }
    if (method === "GET" && url.pathname === "/api/2.1/unity-catalog/volumes") return json(200, { volumes: [], next_page_token: undefined })
    if (method === "GET" && url.pathname === "/api/2.1/unity-catalog/models") return json(200, { registered_models: [], next_page_token: undefined })
    if (method === "GET" && url.pathname === "/api/2.1/unity-catalog/current-metastore-assignment") return json(200, { default_catalog_name: "main" })
    if (method === "GET" && url.pathname.startsWith("/api/2.1/unity-catalog/effective-permissions/")) return json(200, { privilege_assignments: [] })
    if (method === "GET" && url.pathname === "/api/2.1/unity-catalog/tag-assignments") return json(200, { tag_assignments: [] })
    if (method === "GET" && url.pathname === "/api/2.1/unity-catalog/connections") return json(200, { connections: [], next_page_token: undefined })

    if (method === "GET" && url.pathname === "/api/2.2/jobs/list") {
      const jobs = Object.values(ws.jobs).map((job) => ({
        job_id: job.job_id,
        settings: { name: job.name },
        creator_user_name: job.creator_user_name,
      }))
      return json(200, { jobs, next_page_token: undefined })
    }
    if (method === "GET" && url.pathname === "/api/2.2/jobs/get") {
      const jobId = Number(url.searchParams.get("job_id"))
      const job = ws.jobs[String(jobId)]
      if (job === undefined) return json(404, { error_code: "RESOURCE_DOES_NOT_EXIST", message: "no job" })
      return json(200, {
        job_id: job.job_id,
        settings: { name: job.name, timeout_seconds: job.timeout_seconds, tasks: job.tasks },
        creator_user_name: job.creator_user_name,
        next_page_token: undefined,
      })
    }
    if (method === "GET" && url.pathname === "/api/2.2/jobs/runs/list") {
      const jobId = url.searchParams.get("job_id")
      const from = Number(url.searchParams.get("start_time_from") ?? Number.NaN)
      const to = Number(url.searchParams.get("start_time_to") ?? Number.NaN)
      const runs = Object.values(ws.runs)
        .filter((run) => jobId === null || String(run.job_id) === jobId)
        .filter((run) => !Number.isFinite(from) || Number(run.start_time) >= from)
        .filter((run) => !Number.isFinite(to) || Number(run.start_time) <= to)
        .sort((a, b) => Number(b.start_time) - Number(a.start_time))
      return json(200, { runs, next_page_token: undefined })
    }
    if (method === "GET" && url.pathname === "/api/2.2/jobs/runs/get") {
      const runId = Number(url.searchParams.get("run_id"))
      const run = ws.runs[String(runId)]
      if (run === undefined) return json(404, { error_code: "RESOURCE_DOES_NOT_EXIST", message: "no run" })
      return json(200, run)
    }
    if (method === "GET" && url.pathname === "/api/2.2/jobs/runs/get-output") {
      return json(200, { notebook_output: { result: "synthetic output" } })
    }
    if (method === "POST" && url.pathname === "/api/2.2/jobs/run-now") {
      const body = (request.json ?? {}) as Record<string, unknown>
      const jobId = Number(body.job_id)
      const job = ws.jobs[String(jobId)]
      if (job === undefined) return json(404, { error_code: "RESOURCE_DOES_NOT_EXIST", message: "no job" })
      const prior = ws.audit.filter((entry) => entry.operation === "jobs.jobs.runNow").length
      const runId = 700 + prior + 1 + runCounter
      mutate(() => {
        job.last_run_id = runId
        ws.runs[String(runId)] = runRow(runId, jobId, ws.me.userName, Date.now())
      }, { operation: "jobs.jobs.runNow", target: String(jobId), detail: { idempotency: body.idempotency_token } })
      maybeDrop(callMethod)
      runCounter += 1
      return json(200, { run_id: runId })
    }
    if (method === "POST" && url.pathname === "/api/2.2/jobs/runs/submit") {
      const body = (request.json ?? {}) as Record<string, unknown>
      const notebookPath = String((body.tasks as { notebook_task?: { notebook_path?: string } }[] | undefined)?.[0]?.notebook_task?.notebook_path ?? "")
      const prior = ws.audit.filter((entry) => entry.operation === "jobs.runs.submit").length
      const runId = 800 + prior + 1
      mutate(() => {
        ws.runs[String(runId)] = runRow(runId, 0, ws.me.userName, Date.now())
      }, { operation: "jobs.runs.submit", target: notebookPath || "notebook", detail: { idempotency: body.idempotency_token } })
      maybeDrop(callMethod)
      return json(200, { run_id: runId })
    }
    if (method === "POST" && url.pathname === "/api/2.2/jobs/runs/cancel") {
      const body = (request.json ?? {}) as Record<string, unknown>
      const runId = String(body.run_id)
      const run = ws.runs[runId]
      if (run === undefined) return json(404, { error_code: "RESOURCE_DOES_NOT_EXIST", message: "no run" })
      const stateOfRun = run.state as { life_cycle_state: string; result_state?: string }
      mutate(() => {
        if (stateOfRun.life_cycle_state !== "TERMINATED") {
          stateOfRun.life_cycle_state = "TERMINATED"
          stateOfRun.result_state = "CANCELED"
          run.end_time = Date.now()
        }
      }, { operation: "jobs.runs.cancel", target: runId })
      maybeDrop(callMethod)
      return json(200, {})
    }

    if (method === "GET" && url.pathname === "/api/2.0/workspace/list") {
      const path = url.searchParams.get("path") ?? "/"
      return json(200, { objects: ws.workspaceObjects[path] ?? [] })
    }
    if (method === "GET" && url.pathname === "/api/2.0/workspace/export") {
      return json(200, { content: Buffer.from("print('synthetic')").toString("base64") })
    }
    if (method === "GET" && url.pathname.startsWith("/api/2.0/fs/directories/")) {
      return json(200, { contents: [] })
    }

    return json(404, { error_code: "RESOURCE_DOES_NOT_EXIST", message: `no synthetic route ${method} ${url.pathname}` })
  }

  const contextFor = (
    alias: "work" | "personal",
    method: string | undefined,
    recordEffect: (effect: SyntheticEffectInput) => void,
  ): SyntheticProviderContext => ({
    state: state as unknown as Record<string, unknown>,
    method,
    account: alias,
    credentials: { work: WORK_CREDENTIAL, personal: PERSONAL_CREDENTIAL },
    recordEffect,
  })

  const fetchFixture = (request: SyntheticFetchRequest, context: SyntheticProviderContext): Promise<SyntheticFetchResponse> => {
    const root = context.state as unknown as SyntheticState
    const url = new URL(request.url)
    const resolved = workspaceFor(request, url, root)
    if (resolved === undefined) return handle(request, context, root)
    const wrapped: SyntheticProviderContext = {
      ...context,
      state: root as unknown as Record<string, unknown>,
      account: resolved.alias,
      credentials: { work: WORK_CREDENTIAL, personal: PERSONAL_CREDENTIAL },
      recordEffect: (effect) => context.recordEffect(effect),
    }
    return handle(request, wrapped, root)
  }

  return {
    state,
    control,
    effects,
    requests,
    fixtureFetch: fetchFixture,
    async fetchAsResponse(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      const headers: Record<string, string> = {}
      new Headers(init?.headers).forEach((value, key) => {
        headers[key.toLowerCase()] = value
      })
      const bodyText = typeof init?.body === "string" ? init.body : ""
      let jsonBody: unknown
      if (bodyText.trim() !== "") {
        try {
          jsonBody = JSON.parse(bodyText)
        } catch {
          jsonBody = undefined
        }
      }
      const request: SyntheticFetchRequest = {
        url,
        method: (init?.method ?? "GET").toUpperCase(),
        headers,
        body: bodyText,
        json: jsonBody,
      }
      const urlObj = new URL(url)
      const resolved = workspaceFor(request, urlObj, state)
      if (resolved === undefined) return new Response(JSON.stringify({ error_code: "UNAUTHORIZED" }), { status: 401 })
      const context = contextFor(resolved.alias, currentMethod, (effect) => effects.push(effect))
      const response = await handle(request, context, state)
      return new Response(response.body === undefined ? null : JSON.stringify(response.body), {
        status: response.status ?? 200,
        headers: response.headers ?? { "content-type": "application/json" },
      })
    },
    setCurrentMethod(method: string | undefined) {
      currentMethod = method
    },
    setUsageLogPath(path: string | undefined) {
      usageLogPath = path
    },
    setUsageMicros(micros: number) {
      usageMicros = micros
    },
  }
}

export type SyntheticBackend = ReturnType<typeof createSyntheticBackend>

export function createSyntheticDatabricksFixture(options: {
  readonly backend?: SyntheticBackend
  readonly aliases?: readonly ("work" | "personal")[]
} = {}): { fixture: SyntheticProviderFixture; backend: SyntheticBackend } {
  const backend = options.backend ?? createSyntheticBackend()
  const aliases = options.aliases ?? ["work", "personal"]
  const accounts = [
      {
        alias: "work",
        profile: {
          mode: "pat",
          host: WORK_HOST,
          tokenEnv: "DATABRICKS_SYNTHETIC_WORK_AUTH",
          warehouse: "wh-work",
          catalog: "main",
          schema: "default",
          maxSavedReadsPerDay: 20,
          maxRunSize: "Small",
          features: ["jobs", "workspace", "files"],
        },
        credential: WORK_CREDENTIAL,
      },
      {
        alias: "personal",
        profile: {
          mode: "pat",
          host: PERSONAL_HOST,
          tokenEnv: "DATABRICKS_SYNTHETIC_PERSONAL_AUTH",
          warehouse: "wh-personal",
          catalog: "main",
          schema: "default",
          maxSavedReadsPerDay: 20,
          maxRunSize: "Small",
          features: ["jobs", "workspace", "files"],
        },
        credential: PERSONAL_CREDENTIAL,
      },
  ].filter((account) => aliases.includes(account.alias as "work" | "personal"))
  const fixture = syntheticProviderFixture({
    plugin: "databricks",
    accounts,
    state: backend.state as unknown as Record<string, unknown>,
    inputs: {
      probe: {},
      catalog: {},
      events_list: { source: "queries", limit: 1 },
      table: { name: "main.default.orders", sample: 1, warehouse: "wh-work" },
      explain: { sql: "SELECT * FROM main.default.orders", warehouse: "wh-work" },
      query: { sql: "SELECT * FROM main.default.orders", warehouse: "wh-work" },
      profile: { table: "main.default.orders", columns: ["id"], warehouse: "wh-work" },
      saved_read: { scope: { queries: [SAVED_QUERY_BINDING] } },
      plan_write: { sql: "CREATE TABLE main.default.new_orders (id INT)", warehouse: "wh-work" },
      plan_delete: { sql: "DROP TABLE main.default.orders", warehouse: "wh-work" },
      plan_share: { sql: "GRANT SELECT ON TABLE main.default.orders TO analysts", warehouse: "wh-work" },
      plan_export: { sql: "CREATE TABLE main.default.exported LOCATION '/tmp/orders' AS SELECT 1", warehouse: "wh-work" },
      plan_run: { job: { jobId: 42 } },
      plan_admin: { warehouse: { id: "wh-edit", edit: { size: "Medium" } }, reason: "Resize for the nightly load." },
      plan_save: { sql: "SELECT 1", warehouse: "wh-work", path: ".databricks/results/orders.csv" },
      plan_cancel: { statementId: "stmt-running" },
      plan_stop: { warehouse: "wh-stop" },
      plan_start: { warehouse: "wh-start", wait: 0 },
      accounts_add: { alias: "a0123456789ab", profile: {}, label: "Dynamic workspace" },
      accounts_remove: { alias: "a0123456789ab" },
    },
    fetch: backend.fixtureFetch,
  })
  return { fixture, backend }
}

export function auditCount(state: SyntheticState, alias: "work" | "personal", operation?: string): number {
  return state.workspaces[alias].audit.filter((entry) => operation === undefined || entry.operation === operation).length
}

export function expectedIdsFor(alias: "work" | "personal"): { queries: string[]; runs: string[] } {
  const host = alias === "work" ? "dbc-work.cloud.databricks.com" : "dbc-personal.cloud.databricks.com"
  return alias === "work"
    ? { queries: [`${host}:stmt-work-1`, `${host}:stmt-work-2`], runs: [`${host}:101`, `${host}:102`] }
    : { queries: [`${host}:stmt-personal-1`, `${host}:stmt-personal-2`], runs: [`${host}:201`, `${host}:202`] }
}
