/**
 * The repository reads to the repository style: the README's sections, an MkDocs site whose local links resolve, and a
 * `docs` job that the required `ci` check needs. The rules live in principles/how-we-work/repository-style.md.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, test } from "vitest"

const ROOT = fileURLToPath(new URL("../..", import.meta.url))
const read = (file: string) => readFileSync(join(ROOT, file), "utf8")

const SECTIONS = ["What it does", "Highlights", "30-second start", "Documentation", "Development", "Release", "Licence"]
const SITE = ["mkdocs.yml", "docs/index.md", "docs/requirements.txt", "docs/stylesheets/extra.css", "docs/javascripts/mermaid-init.js"]

function prose(text: string): string {
  return text
    .replace(/(```|~~~).*?\1/gsu, "")
    .replace(/<!--.*?-->/gsu, "")
    .replace(/`[^`\n]*`/gu, "")
}

function headings(text: string): string[] {
  return [...prose(text).matchAll(/^##\s+(.+)$/gmu)].map((match) => match[1]!.trim().toLowerCase())
}

function markdown(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => relative(ROOT, join(entry.parentPath, entry.name)))
}

describe("the repository style", () => {
  test("the README carries the standard's sections, in order", () => {
    const found = headings(read("README.md"))
    let at = -1
    for (const section of SECTIONS) {
      const index = found.indexOf(section.toLowerCase())
      expect({ section, present: index > at }).toEqual({ section, present: true })
      at = index
    }
  })

  test("the docs site is present, on Material, and pinned", () => {
    for (const file of SITE) expect({ file, present: existsSync(join(ROOT, file)) }).toEqual({ file, present: true })
    expect(read("mkdocs.yml")).toContain("name: material")
    for (const line of read("docs/requirements.txt").split("\n").filter((item) => item.trim() !== "" && !item.startsWith("#"))) {
      expect({ line, pinned: line.includes("==") }).toEqual({ line, pinned: true })
    }
  })

  test("the ci job needs a docs job that builds the site on boxd-public", () => {
    const ci = read(".github/workflows/ci.yml")
    expect(ci).toMatch(/\n {2}docs:\n[\s\S]*?runs-on: boxd-public\n[\s\S]*?mkdocs build --strict/)
    expect(ci).toMatch(/\n {2}ci:\n[\s\S]*?needs: docs/)
  })

  test("every local link in the README and the docs resolves", () => {
    for (const file of ["README.md", ...markdown("docs")]) {
      const text = read(file)
      for (const match of text.matchAll(/\]\(([^)\s]+)\)/gu)) {
        const target = match[1]!
        if (/^(?:[a-z]+:|#|\/)/iu.test(target)) continue
        const path = resolve(ROOT, dirname(file), decodeURIComponent(target.split("#")[0]!))
        expect({ file, target, present: existsSync(path) }).toEqual({ file, target, present: true })
      }
    }
  })
})
