/**
 * Support for focused offline proof of the programmatic Databricks fixture through the real embedded OpenCode 2.6.7
 * host and a byte-checked packed entry. The tarball is produced offline with `npm pack --ignore-scripts`; the extracted
 * `dist/index.js` bytes are compared with the committed bundle before it is loaded. The entry wrapper supplies a
 * controlled clock file and, when requested, a file-backed host storage so dynamic accounts survive a real host
 * restart. No install, registry, provider network, model or live credential is used.
 */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { createHost, type HostRun, type SyntheticProviderFixture } from "@we-the-rebel-alliance/plugin-contract/kit"
import { manifest } from "../../src/manifest.js"
import { createHostRuntime, setJournalNow, type HostRuntime } from "../unit/host-runtime.js"
import {
  DATABRICKS_PERSONAL_CREDENTIAL,
  DATABRICKS_PERSONAL_TOKEN_ENV,
  DATABRICKS_WORK_CREDENTIAL,
  DATABRICKS_WORK_TOKEN_ENV,
  type DatabricksFixtureAlias,
} from "./synthetic-fixture.js"

export const ROOT = fileURLToPath(new URL("../..", import.meta.url))
const CORE_URL = pathToFileURL(join(ROOT, "test/fixtures/host-entry-core.mjs")).href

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
  const pkg = JSON.parse(readFileSync(join(directory, "package.json"), "utf8")) as { exports?: Record<string, string>; capabilities?: { plugin?: { name?: string } } }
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
  readonly run: HostRun
  readonly runtime: HostRuntime
  readonly entry: string
  close(): Promise<void>
}

const DEFAULT_ENV = {
  [DATABRICKS_WORK_TOKEN_ENV]: DATABRICKS_WORK_CREDENTIAL,
  [DATABRICKS_PERSONAL_TOKEN_ENV]: DATABRICKS_PERSONAL_CREDENTIAL,
}

/** Open one real embedded host on the packed Databricks entry with a controlled clock and optional persisted storage. */
export async function openFixtureHost(options: OpenFixtureHostOptions): Promise<OpenedFixtureHost> {
  const runtime = options.runtime ?? createHostRuntime()
  if (options.nowFile !== undefined) setJournalNow(runtime, Number(readFileSync(options.nowFile, "utf8").trim()))
  entryCounter += 1
  const file = `fixture-entry-${process.pid}-${entryCounter}.mjs`
  const payload = {
    ceiling: 10_000_000,
    env: DEFAULT_ENV,
    registrar: options.registrar ?? "cost",
    journalPath: runtime.journalPath,
    usageLogPath: runtime.usageLogPath,
    measurementLogPath: runtime.measurementLogPath,
    nowFile: runtime.nowFile,
    dataHome: runtime.dataHome,
    cwd: runtime.dir,
  }
  const storageFile = options.storageFile === undefined ? "null" : JSON.stringify(options.storageFile)
  writeFileSync(
    join(runtime.dir, file),
    `import { readFileSync, writeFileSync } from "node:fs"
import plugin from ${JSON.stringify(options.packed.pluginImport)}
import { withHost } from ${JSON.stringify(CORE_URL)}

const nowFile = ${JSON.stringify(runtime.nowFile)}
const storageFile = ${storageFile}
const base = withHost(plugin, ${JSON.stringify(payload)})
function readStore() {
  if (storageFile === null) return {}
  try {
    const parsed = JSON.parse(readFileSync(storageFile, "utf8"))
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}
function writeStore(data) {
  if (storageFile !== null) writeFileSync(storageFile, JSON.stringify(data))
}
const storage = {
  async get(key) { return readStore()[key] },
  async set(key, value) { const data = readStore(); data[key] = value; writeStore(data) },
  async remove(key) { const data = readStore(); delete data[key]; writeStore(data) },
  async scan(options = {}) {
    const data = readStore()
    const prefix = typeof options.prefix === "string" ? options.prefix : ""
    return Object.entries(data).filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value }))
  },
}
export default {
  id: base.id,
  async setup(ctx, registration) {
    const originalNow = Date.now
    Date.now = () => Number(readFileSync(nowFile, "utf8").trim())
    const proxy = new Proxy(ctx, {
      get(target, property) {
        if (property === "storage") return storage
        return Reflect.get(target, property)
      },
    })
    try {
      const cleanup = await base.setup(proxy, registration)
      return async () => {
        try {
          await cleanup?.()
        } finally {
          Date.now = originalNow
        }
      }
    } catch (error) {
      Date.now = originalNow
      throw error
    }
  },
}
`,
  )
  const run = await createHost({
    directory: runtime.dir,
    entry: file,
    version: "2.6.7",
    pluginId: "databricks",
    fixture: options.fixture,
    manifest,
    ...(options.options === undefined ? {} : { options: options.options }),
    timeoutMs: options.timeoutMs ?? 120_000,
  })
  if (run.failure !== undefined || run.refusal !== undefined || run.providerRefusals.length > 0) {
    await run.close().catch(() => undefined)
    throw new Error(`the fixture host did not activate cleanly: ${run.failure ?? run.refusal ?? run.providerRefusals.join("; ")}`)
  }
  return {
    run,
    runtime,
    entry: file,
    async close() {
      await run.close()
    },
  }
}

export const ALLOW_ALL = [{ action: "*", resource: "*", effect: "allow" as const }]
export const ASK = (method: string) => [{ action: `databricks.${method}`, resource: "*", effect: "ask" as const }]
export const DENY = (method: string) => [{ action: `databricks.${method}`, resource: "*", effect: "deny" as const }]

export type FixtureAlias = DatabricksFixtureAlias

export function workspaceState(run: HostRun): Record<string, unknown> {
  const state = run.synthetic?.state as { workspaces: Record<string, unknown> } | undefined
  return state?.workspaces ?? {}
}
