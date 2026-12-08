/**
 * The host version is stated once, in the manifest, and every page says the same thing (issue 53): the plugin is tested
 * on the release `capabilities.plugin.host.tested` names, so a page that names another release is drift. The range is
 * separate and may stay wider: a page may name it, because that is what the plugin starts on.
 */
import { readFileSync, readdirSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, test } from "vitest"

const ROOT = fileURLToPath(new URL("../..", import.meta.url))
const read = (file: string) => readFileSync(join(ROOT, file), "utf8")
const pkg = JSON.parse(read("package.json")) as { capabilities: { plugin: { host: { opencode: string; tested: string[] } } } }
const HOST = pkg.capabilities.plugin.host
const TESTED = HOST.tested[0]!

/** Every page a person reads: the README, the working guides and the docs site. */
function pages(): string[] {
  const docs = readdirSync(join(ROOT, "docs"), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => relative(ROOT, join(entry.parentPath, entry.name)))
  return ["README.md", "AGENTS.md", "CONTRIBUTING.md", ...docs]
}

/** Every numeric version, with any range operator in front of it removed first, so `>=2.4.1` is not a bare `2.4.1`. */
function versionsNamed(text: string): string[] {
  const bare = text.replace(/[<>]=?\s*\d+\.\d+\.\d+/gu, " ")
  return [...new Set([...bare.matchAll(/\b(\d+\.\d+\.\d+)\b/gu)].map((match) => match[1]!))]
}

/**
 * The versions a page names that the manifest does not test. `versionsNamed` already strips a range bound, so a page may
 * write `>=2.4.1 <2.5.0`; a bare `2.4.1` in prose is a claim that the 2.4.1 host is tested, which it is not.
 */
function staleHosts(text: string): string[] {
  const tested = new Set<string>(HOST.tested)
  return versionsNamed(text).filter((version) => /^2\.\d+\.\d+$/u.test(version) && !tested.has(version))
}

/** A version's numeric parts, for comparing two of them. */
function parts(version: string): number[] {
  return version.split(".").map(Number)
}

/** Whether `version` is at or after `floor`, comparing each numeric part in turn. */
function atLeast(version: string, floor: string): boolean {
  const [one, other] = [parts(version), parts(floor)]
  for (let index = 0; index < Math.max(one.length, other.length); index += 1) {
    if ((one[index] ?? 0) !== (other[index] ?? 0)) return (one[index] ?? 0) > (other[index] ?? 0)
  }
  return true
}

describe("the host version the pages state", () => {
  test("the manifest tests one release, inside the range it starts on", () => {
    expect(HOST.tested).toHaveLength(1)
    const [floor, ceiling] = HOST.opencode.split(" ")
    expect(TESTED).toMatch(/^\d+\.\d+\.\d+$/u)
    expect(floor).toMatch(/^>=\d+\.\d+\.\d+$/u)
    expect(ceiling).toMatch(/^<\d+\.\d+\.\d+$/u)
    const low = floor!.slice(2)
    const high = ceiling!.slice(1)
    expect({ low, tested: atLeast(TESTED, low) }).toEqual({ low, tested: true })
    expect({ high, tested: !atLeast(TESTED, high) }).toEqual({ high, tested: true })
  })

  test("every page names only the tested release and the range it starts on", () => {
    const found = pages()
    expect(found.length, "no page was read, so this test proves nothing").toBeGreaterThan(10)
    const stale = found.flatMap((file) => staleHosts(read(file)).map((version) => ({ file, version })))
    expect(stale, "a page names a host release the manifest does not account for").toEqual([])
  })

  test("the pages that name a host name the tested one", () => {
    const named = pages().filter((file) => /tested on \d+\.\d+\.\d+/u.test(read(file)))
    expect(named.length, "no page says which host is tested").toBeGreaterThan(0)
    for (const file of named) {
      const versions = [...read(file).matchAll(/tested on (\d+\.\d+\.\d+)/gu)].map((match) => match[1]!)
      for (const version of versions) expect({ file, version, tested: version === TESTED }).toEqual({ file, version, tested: true })
    }
  })
})
