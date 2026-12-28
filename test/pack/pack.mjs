// The pack/clean-install check: build the tarball, verify its exact files and v2 manifest, load the packed files through
// the embedded OpenCode 2.6.7 host, and install the tarball into an isolated disposable folder with npm. It never
// invokes the opencode CLI or reaches a provider.
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createHost } from "@we-the-rebel-alliance/plugin-contract/kit"

const root = new URL("../..", import.meta.url).pathname
const work = mkdtempSync(join(root, "node_modules", ".pack-proof-"))
const isolated = mkdtempSync(join(tmpdir(), "databricks-install-"))
try {
  const packed = JSON.parse(execFileSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", work], { cwd: root, encoding: "utf8" }))[0]
  const files = packed.files.map((file) => file.path).sort()
  const required = ["dist/index.js", "package.json", "README.md", "LICENSE", "NOTICE", "skills/databricks/SKILL.md", "skills/databricks-sql/SKILL.md", "assets/icon.svg", "assets/icon-128.png", "assets/icon-256.png", "presentation.v1.json"]
  const missing = required.filter((file) => !files.includes(file))
  if (missing.length > 0) throw new Error(`the tarball is missing ${missing.join(", ")}`)
  const forbidden = files.filter((file) => file.startsWith("src/") || file.startsWith("test/") || file.startsWith("scripts/") || file.startsWith("fixtures/") || file.endsWith(".ts"))
  if (forbidden.length > 0) throw new Error(`the tarball carries source, test or fixture files: ${forbidden.join(", ")}`)

  const archive = join(work, packed.filename)
  const bytes = readFileSync(archive)
  const digest = createHash("sha256").update(bytes).digest("hex")

  const extract = join(work, "extract")
  execFileSync("mkdir", ["-p", extract])
  execFileSync("tar", ["-xzf", archive, "-C", extract])
  const packedDir = join(extract, "package")
  const manifest = JSON.parse(readFileSync(join(packedDir, "package.json"), "utf8"))
  if (manifest.version !== "0.0.0-beta.8") throw new Error(`the packed version is ${manifest.version}, not 0.0.0-beta.8`)
  if (manifest.exports?.["./server"] !== "./dist/index.js") throw new Error("the packed package does not export ./server from dist/index.js")
  if (manifest.capabilities?.version !== 2 || manifest.capabilities?.plugin?.name !== "databricks") throw new Error("the packed manifest is not the databricks v2 manifest")
  if (manifest.capabilities.plugin.host.opencode !== "2.6.7" || manifest.capabilities.plugin.host.tested.length !== 0) throw new Error("the packed host declaration is not the exact 2.6.7 beta host")
  if (manifest.capabilities.sources.length !== 3 || manifest.capabilities.sources.some((source) => typeof source.category !== "string" || source.private !== true)) {
    throw new Error("the packed sources do not carry explicit categories and private: true")
  }
  if (manifest.capabilities.actions.length !== 10 || manifest.capabilities.actions.some((action) => !action.title || !action.description || action.reversible !== false || !Array.isArray(action.effects))) {
    throw new Error("the packed actions lack complete metadata")
  }
  const presentation = JSON.parse(readFileSync(join(packedDir, "presentation.v1.json"), "utf8"))
  if (presentation.schemaVersion !== 1) throw new Error("the packed presentation sidecar is not version 1")

  // The packed files, loaded by the same embedded host T1 uses. The package sits under this repository's node_modules,
  // so the host modules resolve exactly as they do for a checkout.
  const run = await createHost({ directory: packedDir, version: "2.6.7", pluginId: "databricks" })
  try {
    if (run.failure !== undefined || run.refusal !== undefined || run.definition?.id !== "databricks") {
      throw new Error(`the packed plugin did not load: ${run.failure ?? run.refusal ?? "wrong id"}`)
    }
    if (run.tools.length !== 38) throw new Error(`the packed plugin loaded ${run.tools.length} tools, not 38`)
  } finally {
    await run.close()
  }

  // A clean local install from the packed tarball, without checkout fallback or registry access.
  const installDir = join(isolated, "project")
  mkdirSync(installDir, { recursive: true })
  writeFileSync(join(installDir, "package.json"), JSON.stringify({ name: "databricks-pack-check", private: true }, null, 2) + "\n")
  const localArchive = join(isolated, packed.filename)
  copyFileSync(archive, localArchive)
  execFileSync("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--offline", "--omit=dev", "--no-package-lock", localArchive], {
    cwd: installDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  })
  const installedDir = join(installDir, "node_modules", "@we-the-rebel-alliance", "databricks-plugin")
  const installedManifest = JSON.parse(readFileSync(join(installedDir, "package.json"), "utf8"))
  if (installedManifest.version !== manifest.version) throw new Error("the clean install has another version")
  if (installedManifest.capabilities.version !== 2) throw new Error("the clean install has another manifest version")
  readFileSync(join(installedDir, "dist", "index.js"))
  readFileSync(join(installedDir, "skills", "databricks", "SKILL.md"))

  console.log(`pack: ${files.length} files, ${bytes.length} bytes, sha256 ${digest}, host-loaded 38 tools, clean install verified`)
} finally {
  rmSync(work, { recursive: true, force: true })
  rmSync(isolated, { recursive: true, force: true })
}
