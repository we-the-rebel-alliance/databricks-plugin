import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { findingsIn, namesIn, repositoryFiles } from "../../scripts/brand-guard.mjs"

const GUARD = fileURLToPath(new URL("../../scripts/brand-guard.mjs", import.meta.url))
const banned = ["jel" + "ly", "to" + "qan", "ru" + "ne"]

/** Run the CLI over one tree, as CI does. */
function run(root) {
  return spawnSync(process.execPath, [GUARD, "--root", root], { encoding: "utf8" })
}

describe("the brand guard", () => {
  it("finds each name, in any case and beside punctuation, without its delimiter", () => {
    for (const name of banned) {
      expect(namesIn(`A sentence with ${name.toUpperCase()}, and (${name}).`)).toEqual([name, name])
      expect(namesIn(`src/${name}/file.ts`)).toEqual([name])
    }
  })

  it("leaves a longer word and an ordinary word alone", () => {
    expect(namesIn("prune runEvent jellyfish toqanic runes")).toEqual([])
  })

  it("reports a planted line and ignores a clean one", () => {
    expect(findingsIn("clean.ts", "const value = 1\n")).toEqual([])
    expect(findingsIn("planted.ts", `const value = "${banned[0]}"\n`)).toEqual([
      { file: "planted.ts", line: 1, name: banned[0] },
    ])
  })

  it("reads the repository's files and leaves the generated tree out", () => {
    const files = repositoryFiles()
    expect(files).toContain("scripts/brand-guard.mjs")
    expect(files.some((file) => file.startsWith("node_modules/") || file.startsWith("dist/"))).toBe(false)
  })

  it("passes a clean tree and fails a planted file and a planted path", () => {
    const root = mkdtempSync(join(tmpdir(), "brand-guard-test-"))
    try {
      execFileSync("git", ["init", "-q"], { cwd: root })
      writeFileSync(join(root, "clean.ts"), "const value = 1\n")
      execFileSync("git", ["add", "-A"], { cwd: root })
      const clean = run(root)
      expect(clean.status, clean.stderr).toBe(0)

      writeFileSync(join(root, "planted.ts"), `const value = "${banned[0]}"\n`)
      execFileSync("git", ["add", "-A"], { cwd: root })
      const planted = run(root)
      expect(planted.status).toBe(1)
      expect(planted.stderr).toContain("planted.ts")

      rmSync(join(root, "planted.ts"))
      execFileSync("git", ["add", "-A"], { cwd: root })
      mkdirSync(join(root, "src", banned[1]), { recursive: true })
      writeFileSync(join(root, "src", banned[1], "file.ts"), "const value = 1\n")
      execFileSync("git", ["add", "-A"], { cwd: root })
      const inPath = run(root)
      expect(inPath.status).toBe(1)
      expect(inPath.stderr).toContain(banned[1])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
