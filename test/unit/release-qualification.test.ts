/**
 * Current-tree qualification on the embedded OpenCode 2.6.7 host, original kit registrar, explicit host cost control
 * and retained-SQLite restart. The verified v0.0.10 archive has its own separate suite in historical-release.test.ts.
 */
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { describe, expect, it } from "vitest"
import { createHost, type HostRun } from "@we-the-rebel-alliance/plugin-contract/kit"
import { manifest } from "../../src/manifest.js"
import { writeHostEntry, ROOT, type HostRuntime } from "./host-runtime.js"
import { defineHostRestartSuite } from "./host-restart-suite.js"
import { defineHostQualificationSuite } from "./qualification-suite.js"
import { type createSyntheticDatabricksFixture, PERSONAL_CREDENTIAL, WORK_CREDENTIAL } from "./synthetic-databricks.js"

const ENV = {
  DATABRICKS_SYNTHETIC_WORK_AUTH: WORK_CREDENTIAL,
  DATABRICKS_SYNTHETIC_PERSONAL_AUTH: PERSONAL_CREDENTIAL,
}
const PLUGIN_URL = pathToFileURL(join(ROOT, "dist/index.js")).href

async function openCurrent(
  options: { readonly ceiling?: number; readonly registrar?: "original" | "stock" | "cost" },
  fixture: ReturnType<typeof createSyntheticDatabricksFixture>["fixture"],
  runtime: HostRuntime,
): Promise<HostRun> {
  const entry = writeHostEntry(runtime.dir, PLUGIN_URL, {
    ...(options.ceiling === undefined ? {} : { ceiling: options.ceiling }),
    ...(options.registrar === undefined ? {} : { registrar: options.registrar }),
    env: ENV,
    runtime,
  })
  return createHost({
    directory: runtime.dir,
    entry,
    version: "2.6.7",
    pluginId: "databricks",
    fixture,
    manifest,
    timeoutMs: 120_000,
  })
}

const target = {
  openHost: (fixture: ReturnType<typeof createSyntheticDatabricksFixture>["fixture"], runtime: HostRuntime) => openCurrent({}, fixture, runtime),
  openTightHost: (fixture: ReturnType<typeof createSyntheticDatabricksFixture>["fixture"], runtime: HostRuntime) => openCurrent({ ceiling: 100_000 }, fixture, runtime),
  openOriginalHost: (fixture: ReturnType<typeof createSyntheticDatabricksFixture>["fixture"], runtime: HostRuntime) => openCurrent({ registrar: "original" }, fixture, runtime),
  openStockHost: (fixture: ReturnType<typeof createSyntheticDatabricksFixture>["fixture"], runtime: HostRuntime) => openCurrent({ registrar: "stock" }, fixture, runtime),
}

defineHostQualificationSuite("current release qualification on embedded OpenCode 2.6.7", target)
defineHostRestartSuite("current release restart qualification on embedded OpenCode 2.6.7", target)

describe("current qualification metadata", () => {
  it("keeps the historical archive fixture present for the separate archive proof", async () => {
    const { readFileSync, existsSync } = await import("node:fs")
    const archive = join(ROOT, "test/fixtures/historical-v0.0.10.tar.gz")
    expect(existsSync(archive)).toBe(true)
    expect(readFileSync(archive).length).toBeGreaterThan(0)
  })
})
