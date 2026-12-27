/**
 * The host version is stated once, in the manifest: the beta supports the exact OpenCode 2.6.7 host, and `tested` stays
 * empty until a real stock binary is recorded. Every page may name that exact version and no other 2.x release, and no
 * page may claim a tested release before one is recorded.
 */
import { readFileSync, readdirSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, test } from "vitest"

const ROOT = fileURLToPath(new URL("../..", import.meta.url))
const read = (file: string) => readFileSync(join(ROOT, file), "utf8")
const pkg = JSON.parse(read("package.json")) as { capabilities: { plugin: { host: { opencode: string; tested: string[] } } } }
const HOST = pkg.capabilities.plugin.host

/** Every page a person reads: the README, the working guides and the docs site. */
function pages(): string[] {
  const docs = readdirSync(join(ROOT, "docs"), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => relative(ROOT, join(entry.parentPath, entry.name)))
  return ["README.md", "AGENTS.md", "CONTRIBUTING.md", ...docs]
}

/** Every bare 2.x release version a page names, ignoring package versions like 2.6.7 from the SDK pins? kept. */
function versionsNamed(text: string): string[] {
  return [...new Set([...text.matchAll(/\b(2\.\d+\.\d+)\b/gu)].map((match) => match[1]!))]
}

describe("the host version the pages state", () => {
  test("the manifest supports the exact 2.6.7 host and claims no tested release yet", () => {
    expect(HOST.opencode).toBe("2.6.7")
    expect(HOST.tested).toEqual([])
  })

  test("every page names only the supported 2.6.7 host and no other 2.x release", () => {
    const found = pages()
    expect(found.length, "no page was read, so this test proves nothing").toBeGreaterThan(10)
    const stale = found.flatMap((file) =>
      versionsNamed(read(file))
        .filter((version) => version !== "2.6.7")
        .map((version) => ({ file, version })),
    )
    expect(stale, "a page names a host release outside the exact beta host").toEqual([])
  })

  test("the pages that name a host name the supported 2.6.7 release", () => {
    const named = pages().filter((file) => /\b2\.6\.7\b/u.test(read(file)))
    expect(named.length, "no page says which host is supported").toBeGreaterThan(0)
    for (const file of named) expect(read(file)).toContain("2.6.7")
  })

  test("no page claims a tested stock release while tested is empty", () => {
    for (const file of pages()) {
      const text = read(file)
      expect(text, `${file} claims a tested host`).not.toMatch(/tested on \d+\.\d+\.\d+/u)
      expect(text, `${file} claims a tested host`).not.toMatch(/is the tested host/u)
    }
  })
})
