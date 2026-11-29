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

/** One top-level job of a workflow, from its name to the next job at the same indentation. */
function job(workflow: string, name: string): string {
  const start = workflow.indexOf(`\n  ${name}:\n`)
  if (start === -1) return ""
  const rest = workflow.slice(start + name.length + 5)
  const end = rest.search(/\n {2}[A-Za-z0-9_-]+:\n/u)
  return end === -1 ? rest : rest.slice(0, end)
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

  test("the required ci check fails unless the gate and the docs build pass", () => {
    const workflow = read(".github/workflows/ci.yml")
    const check = job(workflow, "check")
    expect(check).toContain("runs-on: boxd-public")
    expect(check).toContain("npm run check")

    const docs = job(workflow, "docs")
    expect(docs).toContain("runs-on: boxd-public")
    expect(docs).toContain("mkdocs build --strict")

    const required = job(workflow, "ci")
    expect(required).toContain("if: always()")
    expect(required).toContain("needs: [check, docs]")
    expect(required).toContain("needs.check.result")
    expect(required).toContain("needs.docs.result")
  })

  test("the Pages deploy runs only on a push to master", () => {
    const workflow = read(".github/workflows/docs.yml")
    const build = job(workflow, "build")
    expect(build).toContain("runs-on: boxd-public")
    expect(build).toContain("mkdocs build --strict")

    const deploy = job(workflow, "deploy")
    expect(deploy).toContain("actions/deploy-pages@")
    expect(deploy).toContain("if: github.event_name == 'push' && github.ref == 'refs/heads/master'")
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
