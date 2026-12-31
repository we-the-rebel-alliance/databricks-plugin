/**
 * Historical release proof: verify the committed v0.0.10 release tarball byte-for-byte, extract it, and run its own
 * bundle with supported old configuration (mode pat + tokenEnv) on the embedded OpenCode 2.6.7 host. This is separate
 * from the current-tree qualification suite.
 */
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { createHost, type HostRun } from "@we-the-rebel-alliance/plugin-contract/kit"
import type { Manifest } from "@we-the-rebel-alliance/plugin-contract/manifest"
import packageJson from "../../package.json" with { type: "json" }
import { defineHostRestartSuite } from "./host-restart-suite.js"
import { writeHostEntry, type HostRuntime } from "./host-runtime.js"
import { defineHostQualificationSuite } from "./qualification-suite.js"
import { type createSyntheticDatabricksFixture, expectedIdsFor, PERSONAL_CREDENTIAL, WORK_CREDENTIAL } from "./synthetic-databricks.js"

const ROOT = fileURLToPath(new URL("../..", import.meta.url))
const ARCHIVE = join(ROOT, "test/fixtures/historical-v0.0.10.tar.gz")
const ARCHIVE_SHA256 = "1c36f9140254e3220bbba902f2c34e0453368833cd27854e8f8d6a70db5a4ad2"
let extractRoot = ""
let pluginDir = ""
let historicalManifest: Manifest

beforeAll(() => {
  extractRoot = mkdtempSync(join(tmpdir(), "databricks-v0010-"))
  execFileSync("tar", ["-xzf", ARCHIVE, "-C", extractRoot])
  symlinkSync(join(ROOT, "node_modules"), join(extractRoot, "node_modules"), "dir")
  pluginDir = join(extractRoot, "package")
  historicalManifest = (JSON.parse(readFileSync(join(pluginDir, "package.json"), "utf8")) as { capabilities: Manifest }).capabilities
})

afterAll(() => {
  if (extractRoot !== "") rmSync(extractRoot, { recursive: true, force: true })
})

const ENV = {
  DATABRICKS_SYNTHETIC_WORK_AUTH: WORK_CREDENTIAL,
  DATABRICKS_SYNTHETIC_PERSONAL_AUTH: PERSONAL_CREDENTIAL,
}

async function openHistorical(
  options: { readonly ceiling?: number; readonly registrar?: "original" | "stock" | "cost" },
  fixture: ReturnType<typeof createSyntheticDatabricksFixture>["fixture"],
  runtime: HostRuntime,
): Promise<HostRun> {
  const entry = writeHostEntry(pluginDir, "./dist/index.js", {
    ...(options.ceiling === undefined ? {} : { ceiling: options.ceiling }),
    ...(options.registrar === undefined ? {} : { registrar: options.registrar }),
    env: ENV,
    runtime,
  })
  return createHost({
    directory: pluginDir,
    entry,
    version: "2.6.7",
    pluginId: "databricks",
    fixture,
    manifest: historicalManifest,
    timeoutMs: 120_000,
  })
}

const target = {
  openHost: (fixture: ReturnType<typeof createSyntheticDatabricksFixture>["fixture"], runtime: HostRuntime) => openHistorical({}, fixture, runtime),
  openTightHost: (fixture: ReturnType<typeof createSyntheticDatabricksFixture>["fixture"], runtime: HostRuntime) => openHistorical({ ceiling: 100_000 }, fixture, runtime),
  openOriginalHost: (fixture: ReturnType<typeof createSyntheticDatabricksFixture>["fixture"], runtime: HostRuntime) => openHistorical({ registrar: "original" }, fixture, runtime),
  openStockHost: (fixture: ReturnType<typeof createSyntheticDatabricksFixture>["fixture"], runtime: HostRuntime) => openHistorical({ registrar: "stock" }, fixture, runtime),
}

defineHostQualificationSuite("verified v0.0.10 archive qualification on embedded OpenCode 2.6.7", target)
defineHostRestartSuite("verified v0.0.10 archive restart qualification on embedded OpenCode 2.6.7", target)

describe("historical release probe proof", () => {
  it("verifies the v0.0.10 archive bytes and loads its bundle with the supported old pat configuration", () => {
    const bytes = readFileSync(ARCHIVE)
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(ARCHIVE_SHA256)
    const pkg = JSON.parse(readFileSync(join(pluginDir, "package.json"), "utf8")) as {
      version: string
      capabilities: { options: { properties: { accounts: { additionalProperties: { properties: Record<string, unknown> } } } } }
    }
    expect(pkg.version).toBe("0.0.10")
    expect(pkg.capabilities.options.properties.accounts.additionalProperties.properties).not.toHaveProperty("credential")
    const banner = readFileSync(join(pluginDir, "dist/index.js"), "utf8")
      .split("\n")
      .find((line) => line.startsWith("// @we-the-rebel-alliance/"))
    expect(banner).toContain("0.0.10")
  })

  it("maps every release probe to executable tests and verified expected IDs", () => {
    const metadata = JSON.parse(readFileSync(join(ROOT, "test/fixtures/release-probes.json"), "utf8")) as {
      historicalArchive: { release: string; packageVersion: string; fixtureVersion: string; sha256: string }
      host: string
      contractVersion: string
      expectedWorkspaceTotals: Record<"work" | "personal", { queries: string[]; runs: string[] }>
      observedWorkspaceTotals: Record<"work" | "personal", { queries: string[]; runs: string[] }>
      checks: { probe: string; path: string; test: string; expectedIds?: string[]; observedIds?: string[] }[]
    }
    expect(metadata.historicalArchive).toEqual({
      release: "v0.0.10",
      packageVersion: "0.0.10",
      fixtureVersion: "v0.0.10",
      sha256: ARCHIVE_SHA256,
    })
    expect(metadata.host).toBe("2.6.7")
    expect(metadata.contractVersion).toBe(packageJson.devDependencies["@we-the-rebel-alliance/plugin-contract"].split("#")[1])
    expect(metadata.checks.map((entry) => `${entry.probe}:${entry.path}`)).toEqual([
      "T1.accounts:capabilities.methods.catalog.accounts",
      "T1.accounts:capabilities.methods.catalog.accounts",
      "T1.ask-effects:capabilities.methods.explain",
      "T1.ask-effects:capabilities.methods.profile",
      "T1.ask-effects:capabilities.methods.query",
      "T1.ask-effects:capabilities.methods.saved_read",
      "T1.ask-effects:capabilities.methods.table",
      "T1.cursor-persistence:events_list.queries",
      "T1.cursor-persistence:events_list.runs",
      "T1.replay-safe:capabilities.methods.admin",
      "T1.replay-safe:capabilities.methods.cancel",
      "T1.replay-safe:capabilities.methods.delete",
      "T1.replay-safe:capabilities.methods.export",
      "T1.replay-safe:capabilities.methods.run",
      "T1.replay-safe:capabilities.methods.save",
      "T1.replay-safe:capabilities.methods.share",
      "T1.replay-safe:capabilities.methods.start",
      "T1.replay-safe:capabilities.methods.stop",
      "T1.replay-safe:capabilities.methods.write",
      "T1.rpc-confirmation:capabilities.methods.admin",
      "T1.rpc-confirmation:capabilities.methods.cancel",
      "T1.rpc-confirmation:capabilities.methods.delete",
      "T1.rpc-confirmation:capabilities.methods.export",
      "T1.rpc-confirmation:capabilities.methods.run",
      "T1.rpc-confirmation:capabilities.methods.save",
      "T1.rpc-confirmation:capabilities.methods.share",
      "T1.rpc-confirmation:capabilities.methods.start",
      "T1.rpc-confirmation:capabilities.methods.stop",
      "T1.rpc-confirmation:capabilities.methods.write",
    ])
    for (const entry of metadata.checks) {
      expect(entry.test.length, `${entry.probe} ${entry.path} maps to a test`).toBeGreaterThan(0)
    }
    const cursorChecks = metadata.checks.filter((entry) => entry.probe === "T1.cursor-persistence")
    expect(cursorChecks.map((entry) => entry.expectedIds)).toEqual([
      ["dbc-work.cloud.databricks.com:stmt-work-1", "dbc-work.cloud.databricks.com:stmt-work-2"],
      ["dbc-work.cloud.databricks.com:101", "dbc-work.cloud.databricks.com:102"],
    ])
    expect(cursorChecks.map((entry) => entry.observedIds)).toEqual(cursorChecks.map((entry) => entry.expectedIds))
    expect(metadata.observedWorkspaceTotals).toEqual(metadata.expectedWorkspaceTotals)
    expect(metadata.observedWorkspaceTotals).toEqual({
      work: expectedIdsFor("work"),
      personal: expectedIdsFor("personal"),
    })
  })
})
