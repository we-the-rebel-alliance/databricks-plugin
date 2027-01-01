/**
 * Support for focused offline proof of the programmatic Databricks fixture through a real embedded OpenCode 2.6.7
 * host and a byte-checked packed entry. The tarball is produced offline with `npm pack --ignore-scripts`; the extracted
 * `dist/index.js` bytes are compared with the committed bundle before import. Activation queues with `resume: false`,
 * propagates setup failures and verifies no model turn starts. The entry's options, storage and integration are
 * supplied by the wrapper, and its provider fetch is served by the fixture's actual factory callback with ordered
 * attempts, effects and request records. No install, registry, provider network, model or live credential is used.
 */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath, pathToFileURL } from "node:url"
import type { PermissionRule } from "@we-the-rebel-alliance/plugin-contract/access"
import type {
  SyntheticAccountSpec,
  SyntheticAskProbe,
  SyntheticEffect,
  SyntheticEffectInput,
  SyntheticExpectedEffect,
  SyntheticFetchRequest,
  SyntheticFetchResponse,
  SyntheticPromptRecord,
  SyntheticProviderContext,
  SyntheticProviderFixture,
  SyntheticRequestRecord,
} from "@we-the-rebel-alliance/plugin-contract/conformance"
import { createHostExecution, openExecutionJournal } from "@we-the-rebel-alliance/plugin-contract/execution"
import { createHostRegistration } from "@we-the-rebel-alliance/plugin-contract/register"
import { createHostRuntime, setJournalNow, type HostRuntime } from "../unit/host-runtime.js"
import {
  DATABRICKS_PERSONAL_CREDENTIAL,
  DATABRICKS_PERSONAL_TOKEN_ENV,
  DATABRICKS_WORK_CREDENTIAL,
  DATABRICKS_WORK_TOKEN_ENV,
  databricksFixtureAdapters,
  type DatabricksFixtureAlias,
  type DatabricksFixtureState,
} from "./synthetic-fixture.js"

export const ROOT = fileURLToPath(new URL("../..", import.meta.url))

export interface PackedDatabricksEntry {
  readonly root: string
  readonly directory: string
  readonly pluginImport: string
  readonly bytes: number
  readonly sha256: string
  readonly files: readonly string[]
}

/** Build the tarball offline, verify and extract it, and prove the packed entry bytes equal the committed bundle. */
export function preparePackedDatabricksEntry(): PackedDatabricksEntry {
  const root = mkdtempSync(join(tmpdir(), "databricks-fixture-pack-"))
  const packed = JSON.parse(
    execFileSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", root], { cwd: ROOT, encoding: "utf8" }),
  )[0] as { filename: string; files: { path: string }[] }
  const archive = join(root, packed.filename)
  const extractRoot = join(root, "extract")
  mkdirSync(extractRoot, { recursive: true })
  execFileSync("tar", ["-xzf", archive, "-C", extractRoot])
  const directory = join(extractRoot, "package")
  symlinkSync(join(ROOT, "node_modules"), join(extractRoot, "node_modules"), "dir")
  const committed = readFileSync(join(ROOT, "dist", "index.js"))
  const packedEntry = readFileSync(join(directory, "dist", "index.js"))
  const sha256 = createHash("sha256").update(committed).digest("hex")
  if (createHash("sha256").update(packedEntry).digest("hex") !== sha256) {
    throw new Error("the packed dist/index.js bytes differ from the committed bundle")
  }
  const pkg = JSON.parse(readFileSync(join(directory, "package.json"), "utf8")) as {
    exports?: Record<string, string>
    capabilities?: { plugin?: { name?: string } }
  }
  if (pkg.exports?.["./server"] !== "./dist/index.js" || pkg.capabilities?.plugin?.name !== "databricks") {
    throw new Error("the packed package does not export the Databricks server entry")
  }
  return {
    root,
    directory,
    pluginImport: pathToFileURL(join(directory, "dist", "index.js")).href,
    bytes: packedEntry.length,
    sha256,
    files: packed.files.map((file) => file.path).sort(),
  }
}

export function disposePackedDatabricksEntry(entry: PackedDatabricksEntry): void {
  rmSync(entry.root, { recursive: true, force: true })
}

let entryCounter = 0
let invocationCounter = 0

export interface PromptedAsk {
  readonly action: string
  readonly resources: readonly string[]
  readonly decision: "approve" | "deny"
  readonly probe: SyntheticAskProbe
}

export interface FixtureCallOptions {
  readonly rules?: readonly PermissionRule[] | undefined
  readonly askProbe?: SyntheticAskProbe | undefined
  readonly sessionID?: string | undefined
  readonly beforeReply?: ((ask: PromptedAsk) => void) | undefined
}

export interface FixtureInvokeOptions extends FixtureCallOptions {
  readonly codemode?: boolean | undefined
}

export type FixtureRpcAnswer =
  | { readonly ok: true; readonly output: unknown }
  | { readonly ok: false; readonly code: string; readonly message: string }

export interface FixtureSyntheticView {
  readonly plugin: string
  readonly accounts: readonly SyntheticAccountSpec[]
  readonly inputs: Readonly<Record<string, Readonly<Record<string, unknown>>>>
  readonly expectedEffects: Readonly<Record<string, SyntheticExpectedEffect>>
  readonly state: Record<string, unknown>
  readonly effects: readonly SyntheticEffect[]
  readonly requests: readonly SyntheticRequestRecord[]
  readonly prompts: readonly SyntheticPromptRecord[]
  readonly mcpCalls: readonly never[]
  readonly providerErrors: readonly string[]
  readonly mcpTools: readonly never[]
  readonly hasMcpBackend: boolean
  stateSnapshot(): string
  resetState(): void
}

export interface RecordedTool {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly namespace: string
  readonly permission: string
  readonly input: unknown
  readonly output: unknown
  readonly codemode: boolean | { readonly pinned?: boolean; readonly description?: string; readonly input?: unknown; readonly output?: unknown }
}

export interface DatabricksHostRun {
  readonly host: "embedded-sdk"
  readonly version: string
  readonly entry: string
  readonly definition: { readonly id: string }
  readonly tools: readonly RecordedTool[]
  readonly rpc: { readonly id: string; readonly methods: readonly string[]; readonly events: readonly string[] } | undefined
  readonly refusal: string | undefined
  readonly failure: string | undefined
  readonly synthetic: FixtureSyntheticView
  readonly promptedAsks: readonly PromptedAsk[]
  readonly providerRefusals: readonly string[]
  call(method: string, input: unknown, options?: FixtureCallOptions): Promise<FixtureRpcAnswer>
  invokeTool(permission: string, input: unknown, options?: FixtureInvokeOptions): Promise<FixtureRpcAnswer>
  session(rules: readonly PermissionRule[]): Promise<string>
  close(): Promise<void>
}

export interface OpenFixtureHostOptions {
  readonly packed: PackedDatabricksEntry
  readonly fixture: SyntheticProviderFixture
  readonly runtime?: HostRuntime
  readonly storageFile?: string | undefined
  readonly options?: Readonly<Record<string, unknown>> | undefined
  readonly nowFile?: string | undefined
  readonly registrar?: "cost" | "stock" | "original" | undefined
  readonly timeoutMs?: number | undefined
}

export interface OpenedFixtureHost {
  readonly run: DatabricksHostRun
  readonly runtime: HostRuntime
  readonly entry: string
  close(): Promise<void>
}

interface OpencodeLike {
  readonly plugin: {
    list(input: { readonly location: { readonly directory: string } }): Promise<{
      readonly data: readonly { readonly id?: string; readonly state?: { readonly status?: string; readonly error?: string } }[]
    }>
  }
  readonly permission: {
    list(input: { readonly sessionID: string }): Promise<unknown>
    reply(input: Record<string, unknown>): Promise<unknown>
  }
  readonly sessions: {
    create(input: Record<string, unknown>): Promise<{ readonly id: string }>
    prompt(input: Record<string, unknown>): Promise<unknown>
  }
  readonly rpc: { call(input: Record<string, unknown>): Promise<{ readonly output?: unknown } | undefined> }
  readonly events: { subscribe(input: { readonly signal?: AbortSignal }): AsyncIterable<Record<string, unknown>> }
  close(): Promise<void>
}

const DEFAULT_ENV = {
  [DATABRICKS_WORK_TOKEN_ENV]: DATABRICKS_WORK_CREDENTIAL,
  [DATABRICKS_PERSONAL_TOKEN_ENV]: DATABRICKS_PERSONAL_CREDENTIAL,
}

const clone = <T>(value: T): T => structuredClone(value)
const isPlain = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)
const nativeDateNow = Date.now.bind(Date)
const nativeFetch = globalThis.fetch
let activeClockReader: (() => number) | undefined
let activeFetchHandler: ((input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) | undefined
const fixtureHostDateNow = (): number => activeClockReader?.() ?? nativeDateNow()
const fixtureHostFetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
  activeFetchHandler === undefined ? nativeFetch(input, init) : activeFetchHandler(input, init)
Date.now = fixtureHostDateNow
globalThis.fetch = fixtureHostFetch as typeof globalThis.fetch

function bodyText(body: unknown): string {
  if (body === undefined || body === null) return ""
  if (typeof body === "string") return body
  if (body instanceof URLSearchParams) return body.toString()
  if (body instanceof ArrayBuffer) return Buffer.from(body).toString("utf8")
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString("utf8")
  try {
    return JSON.stringify(body) ?? String(body)
  } catch {
    return String(body)
  }
}

function isEmbeddedSdkFetch(target: string): boolean {
  try {
    const parsed = new URL(target)
    if (parsed.hostname === "opencode.ai" || parsed.hostname.endsWith(".opencode.ai")) return true
    if ((parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") && ["1234", "11434", "8000"].includes(parsed.port)) return true
  } catch {
    // A malformed URL is left to the synthetic fixture transport to refuse.
  }
  return false
}

function errorCode(error: unknown, message: string): string {
  const held = error as { readonly data?: { readonly code?: unknown }; readonly code?: unknown; readonly type?: unknown; readonly _tag?: unknown; readonly error?: { readonly _tag?: unknown } } | undefined
  if (typeof held?.data?.code === "string" && held.data.code !== "") return held.data.code
  if (typeof held?.code === "string" && held.code !== "") return held.code
  if (typeof held?.type === "string" && held.type !== "") return held.type
  const leading = /^([A-Z][A-Z0-9_]*): /.exec(message)?.[1]
  if (leading !== undefined) return leading
  for (const holder of [held, held?.error]) {
    const tag = typeof holder === "object" && holder !== null ? holder._tag : undefined
    if (tag === "Permission.BlockedError" || tag === "Permission.DeclinedError" || tag === "Permission.CorrectedError") return "PERMISSION_DENIED"
  }
  if (/declined|permission denied|denied/i.test(message)) return "PERMISSION_DENIED"
  return "UNAVAILABLE"
}

function toolOf(registration: Record<string, unknown>, namespaceName: string): RecordedTool {
  const options = isPlain(registration["options"]) ? registration["options"] : {}
  const codemode = options["codemode"]
  return {
    id: `${namespaceName}_${String(registration["name"] ?? "")}`,
    name: String(registration["name"] ?? ""),
    description: String(registration["description"] ?? ""),
    namespace: typeof options["namespace"] === "string" ? options["namespace"] : namespaceName,
    permission: typeof options["permission"] === "string" ? options["permission"] : "",
    input: registration["input"],
    output: registration["output"],
    codemode: typeof codemode === "boolean" || (codemode !== null && typeof codemode === "object") ? (codemode as boolean) : false,
  }
}

const permissionRule = (rule: { readonly action: string; readonly resource: string; readonly effect: "allow" | "ask" | "deny" }): PermissionRule => rule

/** Open one real embedded host on the packed Databricks entry with a controlled clock and optional persisted storage. */
export async function openFixtureHost(options: OpenFixtureHostOptions): Promise<OpenedFixtureHost> {
  const runtime = options.runtime ?? createHostRuntime()
  if (options.nowFile !== undefined) setJournalNow(runtime, Number(readFileSync(options.nowFile, "utf8").trim()))
  entryCounter += 1
  const adapters = databricksFixtureAdapters(options.fixture)
  const accounts = options.fixture.accounts ?? []

  let state = clone(options.fixture.state) as unknown as Record<string, unknown>
  const effects: SyntheticEffect[] = []
  const requests: SyntheticRequestRecord[] = []
  const prompts: SyntheticPromptRecord[] = []
  const providerErrors: string[] = []
  const providerRefusals: string[] = []
  const frames: { readonly method?: string; readonly account?: string }[] = []
  const credentials = Object.fromEntries(accounts.flatMap((account) => (account.credential === undefined ? [] : [[account.alias, account.credential]])))
  const activeFrame = (): { readonly method?: string; readonly account?: string } => frames.at(-1) ?? {}

  const accountOfRequest = (headers: Record<string, string>, body: string): string | undefined => {
    const haystack = `${Object.values(headers).join("\n")}\n${body}`
    let best: { readonly alias: string; readonly length: number } | undefined
    for (const [alias, credential] of Object.entries(credentials)) {
      if (haystack.includes(credential) && (best === undefined || credential.length > best.length)) best = { alias, length: credential.length }
    }
    return best?.alias
  }

  const syntheticFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const target = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input)
    if (isEmbeddedSdkFetch(target)) {
      return new Response(JSON.stringify({ error: "models catalog and local model probes are unavailable under the fixture host" }), {
        status: 404,
        headers: { "content-type": "application/json" },
      })
    }
    let url: string
    let method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase()
    let headers: Record<string, string>
    let body: string
    if (input instanceof Request) {
      url = input.url
      method = (init?.method ?? input.method).toUpperCase()
      const bag = new Headers(init?.headers ?? undefined)
      if (init?.headers === undefined) {
        input.headers.forEach((value, key) => {
          bag.set(key, value)
        })
      }
      headers = Object.fromEntries([...bag.entries()].map(([key, value]) => [key.toLowerCase(), value]))
      if (init?.body !== undefined) body = bodyText(init.body)
      else if (method !== "GET" && method !== "HEAD") {
        try {
          body = await input.clone().text()
        } catch {
          body = ""
        }
      } else body = ""
    } else {
      url = typeof input === "string" ? input : input.href
      const bag = new Headers(init?.headers)
      headers = Object.fromEntries([...bag.entries()].map(([key, value]) => [key.toLowerCase(), value]))
      body = bodyText(init?.body)
    }
    let json: unknown
    if (body.trim() !== "") {
      try {
        json = JSON.parse(body)
      } catch {
        json = undefined
      }
    }
    const derived = accountOfRequest(headers, body)
    const request: SyntheticFetchRequest = {
      url,
      method,
      headers,
      body,
      json,
      ...(derived === undefined ? {} : { account: derived }),
    }
    const recordRequest = (entry: SyntheticRequestRecord): void => {
      requests.push(entry)
    }
    const nextState = clone(state) as unknown as DatabricksFixtureState
    const pendingEffects: SyntheticEffectInput[] = []
    const active = activeFrame()
    const context: SyntheticProviderContext = {
      state: nextState as unknown as Record<string, unknown>,
      ...(active.method === undefined ? {} : { method: active.method }),
      ...(derived === undefined && active.account === undefined ? {} : { account: derived ?? active.account }),
      credentials: { ...credentials },
      recordEffect(effect) {
        pendingEffects.push(clone(effect))
      },
    }
    let response: SyntheticFetchResponse
    try {
      response = await adapters.fetch(request, context)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      recordRequest({ url, method, ...(derived === undefined ? {} : { account: derived }), ok: false, error: message.slice(0, 300) })
      throw error
    }
    if (!isPlain(response)) {
      const error = new Error(`UNAVAILABLE: the synthetic fixture returned no response for ${method} ${url}`)
      providerErrors.push(`invalid synthetic response for ${method} ${url}`)
      recordRequest({ url, method, ...(derived === undefined ? {} : { account: derived }), ok: false, error: error.message })
      throw error
    }
    const status = typeof response.status === "number" ? response.status : 200
    if (!Number.isInteger(status) || status < 200 || status > 599) {
      const error = new Error(`UNAVAILABLE: the synthetic fixture answered invalid status ${String(status)} for ${method} ${url}`)
      providerErrors.push(`invalid synthetic status for ${method} ${url}`)
      recordRequest({ url, method, ...(derived === undefined ? {} : { account: derived }), ok: false, error: error.message })
      throw error
    }
    state = nextState as unknown as Record<string, unknown>
    const effectMethod = active.method
    for (const effect of pendingEffects) {
      const account = effect.account ?? active.account ?? derived
      if (account === undefined) {
        providerErrors.push(`effect ${effect.operation} has no active account`)
        continue
      }
      effects.push({
        operation: effect.operation,
        account,
        target: effect.target,
        ...(effectMethod === undefined ? {} : { method: effectMethod }),
        detail: clone(effect.detail ?? {}),
      })
    }
    const responseHeaders: Record<string, string> = {}
    if (isPlain(response.headers)) {
      for (const [key, value] of Object.entries(response.headers)) {
        if (key.toLowerCase() === "content-length") continue
        if (typeof value === "string") responseHeaders[key] = value
      }
    }
    let responseBody: string | null = null
    if (response.body !== undefined && response.body !== null && status !== 204 && status !== 205 && status !== 304) {
      if (typeof response.body === "string") responseBody = response.body
      else {
        responseBody = JSON.stringify(response.body)
        if (!Object.keys(responseHeaders).some((key) => key.toLowerCase() === "content-type")) responseHeaders["content-type"] = "application/json"
      }
    }
    recordRequest({ url, method, ...(derived === undefined ? {} : { account: derived }), status, ok: true })
    return new Response(responseBody, { status, headers: responseHeaders })
  }

  const previousEnv = new Map<string, string | undefined>()
  const originalCwd = process.cwd()
  const clockReader = (): number => Number(readFileSync(runtime.nowFile, "utf8").trim())
  const restore = (): void => {
    if (activeClockReader === clockReader) activeClockReader = undefined
    if (activeFetchHandler === syntheticFetch) activeFetchHandler = undefined
    for (const [name, value] of previousEnv) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    previousEnv.clear()
    try {
      process.chdir(originalCwd)
    } catch {
      // The directory may already have been removed after a failed activation.
    }
  }
  for (const [name, value] of Object.entries(DEFAULT_ENV)) {
    if (!previousEnv.has(name)) previousEnv.set(name, process.env[name])
    process.env[name] = value
  }
  activeFetchHandler = syntheticFetch
  activeClockReader = clockReader
  process.chdir(runtime.dir)

  let storageMap = new Map<string, unknown>()
  const storageFile = options.storageFile
  const readStore = (): Record<string, unknown> => {
    if (storageFile !== undefined) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(storageFile, "utf8"))
        return isPlain(parsed) ? parsed : {}
      } catch {
        return {}
      }
    }
    return Object.fromEntries(storageMap)
  }
  const writeStore = (data: Record<string, unknown>): void => {
    if (storageFile !== undefined) writeFileSync(storageFile, JSON.stringify(data))
    else storageMap = new Map(Object.entries(data))
  }
  const storage = {
    async get(key: string): Promise<unknown> {
      return readStore()[key]
    },
    async set(key: string, value: unknown): Promise<void> {
      const data = readStore()
      data[key] = value
      writeStore(data)
    },
    async remove(key: string): Promise<void> {
      const data = readStore()
      delete data[key]
      writeStore(data)
    },
    async scan(scanOptions: { readonly prefix?: string } = {}): Promise<readonly { readonly key: string; readonly value: unknown }[]> {
      const prefix = typeof scanOptions.prefix === "string" ? scanOptions.prefix : ""
      return Object.entries(readStore())
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, value]) => ({ key, value }))
    },
  }

  let journal: ReturnType<typeof openExecutionJournal> | undefined
  let hostRegistration: ReturnType<typeof createHostRegistration> | undefined
  if (options.registrar !== "stock") {
    journal = openExecutionJournal({ path: runtime.journalPath, now: () => Number(readFileSync(runtime.nowFile, "utf8").trim()) })
    const journalNow = journal
    let measuredCalls = 0
    const ceiling = 10_000_000
    const execution = createHostExecution({
      journal: journalNow,
      authorize(request: {
        readonly plugin: string
        readonly phase: string
        readonly method: string
        readonly planId?: string
        readonly account?: string
        readonly package: string
        readonly action?: string
      }) {
        return {
          operationId: `op:qualification:${request.plugin}:${request.phase}:${request.method}:${request.planId ?? request.account ?? "none"}`,
          package: request.package,
          principal: { actor: { kind: "agent", id: "build" }, onBehalfOf: { kind: "person", id: "acc_qualification" } },
          credential: `credential:${request.account}`,
          policyVersion: "policy:qualification:1",
          authority: { grantRev: 1, scope: "qualification" },
          authorityExpiresAt: 4102444800000,
          targets: {
            package: request.package,
            plugin: request.plugin,
            account: request.account,
            resource: request.action ?? "plugin",
          },
          maxCostUsdMicros: ceiling,
        }
      },
      measurementAvailable: async () => true,
      measure(request) {
        measuredCalls += 1
        return {
          ...request,
          phase: "result",
          complete: true,
          calls: [{ id: `measure-${measuredCalls}`, complete: true, usage: { usd_micros: 0 } }],
          usage: { usd_micros: 0 },
        } as never
      },
    })
    hostRegistration = createHostRegistration({
      execution,
      authenticateInvocation(request: { readonly claimedSessionID: string }) {
        return { sessionID: request.claimedSessionID, agent: "build", consumer: "build", messageID: "msg_qualification_rpc" }
      },
    })
  }
  if (options.registrar === "stock") {
    if (!previousEnv.has("XDG_DATA_HOME")) previousEnv.set("XDG_DATA_HOME", process.env.XDG_DATA_HOME)
    process.env.XDG_DATA_HOME = runtime.dataHome
  }

  const toolExecutors = new Map<string, (input: unknown, context: unknown) => Promise<unknown>>()
  const tools: RecordedTool[] = []
  let rpc: { readonly id: string; readonly methods: readonly string[]; readonly events: readonly string[] } | undefined
  let namespace: { readonly name: string; readonly description?: string } | undefined
  let setupDone = false
  let setupError: unknown
  let closed = false
  let opencode!: OpencodeLike
  const events: { readonly type: string; readonly data: unknown }[] = []
  const hostLogs: string[] = []
  const controller = new AbortController()
  let pump: Promise<void> | undefined
  const promptedAsks: PromptedAsk[] = []

  const outerCleanup = (): void => {
    if (journal !== undefined) {
      try {
        journal.close()
      } catch {
        // The journal may already be closed after a failed activation.
      }
      journal = undefined
    }
    restore()
  }

  try {
    const loaded = (await import(options.packed.pluginImport)) as {
      readonly default?: { readonly id?: unknown; readonly setup?: unknown }
    }
    const definition = loaded.default
    if (definition === undefined || typeof definition.id !== "string" || typeof definition.setup !== "function") {
      throw new Error("the packed Databricks entry exports no Plugin definition")
    }
    const definitionId = definition.id
    const baseSetup = definition.setup as (context: unknown, registration?: unknown) => unknown
    const pluginOptions = {
      ...(options.options ?? {}),
      accounts: Object.fromEntries(accounts.map((account) => [account.alias, account.profile ?? {}])),
    }
    const plugin = {
      id: definitionId,
      async setup(context: unknown): Promise<unknown> {
        try {
          const real = context as Record<PropertyKey, unknown>
          const rawTool = Reflect.get(real, "tool")
          const toolProxy =
            rawTool === undefined
              ? undefined
              : new Proxy(rawTool as object, {
                  get(target, field) {
                    if (field === "transform") {
                      return (callback: (editor: unknown) => unknown) => {
                        const transform = Reflect.get(target, "transform") as (next: (editor: unknown) => unknown) => unknown
                        return transform.call(target, (editor: unknown) => {
                          const proxied = new Proxy(editor as object, {
                            get(editorTarget, editorField) {
                              if (editorField === "namespace") {
                                return (value: { readonly name: string; readonly description?: string }) => {
                                  namespace = value
                                  const method = Reflect.get(editorTarget, "namespace") as (next: unknown) => unknown
                                  return method.call(editorTarget, value)
                                }
                              }
                              if (editorField === "add") {
                                return (registration: Record<string, unknown>) => {
                                  const recorded = toolOf(registration, namespace?.name ?? definitionId)
                                  const at = tools.findIndex((tool) => tool.permission === recorded.permission)
                                  if (at === -1) tools.push(recorded)
                                  else tools[at] = recorded
                                  if (typeof registration["execute"] === "function" && recorded.permission !== "") {
                                    const execute = registration["execute"] as (input: unknown, context: unknown) => Promise<unknown>
                                    toolExecutors.set(recorded.permission, (input, callContext) => execute.call(registration, input, callContext))
                                  }
                                  const add = Reflect.get(editorTarget, "add") as (next: unknown) => unknown
                                  return add.call(editorTarget, registration)
                                }
                              }
                              const value = Reflect.get(editorTarget as object, editorField)
                              return typeof value === "function" ? value.bind(editorTarget) : value
                            },
                          })
                          return callback(proxied)
                        })
                      }
                    }
                    const value = Reflect.get(target, field)
                    return typeof value === "function" ? value.bind(target) : value
                  },
                })
          const rawRpc = Reflect.get(real, "rpc")
          const rpcProxy =
            rawRpc === undefined
              ? undefined
              : new Proxy(rawRpc as object, {
                  get(target, field) {
                    if (field === "register") {
                      return (registration: Record<string, unknown>, handlers: unknown) => {
                        rpc = {
                          id: String(registration["id"] ?? ""),
                          methods: Object.keys((registration["methods"] as Record<string, unknown>) ?? {}),
                          events: Object.keys((registration["events"] as Record<string, unknown>) ?? {}),
                        }
                        const register = Reflect.get(target, "register") as (next: unknown, heldHandlers: unknown) => unknown
                        return register.call(target, registration, handlers)
                      }
                    }
                    const value = Reflect.get(target, field)
                    return typeof value === "function" ? value.bind(target) : value
                  },
                })
          const proxied = new Proxy(real, {
            get(target, property) {
              if (property === "options") return pluginOptions
              if (property === "storage") return storage
              if (property === "tool" && toolProxy !== undefined) return toolProxy
              if (property === "rpc" && rpcProxy !== undefined) return rpcProxy
              return Reflect.get(target, property)
            },
          })
          return hostRegistration === undefined ? baseSetup(proxied) : baseSetup(proxied, hostRegistration.register)
        } catch (error) {
          setupError = error
          throw error
        } finally {
          setupDone = true
        }
      },
    }
    const { OpenCode } = (await import("@opencode/sdk")) as typeof import("@opencode/sdk")
    opencode = (await OpenCode.create({
      plugins: [plugin as never],
      config: { directory: runtime.dir },
      database: { path: join(runtime.dir, `opencode-fixture-${entryCounter}.db`) },
      app: { name: "opencode", version: "2.6.7" },
      models: { fetch: false },
      fs: { filewatcher: false },
      log: { level: "error", emit: (entry: unknown) => hostLogs.push(JSON.stringify(entry)) },
    } as never)) as unknown as OpencodeLike
    pump = (async () => {
      try {
        for await (const event of opencode.events.subscribe({ signal: controller.signal })) {
          events.push({ type: String(event["type"] ?? ""), data: event["data"] })
        }
      } catch {
        // The event subscription ends when the host closes.
      }
    })()
    const activation = await opencode.sessions.create({ location: { directory: runtime.dir }, agent: "build", permissions: [] })
    await opencode.sessions.prompt({
      sessionID: activation.id,
      text: "activate the synthetic Databricks fixture host",
      delivery: "queue",
      resume: false,
    })
    let active = false
    const deadline = nativeDateNow() + 30_000
    while (nativeDateNow() < deadline) {
      if (setupError !== undefined) throw setupError
      const listed = await opencode.plugin.list({ location: { directory: runtime.dir } }).catch(() => undefined)
      const found = listed?.data.find((item) => item.id === definitionId)
      if (found?.state?.status === "failed") throw new Error(`the databricks plugin failed: ${found.state.error}`)
      if (found?.state?.status === "active" && setupDone) {
        active = true
        break
      }
      await sleep(25)
    }
    if (!active) throw new Error("the databricks plugin did not become active in the embedded host")
    await sleep(50)
    const turnEvents = events.filter((event) => /^session\.(?:step|execution|tool|text|reasoning)\./u.test(event.type))
    if (turnEvents.length > 0) throw new Error(`a model turn started during activation: ${JSON.stringify(turnEvents)}`)
  } catch (error) {
    const detail = hostLogs.length === 0 ? "" : `; host log: ${hostLogs.slice(-5).join(" | ")}`
    controller.abort()
    await pump?.catch(() => undefined)
    if (opencode !== undefined) await opencode.close().catch(() => undefined)
    outerCleanup()
    const failure = error instanceof Error ? error : new Error(String(error))
    throw new Error(`${failure.message}${detail}`, { cause: error })
  }

  const withFrame = async <T>(method: string, account: string | undefined, action: () => Promise<T>): Promise<T> => {
    frames.push({ method, ...(account === undefined ? {} : { account }) })
    try {
      return await action()
    } finally {
      frames.pop()
    }
  }

  const permissionRows = (listed: unknown): readonly Record<string, unknown>[] => {
    if (Array.isArray(listed)) return listed.filter(isPlain)
    if (isPlain(listed) && Array.isArray(listed["data"])) return listed["data"].filter(isPlain)
    return []
  }

  const withAsks = async <T>(
    sessionID: string | undefined,
    probe: SyntheticAskProbe,
    beforeReply: ((ask: PromptedAsk) => void) | undefined,
    action: () => Promise<T>,
  ): Promise<T> => {
    if (sessionID === undefined || sessionID === "") return action()
    let done = false
    const seen = new Set<string>()
    let loopError: unknown
    const loop = (async () => {
      while (!done) {
        let listed: unknown
        try {
          listed = await opencode.permission.list({ sessionID })
        } catch {
          break
        }
        for (const raw of permissionRows(listed)) {
          const id = raw["id"]
          if (typeof id !== "string" || seen.has(id)) continue
          seen.add(id)
          const actionName = typeof raw["action"] === "string" ? raw["action"] : ""
          const resources = Array.isArray(raw["resources"]) ? raw["resources"].filter((item): item is string => typeof item === "string") : []
          let decision: "approve" | "deny"
          try {
            decision = adapters.answerAsk({ action: actionName, resources, probe })
          } catch (error) {
            loopError ??= error
            providerErrors.push(error instanceof Error ? error.message : String(error))
            decision = "deny"
          }
          const record: PromptedAsk = { action: actionName, resources, decision, probe }
          promptedAsks.push(record)
          prompts.push({ action: actionName, resources, decision, probe })
          try {
            beforeReply?.(record)
          } catch (error) {
            loopError ??= error
          }
          try {
            await opencode.permission.reply({
              sessionID,
              requestID: id,
              decision: decision === "approve" ? "once" : "reject",
              ...(decision === "deny" ? { message: "The synthetic conformance fixture denied this ask." } : {}),
            })
          } catch {
            // The host may already have closed the request.
          }
        }
        if (!done) await sleep(2)
      }
    })()
    let value: T | undefined
    let actionError: unknown
    let hasValue = false
    try {
      value = await action()
      hasValue = true
    } catch (error) {
      actionError = error
    } finally {
      done = true
      await loop.catch(() => undefined)
    }
    if (loopError !== undefined) throw loopError
    if (!hasValue) throw actionError
    return value as T
  }

  const accountOfInput = (input: unknown): string | undefined => {
    if (!isPlain(input)) return undefined
    const account = input["account"]
    return typeof account === "string" ? account : undefined
  }

  const failureOf = (error: unknown): { readonly code: string; readonly message: string } => {
    const raw = error instanceof Error ? error.message : String(error)
    return { code: errorCode(error, raw), message: raw.slice(0, 500) }
  }

  const synthetic: FixtureSyntheticView = {
    get plugin() {
      return options.fixture.plugin
    },
    get accounts() {
      return options.fixture.accounts ?? []
    },
    get inputs() {
      return options.fixture.inputs ?? {}
    },
    get expectedEffects() {
      return options.fixture.expectedEffects ?? {}
    },
    get state() {
      return state
    },
    get effects() {
      return effects
    },
    get requests() {
      return requests
    },
    get prompts() {
      return prompts
    },
    get mcpCalls() {
      return []
    },
    get providerErrors() {
      return providerErrors
    },
    get mcpTools() {
      return []
    },
    get hasMcpBackend() {
      return false
    },
    stateSnapshot() {
      return JSON.stringify(state)
    },
    resetState() {
      state = clone(options.fixture.state) as unknown as Record<string, unknown>
    },
  }

  const session = async (rules: readonly PermissionRule[]): Promise<string> => {
    const created = await opencode.sessions.create({
      location: { directory: runtime.dir },
      agent: "build",
      permissions: rules.map(permissionRule),
    })
    return created.id
  }

  const call = async (method: string, input: unknown, callOptions: FixtureCallOptions = {}): Promise<FixtureRpcAnswer> => {
    const id = callOptions.sessionID ?? (await session(callOptions.rules ?? []))
    try {
      const answer = await withFrame(method, accountOfInput(input), () =>
        withAsks(id, callOptions.askProbe ?? "normal", callOptions.beforeReply, () =>
          opencode.rpc.call({
            rpcID: "databricks",
            method,
            input: { sessionID: id, input },
            location: { directory: runtime.dir },
          }),
        ),
      )
      return { ok: true, output: answer?.output }
    } catch (error) {
      return { ok: false, ...failureOf(error) }
    }
  }

  const invokeTool = async (permission: string, input: unknown, invokeOptions: FixtureInvokeOptions = {}): Promise<FixtureRpcAnswer> => {
    const executor = toolExecutors.get(permission)
    if (executor === undefined) return { ok: false, code: "UNAVAILABLE", message: `no tool executor registered for ${permission}` }
    const id = invokeOptions.sessionID ?? (await session(invokeOptions.rules ?? []))
    const method = permission.startsWith("databricks.") ? permission.slice("databricks.".length) : permission
    invocationCounter += 1
    try {
      const raw = await withFrame(method, accountOfInput(input), () =>
        withAsks(id, invokeOptions.askProbe ?? "normal", invokeOptions.beforeReply, () =>
          executor(input, {
            sessionID: id,
            agent: "build",
            messageID: "msg_conformance_tool",
            id: `call_conformance_${invocationCounter}`,
            signal: new AbortController().signal,
            codemode: invokeOptions.codemode ?? false,
            progress: async () => undefined,
          }),
        ),
      )
      const output = raw !== null && typeof raw === "object" && "output" in raw ? (raw as { readonly output?: unknown }).output : raw
      return { ok: true, output }
    } catch (error) {
      return { ok: false, ...failureOf(error) }
    }
  }

  const run: DatabricksHostRun = {
    host: "embedded-sdk",
    version: "2.6.7",
    entry: options.packed.pluginImport,
    definition: { id: "databricks" },
    get tools() {
      return tools
    },
    get rpc() {
      return rpc
    },
    refusal: undefined,
    failure: undefined,
    synthetic,
    get promptedAsks() {
      return promptedAsks
    },
    providerRefusals,
    call,
    invokeTool,
    session,
    async close() {
      if (closed) return
      closed = true
      controller.abort()
      await pump?.catch(() => undefined)
      try {
        await opencode.close().catch(() => undefined)
      } finally {
        outerCleanup()
      }
    },
  }

  return {
    run,
    runtime,
    entry: options.packed.pluginImport,
    async close() {
      await run.close()
    },
  }
}

export const ALLOW_ALL = [{ action: "*", resource: "*", effect: "allow" as const }]
export const ASK = (method: string) => [{ action: `databricks.${method}`, resource: "*", effect: "ask" as const }]
export const DENY = (method: string) => [{ action: `databricks.${method}`, resource: "*", effect: "deny" as const }]

export type FixtureAlias = DatabricksFixtureAlias

export function workspaceState(run: DatabricksHostRun): Record<string, unknown> {
  const held = run.synthetic.state as { workspaces?: Record<string, unknown> } | undefined
  return held?.workspaces ?? {}
}
