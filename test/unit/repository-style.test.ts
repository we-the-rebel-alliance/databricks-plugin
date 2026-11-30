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

const SECTIONS = ["What it does", "Contract", "Highlights", "30-second start", "Documentation", "Development", "Release", "Licence"]
const CONTRACT = ["For", "Not for", "Publishes", "Consumes", "Run by"]
const CONTRACT_PAGE = "docs/reference/contract.md"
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

/** A heading's body, from its heading to the next second-level heading. */
function section(text: string, heading: string): string {
  const start = new RegExp(`^##\\s+${heading}\\s*$`, "mu").exec(text)
  if (start === null) return ""
  const body = text.slice(start.index + start[0].length)
  const next = /^##\s/mu.exec(body)
  return next === null ? body : body.slice(0, next.index)
}

/** The contract's five labelled lines in a README or the contract page, each label with its text. */
function contractLines(text: string): Map<string, string> {
  const body = section(text, "Contract") || text
  return new Map(
    CONTRACT.map((label) => {
      const line = new RegExp(`^\\s*[-*]\\s+\\*\\*${label}:\\*\\*(.*)$`, "mu").exec(body)
      return [label, line?.[1]?.trim() ?? ""]
    }),
  )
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

  test("the README and the docs page state the contract in five labelled lines", () => {
    for (const file of ["README.md", CONTRACT_PAGE]) {
      const lines = contractLines(read(file))
      for (const label of CONTRACT) {
        expect({ file, label, text: lines.get(label) }).not.toEqual({ file, label, text: "" })
      }
    }
    const nav = read("mkdocs.yml")
    const reference = nav.slice(nav.indexOf("  - Reference:"), nav.indexOf("  - Development:"))
    expect(reference).toContain("  - Contract: reference/contract.md")
  })

  test("the contract page pins the contract by the version and commit the lock records", () => {
    const pkg = JSON.parse(read("package.json")) as { devDependencies: Record<string, string> }
    const pin = pkg.devDependencies["@we-the-rebel-alliance/plugin-contract"]!
    const tag = pin.split("#")[1]!
    const lock = JSON.parse(read("package-lock.json")) as { packages: Record<string, { resolved?: string }> }
    const resolved = lock.packages["node_modules/@we-the-rebel-alliance/plugin-contract"]!.resolved!
    const commit = resolved.split("#")[1]!
    const page = read(CONTRACT_PAGE)
    expect(page).toContain(tag)
    expect(page).toContain(commit)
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
