/**
 * The four control plans: `plan_save`, `plan_cancel`, `plan_stop` and `plan_start`. Each previews one action the
 * plugin could take on an object that already exists, and each commits through the method its class already had
 * (`save`, `cancel`, `stop`, `start`), which now takes only `{ planId }`.
 *
 * A plan writes nothing: it reads what the action depends on and answers the preview a person confirms. Where a commit
 * would refuse (a stopped warehouse, a statement that already finished, other users' statements on a warehouse, a start
 * the policy forbids, a file that exists), the plan refuses with the same code and shows the same reason, so nobody
 * confirms an action the plugin would then decline.
 */
import { createHash } from "node:crypto"
import { DatabricksError } from "../../domain/errors.js"
import { bytesOf } from "../../options.js"
import { describe as describeWarehouse, dbuPerHour, kindOf, minStartUsdMicros, startRefusal, startVerdict, stateClass, usdPerHourMicros } from "../../provider/guards/warehouse.js"
import { planCostFor, startPreviewCost, statementPreviewCost, type PreviewCost } from "../../provider/guards/spend.js"
import { checkStatementBudget } from "../../provider/guards/budget.js"
import { usdOfMicros } from "../../provider/cost.js"
import { toStatementParameters, waitWithinLimit } from "../reads/context.js"
import { resolveTarget, type SaveFormat } from "../save/paths.js"
import type { Warehouse } from "../../ports.js"
import type { Handler } from "../types.js"
import { controlPlan } from "./control.js"
import { checkCancel } from "./cancel.js"
import { accountOf } from "./context.js"
import { checkStop } from "./stop.js"

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex")

function warehousePreview(warehouse: Warehouse, options: Parameters<typeof usdPerHourMicros>[1]): {
  id: string
  name: string
  kind: string
  dbuPerHour?: number
  usdPerHourMicros?: number
  usdPerHour?: number
} {
  const dbu = dbuPerHour(warehouse)
  const hourly = usdPerHourMicros(warehouse, options)
  return {
    id: warehouse.id,
    name: warehouse.name,
    kind: kindOf(warehouse),
    ...(dbu === undefined ? {} : { dbuPerHour: dbu }),
    ...(hourly === undefined ? {} : { usdPerHourMicros: hourly, usdPerHour: usdOfMicros(hourly) }),
  }
}

/** The private plan a committed save reads: the read's text, its formats and where the file goes. */
export interface SavePayload {
  readonly sql: string
  readonly params?: readonly { readonly name: string; readonly value: unknown; readonly type?: string }[]
  readonly format: SaveFormat
  readonly path?: string
  readonly overwrite?: boolean
  readonly warehouse: string
  readonly catalog?: string
  readonly schema?: string
}

/** `plan_save`: the read path, the warehouse, the file's path and the format, previewed without sending a statement. */
const planSave: Handler<"plan_save"> = async (input, call, deps) => {
  const account = accountOf(input, deps)
  const format: SaveFormat = input.format ?? "csv"
  const prepared = await deps.reads.prepare(
    {
      account,
      sql: input.sql,
      ...(input.params?.length ? { params: toStatementParameters(input.params) } : {}),
      ...(input.warehouse ? { warehouse: input.warehouse } : {}),
      ...(input.catalog ? { catalog: input.catalog } : {}),
      ...(input.schema ? { schema: input.schema } : {}),
      tool: "plan_save",
      preview: true,
      sessionID: call.sessionID,
      messageID: call.messageID,
      callID: call.id,
    },
    call.signal,
  )
  // An explicit path is checked, and a file already there is refused, before anything runs; a default name needs the
  // statement id, so the preview names the directory and the pattern the commit fills in.
  const explicit =
    input.path === undefined
      ? undefined
      : resolveTarget({ path: input.path, format, statementId: "pending", ...(input.overwrite === undefined ? {} : { overwrite: input.overwrite }) }, deps)
  const where = explicit ?? `the results directory, as <statementId>.${format}`
  const maxRows = deps.options.maxSaveRows
  const maxBytes = bytesOf(deps.options.maxSaveBytes)
  const maxDurationMs = (deps.options.maxRunSeconds + 60) * 1000
  await checkStatementBudget(deps.ledger, deps.options, { account, sessionId: call.sessionID, warehouse: prepared.warehouse, maxDurationMs })
  const cost = statementPreviewCost(prepared.warehouse, deps.options, maxDurationMs, "save")
  const notes = [
    input.overwrite === true ? "An existing file at the path is overwritten." : "A file already at the path refuses the save unless overwrite is true.",
    `At most ${maxRows} rows and ${maxBytes} bytes are written; a larger result removes the partial file.`,
    prepared.warehouse.state === "STARTING"
      ? `The warehouse ${describeWarehouse(prepared.warehouse, deps.options)} is starting; the read waits for it to be running.`
      : `Runs on ${describeWarehouse(prepared.warehouse, deps.options)}; the warehouse is already running.`,
    ...(prepared.pathCheckDeferred ? ["This preview sends no statement; the SQL path check is deferred to paid execution."] : []),
    ...prepared.warnings.map((warning) => warning.message),
  ]
  const payload: SavePayload = {
    sql: input.sql,
    ...(input.params ? { params: input.params } : {}),
    format,
    ...(input.path === undefined ? {} : { path: input.path }),
    ...(input.overwrite === undefined ? {} : { overwrite: input.overwrite }),
    warehouse: prepared.warehouseId,
    ...(prepared.catalog ? { catalog: prepared.catalog } : {}),
    ...(prepared.schema ? { schema: prepared.schema } : {}),
  }
  return controlPlan({
    kind: "save",
    method: "save",
    account,
    payload,
    preview: {
      kind: "save",
      format,
      ...(explicit === undefined ? {} : { path: explicit }),
      rows: maxRows,
      bytes: maxBytes,
      tables: prepared.tables,
      warehouse: warehousePreview(prepared.warehouse, deps.options),
      cost,
      notes,
    },
    changes: [`Writes the result as ${format} under ${where}.`],
    cost: planCostFor(cost, deps.spendAuthority),
    fingerprint: {
      warehouse: prepared.warehouse.id,
      size: prepared.warehouse.clusterSize,
      autoStopMinutes: prepared.warehouse.autoStopMins ?? null,
      format,
      path: explicit ?? "",
      sql: sha256(input.sql),
    },
  })
}

/** `plan_cancel`: who owns the statement or run, and what cancelling it ends, previewed without cancelling anything. */
const planCancel: Handler<"plan_cancel"> = async (input, call, deps) => {
  const account = accountOf(input, deps)
  const target = await checkCancel(
    deps,
    account,
    { ...(input.statementId === undefined ? {} : { statementId: input.statementId }), ...(input.runId === undefined ? {} : { runId: input.runId }) },
    call.signal,
  )
  const what = target.kind === "statement" ? `the statement ${target.id.slice(0, 120)}` : `the run ${target.id}`
  if (target.terminal) {
    throw new DatabricksError(
      "INPUT_INVALID",
      `${what} is ${target.state.toLowerCase()}, so there is nothing to cancel.`,
      target.kind === "statement" ? "Read it with databricks_statement; a finished statement keeps its result for 12 hours." : "Read it with databricks_jobs({ runId }); a finished run is not cancelled.",
    )
  }
  return controlPlan({
    kind: "cancel",
    method: "cancel",
    account,
    payload: { kind: target.kind, id: target.id },
    preview: {
      kind: "cancel",
      target: { kind: target.kind, id: target.id, state: target.state, owner: String(target.owner) },
      notes: [
        target.kind === "statement"
          ? "Cancelling stops the statement; a result it already produced may stay readable for 12 hours."
          : "Databricks cancels a run asynchronously, so it may still be running when the commit answers.",
        "Only work this identity started can be cancelled here; another identity's statement or run refuses the plan.",
      ],
    },
    changes: [`Cancels ${what}, which is ${target.state.toLowerCase()}.`],
    fingerprint: { kind: target.kind, id: String(target.id), owner: String(target.owner), state: target.state },
  })
}

/** `plan_stop`: the warehouse, its price and the statements running on it, previewed without stopping anything. */
const planStop: Handler<"plan_stop"> = async (input, call, deps) => {
  const account = accountOf(input, deps)
  const check = await checkStop(deps, account, input.warehouse, call.signal)
  const warehouse = check.warehouse
  // The same states the commit cannot act on: a stop of a warehouse that is stopping, deleting or deleted has nothing to
  // do, so the plan refuses with the commit's words rather than promising a no-op that would fail later.
  if (check.alreadyStopped === false && (warehouse.state === "STOPPING" || warehouse.state === "DELETING" || warehouse.state === "DELETED")) {
    throw new DatabricksError(
      "INPUT_INVALID",
      `The warehouse ${warehouse.id} is ${String(warehouse.state).toLowerCase()}, so there is nothing to stop.`,
      "Read it with databricks_warehouses; a warehouse already stopping, deleting or deleted needs no stop.",
    )
  }
  const notes = [
    check.alreadyStopped
      ? "It is already stopped, so committing sends nothing and ends no billing."
      : `Stopping ends its idle billing; a later query on it starts it again automatically, so this is not a permanent shutdown.`,
    `${check.foreign} statement${check.foreign === 1 ? "" : "s"} from other identities ${check.foreign === 1 ? "is" : "are"} running on it; this plugin never ends another identity's work.`,
  ]
  return controlPlan({
    kind: "stop",
    method: "stop",
    account,
    payload: { warehouse: warehouse.id },
    preview: {
      kind: "stop",
      warehouse: {
        id: warehouse.id,
        name: warehouse.name,
        state: warehouse.state,
        size: warehouse.clusterSize,
        ...(warehouse.autoStopMins === undefined ? {} : { autoStopMinutes: warehouse.autoStopMins }),
        ...(() => {
          const hourly = usdPerHourMicros(warehouse, deps.options)
          return hourly === undefined ? {} : { usdPerHourMicros: hourly, usdPerHour: usdOfMicros(hourly) }
        })(),
      },
      stopped: check.alreadyStopped,
      notes,
    },
    changes: [check.alreadyStopped ? `Sends nothing: ${warehouse.name} is already stopped.` : `Stops the warehouse ${warehouse.name}, ending its idle billing.`],
    fingerprint: {
      id: warehouse.id,
      state: warehouse.state,
      size: warehouse.clusterSize,
      autoStopMinutes: warehouse.autoStopMins ?? null,
      minClusters: warehouse.minNumClusters ?? null,
      maxClusters: warehouse.maxNumClusters ?? null,
    },
  })
}

/** `plan_start`: the warehouse, the start policy and the bounded start cost, previewed without starting anything. */
const planStart: Handler<"plan_start"> = async (input, call, deps) => {
  const account = accountOf(input, deps)
  const warehouse = await deps.databricks.getWarehouse(account, input.warehouse, call.signal)
  const state = stateClass(warehouse.state)
  const wait = waitWithinLimit(deps, input.wait ?? deps.options.wait)
  const least = minStartUsdMicros(warehouse, deps.options)
  if (state === "hopeless") {
    const refusal = startRefusal(warehouse, deps.options, { allowed: false, reasons: [`it is ${warehouse.state.toLowerCase()}`] })
    throw new DatabricksError(refusal.code, refusal.detail, refusal.next)
  }
  if (state === "startable") {
    const verdict = startVerdict(warehouse, deps.options)
    if (!verdict.allowed) {
      const refusal = startRefusal(warehouse, deps.options, verdict)
      throw new DatabricksError(refusal.code, refusal.detail, refusal.next)
    }
  }
  const cost: PreviewCost = startPreviewCost(warehouse, deps.options)
  const notes = [
    state === "ready"
      ? "It is already running, so committing sends nothing; the warehouse bills while it runs until it auto-stops."
      : state === "starting"
        ? `It is starting; committing waits up to ${wait} seconds for it to be running.`
        : `A start bills from the moment it is accepted until it auto-stops: at least an estimated ${least === undefined ? "unknown amount" : `$${usdOfMicros(least).toFixed(2)}`}, with a conditional upper bound of ${cost.boundUsdMicros === null ? "unknown" : `$${usdOfMicros(cost.boundUsdMicros).toFixed(2)}`}.`,
    cost.boundUsdMicros === null
      ? "The auto-stop or price is unknown or unbounded, so no finite start cost bound exists; the commit asks before starting and bills until the warehouse auto-stops."
      : "Auto-stop is inactivity based, the per-DBU rate has no verified source or date, and no host cost ceiling is available; the commit asks before starting and bills until the warehouse auto-stops.",
    "maxStartSize, maxStartAutoStopMinutes and the serverless requirement are the options that decide whether a start is allowed.",
  ]
  const payload = { warehouse: warehouse.id, wait }
  const fingerprint = {
    id: warehouse.id,
    state: warehouse.state,
    size: warehouse.clusterSize,
    autoStopMinutes: warehouse.autoStopMins ?? null,
    minClusters: warehouse.minNumClusters ?? null,
    maxClusters: warehouse.maxNumClusters ?? null,
    wait,
  }
  return controlPlan({
    kind: "start",
    method: "start",
    account,
    payload,
    preview: {
      kind: "start",
      warehouse: { ...warehousePreview(warehouse, deps.options), state: warehouse.state, size: warehouse.clusterSize, ...(warehouse.autoStopMins === undefined ? {} : { autoStopMinutes: warehouse.autoStopMins }) },
      cost,
      wait,
      notes,
    },
    changes: [state === "ready" ? `Sends nothing: ${warehouse.name} is already running.` : `Starts the warehouse ${warehouse.name}, which bills until it auto-stops.`],
    cost: planCostFor(cost, deps.spendAuthority),
    fingerprint,
  })
}

export { planCancel, planSave, planStart, planStop }
