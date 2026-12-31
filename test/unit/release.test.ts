/**
 * The release is aligned: every place the version is written names `package.json`'s version, so `master` always carries a
 * version the tagger can tag and no install line pins a release the tag does not name. A bump that misses one place fails
 * here, which is the failure this guard exists for: a version already tagged, or a page pinned to the old tag.
 */
import { readFileSync, readdirSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, test } from "vitest"

const ROOT = fileURLToPath(new URL("../..", import.meta.url))
const read = (file: string) => readFileSync(join(ROOT, file), "utf8")
const pkg = JSON.parse(read("package.json")) as { name: string; version: string }
const SOURCE = "github:we-the-rebel-alliance/databricks-plugin"

/** The tag name for a package version: `v<version>`. */
function tagFor(version: string): string {
  return `v${version}`
}

/** The README and every page the docs site publishes. */
function pages(): string[] {
  const docs = readdirSync(join(ROOT, "docs"), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => relative(ROOT, join(entry.parentPath, entry.name)))
  return ["README.md", ...docs]
}

describe("the release", () => {
  test("every install pin names the package version", () => {
    const pins = pages().flatMap((file) =>
      [...read(file).matchAll(new RegExp(`${SOURCE}#((?:beta-)?v[0-9]+\\.[0-9]+\\.[0-9]+(?:-beta(?:\\.[0-9]+)?)?)`, "gu"))].map((match) => ({
        file,
        pin: match[1] ?? "",
      })),
    )
    expect(pins.length, "no page pins an install").toBeGreaterThan(0)
    for (const { file, pin } of pins) {
      expect({ file, pin, current: pin === tagFor(pkg.version) }).toEqual({ file, pin, current: true })
    }
  })

  test("the changelog's newest section names the package version and a date", () => {
    const heading = /^## (?:\[(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\] - |(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?) \()(\d{4}-\d{2}-\d{2})\)?$/mu.exec(
      read("CHANGELOG.md"),
    )
    expect(heading, "CHANGELOG.md's newest section is not a version and a date").not.toBeNull()
    expect(heading?.[1] ?? heading?.[2]).toBe(pkg.version)
  })

  test("the lockfile names the package version", () => {
    const lock = JSON.parse(read("package-lock.json")) as {
      version: string
      packages: Record<string, { version?: string }>
    }
    expect(lock.version).toBe(pkg.version)
    expect(lock.packages[""]?.version).toBe(pkg.version)
  })

  test("the recorded conformance status names the package version", () => {
    const fixture = JSON.parse(read("fixtures/conformance.json")) as { events: { status: { version: string } } }
    expect(fixture.events.status.version).toBe(pkg.version)
  })

  test("the committed bundle is built from the package version", () => {
    const banner = read("dist/index.js")
      .split("\n")
      .find((line) => line.startsWith("// @we-the-rebel-alliance/"))
    expect(banner).toBe(`// ${pkg.name} ${pkg.version}. Built by scripts/build.mjs; do not edit.`)
  })
})
