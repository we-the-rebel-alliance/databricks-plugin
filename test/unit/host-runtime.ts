/**
 * Per-test runtime paths for the embedded host: one retained isolated SQLite journal can be reopened across host
 * processes, plus separate synthetic usage and measurement logs and a journal clock file for expiry cases.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

export const ROOT = fileURLToPath(new URL("../..", import.meta.url))
export const CORE_URL = pathToFileURL(join(ROOT, "test/fixtures/host-entry-core.mjs")).href

export interface HostRuntime {
  readonly dir: string
  readonly journalPath: string
  readonly usageLogPath: string
  readonly measurementLogPath: string
  readonly nowFile: string
  readonly dataHome: string
}

let entryCounter = 0

export function createHostRuntime(dir: string = mkdtempSync(join(tmpdir(), "databricks-runtime-"))): HostRuntime {
  const dataHome = join(dir, "data")
  mkdirSync(dataHome, { recursive: true })
  const runtime: HostRuntime = {
    dir,
    journalPath: join(dir, "execution.sqlite"),
    usageLogPath: join(dir, "usage.jsonl"),
    measurementLogPath: join(dir, "measurement.jsonl"),
    nowFile: join(dir, "journal-now.txt"),
    dataHome,
  }
  writeFileSync(runtime.nowFile, String(Date.now()))
  return runtime
}

export function setJournalNow(runtime: HostRuntime, ms: number): void {
  writeFileSync(runtime.nowFile, String(ms))
}

export function writeHostEntry(
  directory: string,
  pluginImport: string,
  options: {
    readonly ceiling?: number
    readonly registrar?: "original" | "stock" | "cost"
    readonly env: Readonly<Record<string, string>>
    readonly runtime?: HostRuntime
  },
): string {
  entryCounter += 1
  const file = `qualification-entry-${process.pid}-${entryCounter}.mjs`
  const payload = {
    ceiling: options.ceiling ?? 10_000_000,
    ...(options.registrar === undefined || options.registrar === "cost" ? {} : { registrar: options.registrar }),
    env: options.env,
    ...(options.runtime === undefined
      ? {}
      : {
          journalPath: options.runtime.journalPath,
          usageLogPath: options.runtime.usageLogPath,
          measurementLogPath: options.runtime.measurementLogPath,
          nowFile: options.runtime.nowFile,
          dataHome: options.runtime.dataHome,
          cwd: options.runtime.dir,
        }),
  }
  writeFileSync(
    join(directory, file),
    `import plugin from ${JSON.stringify(pluginImport)}
import { withHost } from ${JSON.stringify(CORE_URL)}

export default withHost(plugin, ${JSON.stringify(payload)})
`,
  )
  return file
}
