/**
 * The one method table (contract §6): every callable, its class, its operations and the plan/commit pairs. The
 * capabilities manifest in package.json is the source of truth for consumers; this module is the code's view of the
 * same table, and a unit test compares the two so they cannot drift.
 */
export type MethodClass = "read" | "write" | "send" | "share" | "delete" | "export" | "admin"
/** The plan categories: the six change classes, and the four control actions a plan previews and commits. */
export type Category = "write" | "delete" | "share" | "export" | "run" | "admin" | "save" | "cancel" | "stop" | "start"
/** The six categories a statement's text classifies as; the control plans act on an object, not on SQL text. */
export type SqlCategory = "write" | "delete" | "share" | "export" | "run" | "admin"
/** The ten plan methods, one per category. */
export type PlanName = "plan_write" | "plan_delete" | "plan_share" | "plan_export" | "plan_run" | "plan_admin" | "plan_save" | "plan_cancel" | "plan_stop" | "plan_start"

/** The four control plans, whose payload is an object this account already owns rather than SQL text. */
export type Control = "save" | "cancel" | "stop" | "start"
export type Feature = "jobs" | "workspace" | "files"

export interface MethodEntry {
  readonly name: string
  readonly class: MethodClass
  readonly accounts: "optional" | "none"
  readonly operations: readonly string[]
  readonly plans?: true
  /** The plan method this method commits. The contract requires it to name a method with `plans: true`. */
  readonly commits?: PlanName
  readonly effect?: "ask" | "deny"
  readonly description: string
}

const READ_PATH = ["unity-catalog.tables.get", "unity-catalog.functions.get", "sql.warehouses.get"] as const
const CHANGE_PATH = [
  "unity-catalog.tables.get",
  "unity-catalog.tables.list",
  "unity-catalog.schemas.list",
  "unity-catalog.functions.list",
  "unity-catalog.functions.get",
  "unity-catalog.volumes.list",
  "unity-catalog.registered-models.list",
  "sql.warehouses.get",
  "sql.history.queries.list",
] as const

const unique = (values: readonly string[]): string[] => [...new Set(values)]

/** Every read a plan may make; a plan's class is its own, so one list covers the six plan methods. */
const PLAN_OPERATIONS = unique([
  "unity-catalog.tables.get",
  "unity-catalog.schemas.list",
  "unity-catalog.tables.list",
  "unity-catalog.functions.list",
  "unity-catalog.volumes.list",
  "unity-catalog.registered-models.list",
  "sql.warehouses.get",
  "jobs.jobs.get",
  "workspace.objects.list",
])

export const METHODS = [
  {
    name: "status",
    class: "read",
    accounts: "none",
    operations: ["scim.me.get", "sql.warehouses.list", "sql.warehouses.get", "sql.history.queries.list"],
    description: "The plugin's state, host range, account aliases and their sign-in state.",
  },
  {
    name: "accounts_list",
    class: "read",
    accounts: "none",
    operations: [],
    description: "List every configured Databricks account alias with its integration, mode, non-secret connection details and whether its sign-in is active.",
  },
  {
    name: "accounts_add",
    class: "admin",
    accounts: "none",
    effect: "ask",
    operations: [],
    description: "Add a dynamic Databricks account alias at runtime without restarting the plugin. Inputs: optional alias, profile, label and ownerId.",
  },
  {
    name: "accounts_remove",
    class: "admin",
    accounts: "none",
    effect: "ask",
    operations: [],
    description: "Remove one dynamic Databricks account alias at runtime without disturbing sibling accounts. Input: alias.",
  },
  {
    name: "catalog",
    class: "read",
    accounts: "optional",
    operations: ["unity-catalog.catalogs.list", "unity-catalog.schemas.list", "unity-catalog.tables.list", "unity-catalog.functions.list", "unity-catalog.volumes.list"],
    description: "Browse Unity Catalog: catalogs, schemas, then tables, functions and volumes. Free; no warehouse.",
  },
  {
    name: "table",
    class: "read",
    accounts: "optional",
    effect: "ask",
    operations: unique([...READ_PATH, "sql.statements.query"]),
    description: "One table or view: columns, masks, row filter, view definition and dependencies for free; a sample or lineage carries effect ask because the warehouse statement can bill.",
  },
  {
    name: "warehouses",
    class: "read",
    accounts: "optional",
    operations: ["sql.warehouses.list"],
    description: "SQL warehouses you can see, with state, size, auto-stop and an estimated cost per hour.",
  },
  {
    name: "explain",
    class: "read",
    accounts: "optional",
    effect: "ask",
    operations: unique([...READ_PATH, "sql.statements.query"]),
    description: "Validate a read without running it: EXPLAIN of the wrapped query, cancelled by Databricks at 50 seconds. It carries effect ask because the warehouse statement can bill.",
  },
  {
    name: "query",
    class: "read",
    accounts: "optional",
    effect: "ask",
    operations: unique([...READ_PATH, "sql.statements.query"]),
    description: "Run one read-only query through the read path, with row and byte caps, on a running warehouse; it carries effect ask because the warehouse statement bills.",
  },
  {
    name: "statement",
    class: "read",
    accounts: "optional",
    operations: ["sql.statements.get"],
    description: "One statement this account started: its state, error and next result chunk.",
  },
  {
    name: "history",
    class: "read",
    accounts: "optional",
    operations: ["scim.me.get", "sql.history.queries.list"],
    description: "Your own recent statements from Query History: status, type, duration and the start of the SQL.",
  },
  {
    name: "profile",
    class: "read",
    accounts: "optional",
    effect: "ask",
    operations: unique([...READ_PATH, "sql.statements.query"]),
    description: "One aggregate query that summarises chosen columns of a table or query; it carries effect ask because the warehouse statement bills.",
  },
  {
    name: "jobs",
    class: "read",
    accounts: "optional",
    operations: ["jobs.jobs.list", "jobs.runs.list", "jobs.runs.get", "jobs.runs.output.get"],
    description: "Jobs, their runs, and one run's tasks and output.",
  },
  {
    name: "workspace",
    class: "read",
    accounts: "optional",
    operations: ["workspace.objects.list", "workspace.objects.get", "files.directories.list"],
    description: "List workspace folders and notebooks, export a notebook's source, and list volume paths. Never writes.",
  },
  {
    name: "plan_write",
    class: "read",
    accounts: "optional",
    plans: true,
    operations: PLAN_OPERATIONS,
    description: "Plan a write change: resolve its targets, check the warehouse and answer the preview. Sends no statement.",
  },
  {
    name: "plan_delete",
    class: "read",
    accounts: "optional",
    plans: true,
    operations: PLAN_OPERATIONS,
    description: "Plan a delete change: resolve its targets, check the warehouse and answer the preview. Sends no statement.",
  },
  {
    name: "plan_share",
    class: "read",
    accounts: "optional",
    plans: true,
    operations: PLAN_OPERATIONS,
    description: "Plan a share change: resolve its targets, check the warehouse and answer the preview. Sends no statement.",
  },
  {
    name: "plan_export",
    class: "read",
    accounts: "optional",
    plans: true,
    operations: PLAN_OPERATIONS,
    description: "Plan an export change: resolve its targets, check the warehouse and answer the preview. Sends no statement.",
  },
  {
    name: "plan_run",
    class: "read",
    accounts: "optional",
    plans: true,
    operations: PLAN_OPERATIONS,
    description: "Plan a run change: resolve its targets, check the warehouse and answer the preview. Sends no statement.",
  },
  {
    name: "plan_admin",
    class: "read",
    accounts: "optional",
    plans: true,
    operations: PLAN_OPERATIONS,
    description: "Plan an admin change: resolve its targets, check the warehouse and answer the preview. Sends no statement.",
  },
  {
    name: "plan_save",
    class: "read",
    accounts: "optional",
    plans: true,
    operations: unique([...PLAN_OPERATIONS, "sql.statements.query", "sql.statements.get"]),
    description: "Plan a save: resolve the read path and check the path with a bounded cost preview. Sends no statement and writes no file.",
  },
  {
    name: "plan_cancel",
    class: "read",
    accounts: "optional",
    plans: true,
    operations: ["scim.me.get", "sql.history.queries.list", "jobs.runs.get"],
    description: "Plan a cancel: check whose statement or run it is and whether it is still running. Cancels nothing.",
  },
  {
    name: "plan_stop",
    class: "read",
    accounts: "optional",
    plans: true,
    operations: ["sql.warehouses.get", "scim.me.get", "sql.history.queries.list"],
    description: "Plan a stop: read the warehouse and the statements on it, and answer the preview. Stops nothing.",
  },
  {
    name: "plan_start",
    class: "read",
    accounts: "optional",
    plans: true,
    operations: ["sql.warehouses.get"],
    description: "Plan a start: check the start policy and answer the least estimate, conditional bound and unknowns. Starts nothing.",
  },
  {
    name: "events_list",
    class: "read",
    accounts: "optional",
    operations: ["sql.history.queries.list", "scim.me.get", "jobs.runs.list", "jobs.runs.get"],
    description: "The databricks.queries and databricks.runs event sources.",
  },
  {
    name: "saved_read",
    class: "read",
    accounts: "optional",
    effect: "ask",
    operations: ["sql.queries.get", "sql.warehouses.get", "sql.statements.query", "sql.statements.get", "unity-catalog.tables.get", "unity-catalog.functions.get", "scim.me.get"],
    description: "The databricks.saved snapshot: one saved query bound by exact scope and hash on a running warehouse; it carries effect ask because the warehouse statement bills.",
  },
  {
    name: "save",
    class: "export",
    accounts: "optional",
    effect: "ask",
    commits: "plan_save",
    operations: unique([...READ_PATH, "sql.statements.query", "sql.statements.get"]),
    description: "Commit a save plan: run the read and write the full result to a file under the results directory: { planId } only. It carries effect ask before running.",
  },
  {
    name: "write",
    class: "write",
    accounts: "optional",
    effect: "ask",
    commits: "plan_write",
    operations: unique([...CHANGE_PATH, "sql.statements.change"]),
    description: "Commit a write plan: { planId } only. It carries effect ask before running the SQL change.",
  },
  {
    name: "delete",
    class: "delete",
    accounts: "optional",
    effect: "ask",
    commits: "plan_delete",
    operations: unique([...CHANGE_PATH, "sql.statements.change"]),
    description: "Commit a delete plan: { planId } only. It carries effect ask before running the destructive change.",
  },
  {
    name: "share",
    class: "share",
    accounts: "optional",
    effect: "ask",
    commits: "plan_share",
    operations: unique([...CHANGE_PATH, "sql.statements.change"]),
    description: "Commit a share plan (grants, owners, masks, filters, tags): { planId } only. It carries effect ask before running the change.",
  },
  {
    name: "export",
    class: "export",
    accounts: "optional",
    effect: "ask",
    commits: "plan_export",
    operations: unique([...CHANGE_PATH, "sql.statements.change"]),
    description: "Commit an export plan, where data leaves the governed boundary: { planId } only. It carries effect ask before running the change.",
  },
  {
    name: "run",
    class: "delete",
    accounts: "optional",
    effect: "ask",
    commits: "plan_run",
    operations: unique([...CHANGE_PATH, "sql.statements.change", "jobs.jobs.get", "jobs.jobs.runNow", "jobs.runs.submit"]),
    description: "Commit a run plan: a SQL script, EXECUTE IMMEDIATE or CALL, a job run, or a one-time notebook run: { planId } only. It carries effect ask before running.",
  },
  {
    name: "admin",
    class: "admin",
    accounts: "optional",
    effect: "ask",
    commits: "plan_admin",
    operations: unique([...CHANGE_PATH, "sql.statements.change", "sql.warehouses.edit"]),
    description: "Commit an admin plan (connections, credentials, locations, warehouse edits): { planId } only. SQL admin statements carry effect ask and bill; a control-plane warehouse edit is free.",
  },
  {
    name: "cancel",
    class: "write",
    accounts: "optional",
    effect: "ask",
    commits: "plan_cancel",
    operations: ["sql.statements.get", "sql.statements.cancel", "jobs.runs.cancel", "scim.me.get", "sql.history.queries.list", "jobs.runs.get"],
    description: "Commit a cancel plan, cancelling a statement or job run that this account started: { planId } only.",
  },
  {
    name: "stop",
    class: "write",
    accounts: "optional",
    effect: "ask",
    commits: "plan_stop",
    operations: ["sql.warehouses.get", "scim.me.get", "sql.history.queries.list", "sql.warehouses.stop"],
    description: "Commit a stop plan, stopping a SQL warehouse; refused while another user's statement runs on it: { planId } only.",
  },
  {
    name: "start",
    class: "write",
    accounts: "optional",
    effect: "ask",
    commits: "plan_start",
    operations: ["sql.warehouses.get", "sql.warehouses.start"],
    description: "Commit a start plan for a stopped SQL warehouse; it carries effect ask and bills until it auto-stops: { planId } only.",
  },
  {
    name: "probe",
    class: "read",
    accounts: "optional",
    operations: ["scim.me.get"],
    description: "Who the account is, for a source's consent: reads no content.",
  },
  {
    name: "saved_list",
    class: "read",
    accounts: "optional",
    operations: ["sql.queries.list"],
    description: "Your saved SQL queries as id#sha256 options, for binding the databricks.saved source.",
  },
  {
    name: "warehouses_read",
    class: "read",
    accounts: "optional",
    operations: ["sql.warehouses.list"],
    description: "The databricks.warehouses snapshot: every SQL warehouse this identity can see, with its state, size and estimated hourly rate.",
  },
  {
    name: "jobs_read",
    class: "read",
    accounts: "optional",
    operations: ["jobs.jobs.list", "jobs.runs.list"],
    description: "The databricks.jobs snapshot: visible jobs with their creator and the state of their most recent visible run.",
  },
  {
    name: "catalogs_read",
    class: "read",
    accounts: "optional",
    operations: ["unity-catalog.catalogs.list"],
    description: "The databricks.catalogs snapshot: Unity Catalog catalogs this identity can see, with comment and owner.",
  },
] as const satisfies readonly MethodEntry[]

export type MethodName = (typeof METHODS)[number]["name"]

export const METHOD_NAMES: readonly MethodName[] = METHODS.map((method) => method.name)

export const methodOf = (name: MethodName): MethodEntry => METHODS.find((method) => method.name === name)! as unknown as MethodEntry

/** The commit method for each plan category. */
export const COMMIT_TOOL: Readonly<Record<Category, MethodName>> = {
  write: "write",
  delete: "delete",
  share: "share",
  export: "export",
  run: "run",
  admin: "admin",
  save: "save",
  cancel: "cancel",
  stop: "stop",
  start: "start",
}

/** The operations the provider client may name, for the scope table and the tests. */
export const OPERATIONS = [
  "sql.statements.query",
  "sql.statements.get",
  "sql.statements.change",
  "sql.statements.cancel",
  "sql.warehouses.list",
  "sql.warehouses.get",
  "sql.warehouses.start",
  "sql.warehouses.stop",
  "sql.warehouses.edit",
  "sql.history.queries.list",
  "sql.queries.list",
  "sql.queries.get",
  "unity-catalog.catalogs.list",
  "unity-catalog.schemas.list",
  "unity-catalog.tables.list",
  "unity-catalog.tables.get",
  "unity-catalog.table-summaries.list",
  "unity-catalog.functions.list",
  "unity-catalog.functions.get",
  "unity-catalog.volumes.list",
  "unity-catalog.registered-models.list",
  "unity-catalog.effective-permissions.get",
  "unity-catalog.connections.list",
  "unity-catalog.current-metastore-assignment.get",
  "unity-catalog.tag-assignments.list",
  "jobs.jobs.list",
  "jobs.jobs.get",
  "jobs.runs.list",
  "jobs.runs.get",
  "jobs.runs.output.get",
  "jobs.jobs.runNow",
  "jobs.runs.submit",
  "jobs.runs.cancel",
  "workspace.objects.list",
  "workspace.objects.get",
  "files.directories.list",
  "scim.me.get",
] as const

export type Operation = (typeof OPERATIONS)[number]

/** The API scope each operation needs, or `any`. Checked before any call. */
export const SCOPE_OF: Readonly<Record<Operation, string>> = Object.fromEntries(
  OPERATIONS.map((operation) => [
    operation,
    operation.startsWith("sql.history.")
      ? "query-history"
      : operation.startsWith("sql.")
        ? "sql"
        : operation.startsWith("unity-catalog.")
          ? "unity-catalog"
          : operation.startsWith("jobs.")
            ? "jobs"
            : operation.startsWith("workspace.")
              ? "workspace"
              : operation.startsWith("files.")
                ? "files"
                : "any",
  ]),
) as Record<Operation, string>
