/**
 * The repository reads to the repository style: the README's sections, an MkDocs site whose local links resolve, the
 * reusable workflows the required `ci` check needs, and the org defaults that live once in `.github`. The rules live in
 * principles/how-we-work/repository-style.md.
 */
import { createHash } from "node:crypto"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, test } from "vitest"

const ROOT = fileURLToPath(new URL("../..", import.meta.url))
const read = (file: string) => readFileSync(join(ROOT, file), "utf8")

const SECTIONS = ["What it does", "Contract", "Highlights", "30-second start", "Documentation", "Capabilities", "Errors", "Development", "Release", "Licence"]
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

/** Every docs page, stylesheet, stylesheet config and script a font host could be named in. */
function docsAssets(): string[] {
  return readdirSync(join(ROOT, "docs"), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(?:md|css|ya?ml|html|js)$/u.test(entry.name))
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
    // The canonical specifier: the repository over https, then an exact release tag.
    expect(pin).toMatch(/^git\+https:\/\/github\.com\/we-the-rebel-alliance\/plugin-contract\.git#v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u)
    const tag = pin.split("#")[1]!
    const lock = JSON.parse(read("package-lock.json")) as { packages: Record<string, { resolved?: string }> }
    const resolved = lock.packages["node_modules/@we-the-rebel-alliance/plugin-contract"]!.resolved!
    expect(resolved).not.toContain("git+ssh://")
    expect(resolved).toMatch(/^git\+https:\/\/github\.com\/we-the-rebel-alliance\/plugin-contract\.git#[0-9a-f]{40}$/u)
    const commit = resolved.split("#")[1]!
    expect(commit).toMatch(/^[0-9a-f]{40}$/u)
    const page = read(CONTRACT_PAGE)
    expect(page).toContain(tag)
    expect(page).toContain(commit)
  })

  test("the contract page names the @opencode/plugin digest the lock records", () => {
    const pkg = JSON.parse(read("package.json")) as { devDependencies: Record<string, string> }
    const version = pkg.devDependencies["@opencode/plugin"]!
    const lock = JSON.parse(read("package-lock.json")) as { packages: Record<string, { version?: string; integrity?: string }> }
    const entry = lock.packages["node_modules/@opencode/plugin"]!
    expect(entry.version).toBe(version)
    expect(entry.integrity).toMatch(/^sha512-/u)
    const page = read(CONTRACT_PAGE)
    expect({ page, version: page.includes(`\`@opencode/plugin\` ${version}`) }).toEqual({ page, version: true })
    expect({ page, digest: page.includes(entry.integrity!) }).toEqual({ page, digest: true })
  })

  test("the README and the contract page name the pin, the exact host and the empty tested list the manifest carries", () => {
    const pkg = JSON.parse(read("package.json")) as {
      devDependencies: Record<string, string>
      capabilities: { plugin: { host: { opencode: string; tested: string[] } } }
    }
    const lock = JSON.parse(read("package-lock.json")) as { packages: Record<string, { resolved?: string }> }
    const pin = pkg.devDependencies["@we-the-rebel-alliance/plugin-contract"]!
    const tag = pin.split("#")[1]!
    const commit = lock.packages["node_modules/@we-the-rebel-alliance/plugin-contract"]!.resolved!.split("#")[1]!
    const host = pkg.capabilities.plugin.host
    expect(host.tested).toEqual([])
    for (const file of ["README.md", CONTRACT_PAGE]) {
      const page = read(file)
      expect({ file, tag: page.includes(tag) }).toEqual({ file, tag: true })
      expect({ file, commit: page.includes(commit) }).toEqual({ file, commit: true })
      expect({ file, range: page.includes(host.opencode) }).toEqual({ file, range: true })
      expect({ file, tested: page.includes("`tested`") }).toEqual({ file, tested: true })
    }
  })

  test("the docs site is present, on Material, and pinned", () => {
    for (const file of SITE) expect({ file, present: existsSync(join(ROOT, file)) }).toEqual({ file, present: true })
    expect(read("mkdocs.yml")).toContain("name: material")
    for (const line of read("docs/requirements.txt").split("\n").filter((item) => item.trim() !== "" && !item.startsWith("#"))) {
      expect({ line, pinned: line.includes("==") }).toEqual({ line, pinned: true })
    }
  })

  test("the docs site sets code in self-hosted OpenMono and text in self-hosted Inter", () => {
    const families = [
      {
        directory: "docs/fonts/openmono",
        archive: "anomalyco/openmono",
        faces: ["OpenMono-Regular.woff2", "OpenMono-Italic.woff2", "OpenMono-SemiBold.woff2", "OpenMono-Bold.woff2"],
      },
      {
        directory: "docs/fonts/inter",
        archive: "rsms/inter",
        faces: ["InterVariable.woff2", "InterVariable-Italic.woff2"],
      },
    ]
    for (const family of families) {
      expect({ file: `${family.directory}/OFL.txt`, present: existsSync(join(ROOT, family.directory, "OFL.txt")) }).toEqual({
        file: `${family.directory}/OFL.txt`,
        present: true,
      })
      const attribution = read(`${family.directory}/ATTRIBUTION.md`)
      expect(attribution).toContain(family.archive)
      for (const face of family.faces) {
        const file = `${family.directory}/${face}`
        expect({ file, present: existsSync(join(ROOT, file)) }).toEqual({ file, present: true })
        const digest = createHash("sha256").update(readFileSync(join(ROOT, file))).digest("hex")
        expect({ file, pinned: attribution.includes(`\`${digest}\``) }).toEqual({ file, pinned: true })
      }
    }
    expect(read("docs/stylesheets/extra.css")).toContain('--md-code-font: "OpenMono"')
    expect(read("docs/stylesheets/extra.css")).toContain('--md-text-font: "Inter"')
    expect(read("mkdocs.yml")).toContain("  font: false")
  })

  test("no page, stylesheet or site config names a font host", () => {
    const hosts = /fonts\.googleapis\.com|fonts\.gstatic\.com|use\.typekit\.net|fonts\.bunny\.net|fontsource/u
    for (const file of ["mkdocs.yml", ...docsAssets()]) {
      expect({ file, host: hosts.test(read(file)) }).toEqual({ file, host: false })
    }
  })

  test("the required ci check needs the reusable plugin CI, the pack test, the brand guard, the docs build and the repository check", () => {
    const workflow = read(".github/workflows/ci.yml")

    expect(workflow).toContain("  merge_group:")
    expect(workflow).toContain("group: ci-${{ github.workflow }}-${{ github.ref }}")
    expect(workflow).toContain("cancel-in-progress: ${{ github.ref != 'refs/heads/master' }}")

    const plugin = job(workflow, "plugin")
    expect(plugin).toContain("uses: we-the-rebel-alliance/.github/.github/workflows/reusable-plugin-ci.yml@master")
    expect(plugin).toContain("runner: boxd-public")
    expect(plugin).toContain("install: true")
    expect(plugin).toContain('opencode-version: "2.6.7"')

    const pack = job(workflow, "pack")
    expect(pack).toContain("runs-on: boxd-public")
    expect(pack).toContain("npm run test:pack")

    const brand = job(workflow, "brand")
    expect(brand).toContain("runs-on: boxd-public")
    expect(brand).toContain("node scripts/brand-guard.mjs --self-test")
    expect(brand).toContain("node scripts/brand-guard.mjs")

    const docs = job(workflow, "docs")
    expect(docs).toContain("runs-on: boxd-public")
    expect(docs).toContain(".venv/bin/mkdocs build --strict")
    expect(docs).toContain("for face in OpenMono-Regular OpenMono-Italic OpenMono-SemiBold OpenMono-Bold")
    expect(docs).toContain('test -f "site/fonts/openmono/$face.woff2"')
    expect(docs).toContain("test -f site/fonts/openmono/OFL.txt")
    expect(docs).toContain('--md-code-font: "OpenMono"')

    const required = job(workflow, "ci")
    expect(required).toContain("if: always()")
    expect(required).toContain("needs: [plugin, pack, brand, docs, repo-check]")
    expect(required).toContain("needs.*.result")
  })

  test("the required ci check runs the organisation's repository check on the public runner", () => {
    const workflow = read(".github/workflows/ci.yml")

    const check = job(workflow, "repo-check")
    expect(check).toContain(
      "uses: we-the-rebel-alliance/.github/.github/workflows/reusable-repository-check.yml@master",
    )
    expect(check).toContain("runner: boxd-public")
    expect(check).toContain("kind: plugin")
    expect(check).not.toContain("runs-on:")
  })

  test("the Pages workflow builds the site and deploys it only from a push to master", () => {
    const workflow = read(".github/workflows/docs.yml")
    expect(workflow).toContain("  push:\n    branches:\n      - master")
    expect(workflow).toContain("permissions:\n  contents: read\n  pages: write\n  id-token: write")
    // The `boxd-public` runner intercepts TLS, so the Pages actions need the system CA bundle (issue 53).
    expect(workflow).toContain("NODE_EXTRA_CA_CERTS: /etc/ssl/certs/ca-certificates.crt")

    const build = job(workflow, "build")
    expect(build).toContain("runs-on: boxd-public")
    expect(build).toContain(".venv/bin/mkdocs build --strict")
    expect(build).toContain("actions/upload-pages-artifact@")

    const deploy = job(workflow, "deploy")
    expect(deploy).toContain("needs: build")
    expect(deploy).toContain("if: github.event_name == 'push' && github.ref == 'refs/heads/master'")
    expect(deploy).toContain("actions/deploy-pages@")
  })

  test("every dev dependency is used by a source, a test or a script", async () => {
    const { unusedDevDependencies } = await import("./dependencies.js")
    expect(unusedDevDependencies(ROOT), "a dev dependency no file imports is bloat").toEqual([])
  })

  test("the release calls the reusable plugin release with the write token", () => {
    const workflow = read(".github/workflows/release.yml")
    expect(workflow).toContain('  push:\n    tags:\n      - "v*"')

    const release = job(workflow, "release")
    expect(release).toContain(
      "uses: we-the-rebel-alliance/.github/.github/workflows/reusable-plugin-release.yml@676c58ee37ae4d3661ffca68150f37bfe84adabc",
    )
    expect(release).toContain("contents: write")
    expect(release).toContain("runner: boxd-public")
  })

  test("package.json is private and its description is 120 characters or fewer, with no full stop", () => {
    const pkg = JSON.parse(read("package.json")) as { private?: boolean; description: string }
    expect(pkg.private).toBe(true)
    expect(pkg.description.endsWith(".")).toBe(false)
    expect(pkg.description.length).toBeLessThanOrEqual(120)
  })

  test("the org defaults are not copied here", () => {
    for (const file of [
      ".github/ISSUE_TEMPLATE/bug.yml",
      ".github/ISSUE_TEMPLATE/feature.yml",
      ".github/PULL_REQUEST_TEMPLATE.md",
      "SECURITY.md",
    ]) {
      expect({ file, present: existsSync(join(ROOT, file)) }).toEqual({ file, present: false })
    }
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
