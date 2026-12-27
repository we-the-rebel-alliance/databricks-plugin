/**
 * A local fake of the Databricks workspace HTTP API for deterministic adapter tests. Nothing here reaches the network:
 * the test injects this fetch into `createDatabricksClient`, drives the real client and handlers, and inspects the
 * recorded requests and the fake's own state. The accounts, hosts, warehouses and ids are invented.
 */
import type { AuthPort, AccountInfo, JobInfo, RunInfo, StatementAnswer, Warehouse } from "../../src/ports.js"
import { DatabricksError } from "../../src/domain/errors.js"

export interface FakeAccount {
  readonly alias: string
  readonly host: string
  readonly token: string
  readonly scopes?: readonly string[]
  readonly me: { readonly id: string; readonly userName: string; readonly displayName?: string }
  readonly warehouses: readonly Warehouse[]
  readonly tables: Readonly<Record<string, { readonly fullName: string; readonly tableType?: string; readonly owner?: string; readonly viewDefinition?: string; readonly columns?: { readonly name: string; readonly type_text: string; readonly nullable?: boolean }[] }>>
  readonly catalogs?: readonly { readonly name: string }[]
  readonly schemas?: Readonly<Record<string, readonly { readonly name: string }[]>>
  readonly queries?: Readonly<Record<string, { readonly id: string; readonly name: string; readonly warehouseId?: string; readonly queryText: string }>>
  readonly jobs?: Readonly<Record<number, JobInfo>>
  readonly runs?: Readonly<Record<number, RunInfo & { readonly tasks?: readonly { readonly taskKey: string; readonly state: string; readonly duration_ms?: number; readonly state_message?: string }[] }>>
  readonly history?: readonly Record<string, unknown>[]
}

export interface RecordedRequest {
  readonly account: string
  readonly method: string
  readonly path: string
  readonly query: Readonly<Record<string, readonly string[]>>
  readonly body: unknown
  readonly authorization: string | null
}

export interface FakeDatabricksOptions {
  readonly accounts: readonly FakeAccount[]
  /** Optional custom statement response; return undefined for the default succeeded answer. */
  readonly onStatement?: (input: { readonly account: string; readonly body: Record<string, unknown>; readonly index: number; readonly baseUrl: string }) => Response | Promise<Response> | undefined
  /** Optional custom response for a path; return undefined to fall through. */
  readonly onRequest?: (input: { readonly account: string; readonly method: string; readonly url: URL; readonly body: unknown; readonly signal?: AbortSignal | null | undefined }) => Response | Promise<Response> | undefined
}

export interface FakeAuthExtras {
  readonly cloud?: AccountInfo["cloud"]
  readonly features?: readonly ("jobs" | "workspace" | "files")[]
  readonly warehouse?: string
  readonly catalog?: string
  readonly schema?: string
}

export function fakeAuth(accounts: readonly FakeAccount[], extras: FakeAuthExtras | Readonly<Record<string, FakeAuthExtras>> = {}): AuthPort {
  const byAlias = new Map(accounts.map((account) => [account.alias, account]))
  const forAccount = (account: FakeAccount): FakeAuthExtras =>
    "alias" in extras || "cloud" in extras || "features" in extras || "warehouse" in extras || "catalog" in extras || "schema" in extras
      ? (extras as FakeAuthExtras)
      : ((extras as Readonly<Record<string, FakeAuthExtras>>)[account.alias] ?? {})
  const info = (account: FakeAccount): AccountInfo => {
    const own = forAccount(account)
    return {
      alias: account.alias,
      mode: "pat",
      host: account.host,
      cloud: own.cloud ?? "aws",
      features: own.features ?? ["jobs", "workspace", "files"],
      ...(own.warehouse ? { warehouse: own.warehouse } : {}),
      ...(own.catalog ? { catalog: own.catalog } : {}),
      ...(own.schema ? { schema: own.schema } : {}),
      enforcement: "identity",
    }
  }
  return {
    accounts: () => accounts.map(info),
    account: (alias) => {
      const account = byAlias.get(alias ?? accounts[0]?.alias ?? "default")
      if (!account) throw new DatabricksError("AUTH_REQUIRED", `No fake account ${String(alias)}.`)
      return info(account)
    },
    token: async (alias) => {
      const account = byAlias.get(alias)
      if (!account) throw new DatabricksError("AUTH_REQUIRED", `No fake account ${alias}.`)
      return { accessToken: account.token, expiresAt: Number.MAX_SAFE_INTEGER, scopes: account.scopes ?? ["sql", "unity-catalog", "query-history", "jobs", "workspace", "files"], host: account.host }
    },
  }
}

function json(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
}

const queryMap = (url: URL): Record<string, string[]> => {
  const result: Record<string, string[]> = {}
  for (const key of new Set(url.searchParams.keys())) result[key] = url.searchParams.getAll(key)
  return result
}

/** One fake workspace API. Each call is recorded with its account, path, query and parsed body. */
export function fakeDatabricks(options: FakeDatabricksOptions) {
  const requests: RecordedRequest[] = []
  const statements = new Map<string, { readonly account: string; readonly body: Record<string, unknown>; answer: StatementAnswer; readonly canceled: { value: boolean } }>()
  const started: string[] = []
  const stopped: string[] = []
  const edited: string[] = []
  const runNowBodies: Record<string, unknown>[] = []
  const submitRunBodies: Record<string, unknown>[] = []
  const cancelledRuns: number[] = []
  const statementsSubmitted: Record<string, unknown>[] = []
  const warehouses = new Map<string, Warehouse[]>()
  const warehouseById = new Map<string, Warehouse>()
  let statementCounter = 0

  for (const account of options.accounts) {
    warehouses.set(account.alias, account.warehouses.map((warehouse) => ({ ...warehouse })))
    for (const warehouse of account.warehouses) warehouseById.set(`${account.alias}:${warehouse.id}`, { ...warehouse })
  }
  const accountByToken = new Map(options.accounts.map((account) => [account.token, account]))
  const accountByHost = new Map(options.accounts.map((account) => [new URL(account.host).hostname, account]))

  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
    const authorization = new Headers(init?.headers).get("authorization")
    const token = authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : undefined
    const account = (token === undefined ? undefined : accountByToken.get(token)) ?? accountByHost.get(url.hostname)
    if (!account) return json(401, { error_code: "UNAUTHORIZED", message: "unknown fake workspace or token" })
    const method = (init?.method ?? "GET").toUpperCase()
    let body: unknown = init?.body
    if (typeof body === "string" && body !== "") {
      try {
        body = JSON.parse(body)
      } catch {
        // Keep non-JSON text as text.
      }
    }
    requests.push({ account: account.alias, method, path: url.pathname, query: queryMap(url), body, authorization: authorization ?? null })
    const custom = await options.onRequest?.({ account: account.alias, method, url, body, signal: init?.signal })
    if (custom !== undefined) return custom

    if (method === "GET" && url.pathname === "/api/2.0/preview/scim/v2/Me") {
      return json(200, { id: account.me.id, userName: account.me.userName, ...(account.me.displayName ? { displayName: account.me.displayName } : {}) })
    }

    if (url.pathname === "/api/2.0/sql/warehouses" && method === "GET") return json(200, { warehouses: account.warehouses.map((warehouse) => warehouseWire(warehouse)) })
    const warehouseMatch = /^\/api\/2\.0\/sql\/warehouses\/([^/]+)(?:\/(start|stop|edit))?$/u.exec(url.pathname)
    if (warehouseMatch) {
      const id = decodeURIComponent(warehouseMatch[1]!)
      const current = warehouseById.get(`${account.alias}:${id}`)
      if (!current) return json(404, { error_code: "RESOURCE_DOES_NOT_EXIST", message: "no warehouse" })
      if (method === "GET" && warehouseMatch[2] === undefined) return json(200, warehouseWire(current))
      if (method === "POST" && warehouseMatch[2] === "start") {
        started.push(`${account.alias}:${id}`)
        warehouseById.set(`${account.alias}:${id}`, { ...current, state: "RUNNING" })
        return json(200, {})
      }
      if (method === "POST" && warehouseMatch[2] === "stop") {
        stopped.push(`${account.alias}:${id}`)
        warehouseById.set(`${account.alias}:${id}`, { ...current, state: "STOPPED" })
        return json(200, {})
      }
      if (method === "POST" && warehouseMatch[2] === "edit") {
        edited.push(`${account.alias}:${id}`)
        const edit = (body ?? {}) as Record<string, unknown>
        warehouseById.set(`${account.alias}:${id}`, {
          ...current,
          ...(typeof edit.cluster_size === "string" ? { clusterSize: edit.cluster_size } : {}),
          ...(typeof edit.auto_stop_mins === "number" ? { autoStopMins: edit.auto_stop_mins } : {}),
          ...(typeof edit.min_num_clusters === "number" ? { minNumClusters: edit.min_num_clusters } : {}),
          ...(typeof edit.max_num_clusters === "number" ? { maxNumClusters: edit.max_num_clusters } : {}),
        })
        return json(200, {})
      }
    }

    if (url.pathname === "/api/2.0/sql/statements" && method === "POST") {
      const request = (body ?? {}) as Record<string, unknown>
      statementsSubmitted.push(request)
      statementCounter += 1
      const statementId = `stmt-fake-${statementCounter}`
      const custom = await options.onStatement?.({ account: account.alias, body: request, index: statementCounter, baseUrl: account.host })
      if (custom !== undefined) return custom
      const isPathProbe = typeof request.statement === "string" && request.statement.includes("current_path")
      const answer: StatementAnswer = isPathProbe
        ? {
            statementId,
            state: "SUCCEEDED",
            manifest: { columns: [{ name: "current_path", typeName: "STRING", typeText: "string", position: 0 }], totalRowCount: 1 },
            rows: [["system.builtin, system.session"]],
          }
        : {
            statementId,
            state: "SUCCEEDED",
            manifest: { columns: [{ name: "value", typeName: "INT", typeText: "int", position: 0 }], totalRowCount: 1 },
            rows: [["1"]],
          }
      const wire = statementWire(answer)
      statements.set(statementId, { account: account.alias, body: request, answer, canceled: { value: false } })
      return json(200, wire)
    }
    const statementMatch = /^\/api\/2\.0\/sql\/statements\/([^/]+)(?:\/(cancel|result\/chunks\/(\d+)))?$/u.exec(url.pathname)
    if (statementMatch) {
      const id = decodeURIComponent(statementMatch[1]!)
      const stored = statements.get(id)
      if (!stored || stored.account !== account.alias) return json(404, { error_code: "RESOURCE_DOES_NOT_EXIST", message: "no statement" })
      if (method === "POST" && statementMatch[2] === "cancel") {
        stored.canceled.value = true
        stored.answer = { ...stored.answer, state: "CANCELED" }
        return json(200, {})
      }
      if (method === "GET" && statementMatch[2]?.startsWith("result/chunks/")) {
        return json(200, { chunk_index: Number(statementMatch[3]), data_array: stored.answer.rows ?? [], next_chunk_index: undefined })
      }
      if (method === "GET") return json(200, statementWire(stored.canceled.value ? { ...stored.answer, state: "CANCELED" } : stored.answer))
    }

    if (url.pathname === "/api/2.0/sql/history/queries" && method === "GET") {
      const rows = account.history ?? []
      return json(200, { res: rows, next_page_token: undefined })
    }

    if (url.pathname === "/api/2.0/sql/queries" && method === "GET") {
      const queries = Object.values(account.queries ?? {})
      return json(200, { results: queries.map((query) => ({ id: query.id, display_name: query.name, warehouse_id: query.warehouseId, query_text: query.queryText })) })
    }
    const queryMatch = /^\/api\/2\.0\/sql\/queries\/([^/]+)$/u.exec(url.pathname)
    if (queryMatch && method === "GET") {
      const query = account.queries?.[decodeURIComponent(queryMatch[1]!)]
      if (!query) return json(404, { error_code: "RESOURCE_DOES_NOT_EXIST", message: "no query" })
      return json(200, { id: query.id, display_name: query.name, ...(query.warehouseId ? { warehouse_id: query.warehouseId } : {}), query_text: query.queryText })
    }

    if (url.pathname === "/api/2.1/unity-catalog/tables" && method === "GET") {
      const catalog = url.searchParams.get("catalog_name")
      const schema = url.searchParams.get("schema_name")
      const items = Object.values(account.tables)
        .filter((table) => table.fullName.split(".").slice(0, 2).join(".") === `${catalog}.${schema}`)
        .map((table) => ({ name: table.fullName.split(".").at(-1), table_type: table.tableType ?? "MANAGED", full_name: table.fullName }))
      return json(200, { tables: items })
    }
    const tableMatch = /^\/api\/2\.1\/unity-catalog\/tables\/(.+)$/u.exec(url.pathname)
    if (tableMatch && method === "GET") {
      const name = decodeURIComponent(tableMatch[1]!)
      const table = account.tables[name]
      if (!table) return json(404, { error_code: "RESOURCE_DOES_NOT_EXIST", message: "no table" })
      return json(200, {
        full_name: table.fullName,
        table_type: table.tableType ?? "MANAGED",
        owner: table.owner,
        view_definition: table.viewDefinition,
        columns: (table.columns ?? [{ name: "id", type_text: "int", nullable: true }]).map((column, index) => ({ name: column.name, type_text: column.type_text, nullable: column.nullable ?? true, position: index })),
      })
    }
    if (url.pathname === "/api/2.1/unity-catalog/catalogs" && method === "GET") {
      return json(200, { catalogs: (account.catalogs ?? []).map((item) => ({ name: item.name })) })
    }
    if (url.pathname === "/api/2.1/unity-catalog/schemas" && method === "GET") {
      const catalog = url.searchParams.get("catalog_name") ?? ""
      return json(200, { schemas: (account.schemas?.[catalog] ?? []).map((item) => ({ name: item.name })) })
    }
    if (url.pathname === "/api/2.1/unity-catalog/functions" && method === "GET") return json(200, { functions: [] })
    if (url.pathname === "/api/2.1/unity-catalog/volumes" && method === "GET") return json(200, { volumes: [] })
    if (url.pathname === "/api/2.1/unity-catalog/models" && method === "GET") return json(200, { registered_models: [] })
    if (url.pathname.startsWith("/api/2.1/unity-catalog/effective-permissions/") && method === "GET") return json(200, { privilege_assignments: [] })
    if (url.pathname === "/api/2.1/unity-catalog/tag-assignments" && method === "GET") return json(200, { tag_assignments: [] })
    if (url.pathname === "/api/2.1/unity-catalog/current-metastore-assignment" && method === "GET") return json(200, { default_catalog_name: "main" })

    if (url.pathname === "/api/2.2/jobs/list" && method === "GET") {
      return json(200, { jobs: Object.values(account.jobs ?? {}).map((job) => ({ job_id: job.jobId, settings: { name: job.name }, creator_user_name: job.creatorUserName })), next_page_token: undefined })
    }
    if (url.pathname === "/api/2.2/jobs/get" && method === "GET") {
      const jobId = Number(url.searchParams.get("job_id"))
      const job = account.jobs?.[jobId]
      if (!job) return json(404, { error_code: "RESOURCE_DOES_NOT_EXIST", message: "no job" })
      return json(200, { job_id: job.jobId, settings: { name: job.name, timeout_seconds: job.timeoutSeconds, tasks: job.tasks.map((task) => ({ task_key: task.taskKey })) }, creator_user_name: job.creatorUserName })
    }
    if (url.pathname === "/api/2.2/jobs/runs/list" && method === "GET") {
      const jobId = url.searchParams.get("job_id")
      const runs = Object.values(account.runs ?? {}).map(runWire).filter((run) => jobId === null || String(run.job_id) === jobId)
      return json(200, { runs, next_page_token: undefined })
    }
    if (url.pathname === "/api/2.2/jobs/runs/get" && method === "GET") {
      const runId = Number(url.searchParams.get("run_id"))
      const run = account.runs?.[runId]
      if (!run) return json(404, { error_code: "RESOURCE_DOES_NOT_EXIST", message: "no run" })
      return json(200, { ...runWire(run), tasks: (run.tasks ?? []).map((task) => ({ task_key: task.taskKey, state: { life_cycle_state: task.state, state_message: task.state_message }, execution_duration: task.duration_ms })) })
    }
    if (url.pathname === "/api/2.2/jobs/runs/get-output" && method === "GET") {
      return json(200, { notebook_output: { result: "fake run output" } })
    }
    if (url.pathname === "/api/2.2/jobs/run-now" && method === "POST") {
      runNowBodies.push((body ?? {}) as Record<string, unknown>)
      return json(200, { run_id: 700 + runNowBodies.length })
    }
    if (url.pathname === "/api/2.2/jobs/runs/submit" && method === "POST") {
      submitRunBodies.push((body ?? {}) as Record<string, unknown>)
      return json(200, { run_id: 800 + submitRunBodies.length })
    }
    if (url.pathname === "/api/2.2/jobs/runs/cancel" && method === "POST") {
      cancelledRuns.push(Number(((body ?? {}) as Record<string, unknown>).run_id))
      return json(200, {})
    }
    if (url.pathname === "/api/2.0/workspace/list" && method === "GET") return json(200, { objects: [] })
    if (url.pathname === "/api/2.0/workspace/export" && method === "GET") return json(200, { content: Buffer.from("print('fake')").toString("base64") })
    if (url.pathname.startsWith("/api/2.0/fs/directories/") && method === "GET") return json(200, { contents: [] })

    return json(404, { error_code: "RESOURCE_DOES_NOT_EXIST", message: `fake API has no route ${method} ${url.pathname}` })
  }

  return {
    fetch: fetchImpl as typeof globalThis.fetch,
    requests,
    state: {
      started,
      stopped,
      edited,
      runNowBodies,
      submitRunBodies,
      cancelledRuns,
      statementsSubmitted,
      statements,
      seedStatement: (alias: string, statementId: string, answer: StatementAnswer, body: Record<string, unknown> = {}) => {
        statements.set(statementId, { account: alias, body, answer, canceled: { value: false } })
      },
      warehouses,
      warehouse: (alias: string, id: string) => warehouseById.get(`${alias}:${id}`),
      setWarehouse: (alias: string, warehouse: Warehouse) => {
        warehouseById.set(`${alias}:${warehouse.id}`, warehouse)
      },
    },
  }
}

function warehouseWire(warehouse: Warehouse): Record<string, unknown> {
  return {
    id: warehouse.id,
    name: warehouse.name,
    state: warehouse.state,
    warehouse_type: warehouse.warehouseType,
    enable_serverless_compute: warehouse.serverless,
    cluster_size: warehouse.clusterSize,
    auto_stop_mins: warehouse.autoStopMins,
    min_num_clusters: warehouse.minNumClusters,
    max_num_clusters: warehouse.maxNumClusters,
    ...(warehouse.numClusters === undefined ? {} : { num_clusters: warehouse.numClusters }),
    ...(warehouse.statementTimeoutSeconds === undefined ? {} : { statement_timeout: warehouse.statementTimeoutSeconds }),
  }
}

function statementWire(answer: StatementAnswer): Record<string, unknown> {
  return {
    statement_id: answer.statementId,
    status: { state: answer.state, ...(answer.error ? { error: { error_code: answer.error.errorCode, message: answer.error.message }, sql_state: answer.error.sqlState } : {}) },
    ...(answer.manifest
      ? {
          manifest: {
            schema: { columns: answer.manifest.columns.map((column) => ({ name: column.name, type_name: column.typeName, type_text: column.typeText, position: column.position })) },
            ...(answer.manifest.totalRowCount === undefined ? {} : { total_row_count: answer.manifest.totalRowCount }),
            ...(answer.manifest.totalChunkCount === undefined ? {} : { total_chunk_count: answer.manifest.totalChunkCount }),
          },
        }
      : {}),
    ...(answer.rows ? { result: { data_array: answer.rows } } : {}),
  }
}

function runWire(run: RunInfo & { readonly tasks?: readonly unknown[] }): Record<string, unknown> {
  return {
    run_id: run.runId,
    job_id: run.jobId,
    run_name: run.runName,
    state: { life_cycle_state: run.state.lifeCycleState, result_state: run.state.resultState },
    start_time: run.startTime,
    end_time: run.endTime,
    creator_user_name: run.creatorUserName,
    trigger: run.triggerType,
    run_type: run.runType,
  }
}
