/**
 * Every dev dependency is imported, run or read by this repository (issue 53): a package nothing imports is bloat the
 * install carries for no reason, and the repository keeps no runtime dependencies at all. A dependency counts as used
 * when a source file, a test, a script, a tool command, `tsconfig.json`'s types or the build's own tooling names it.
 */
import { readFileSync, readdirSync } from "node:fs"
import { join, relative } from "node:path"

/** A version spec's package name, without any scope or subpath: `@scope/name/sub` is `@scope/name`. */
function bareName(specifier: string): string {
  const parts = specifier.split("/")
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!
}

/** Whether `text` names `name` as an import specifier, a `from` clause or a config entry. */
function namesPackage(text: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")
  const pattern = new RegExp(`(?:from\\s+|import\\s*\\(\\s*|require\\s*\\(\\s*|^\\s*)(?:")?${escaped}(?:["'/]|$)`, "mu")
  return pattern.test(text)
}

/** The binaries a package ships under another name: a linter's package and its command differ. */
const BINARIES: Readonly<Record<string, readonly string[]>> = {
  typescript: ["tsc"],
  "@biomejs/biome": ["biome"],
}

/** A literal's regex source, with its metacharacters escaped. */
function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")
}

/** Whether `text` runs the package's binary: `biome check .`, `tsc --noEmit`, `vitest run`. */
function runsBinary(text: string, name: string): boolean {
  const bins = [bareName(name).replace(/^@[^/]+\//u, ""), ...(BINARIES[name] ?? [])]
  return bins.some((bin) => new RegExp(`(?:^|[\\s"'])${escapeRegExp(bin)}(?:\\s|$|")`, "mu").test(text))
}

/** Every file this repository's own text carries: the sources, the tests, the scripts, the configs and the docs. */
function textFiles(root: string): string[] {
  const walk = (dir: string): string[] =>
    readdirSync(join(root, dir), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.(?:ts|mts|mjs|cjs|json|ya?ml|md)$/u.test(entry.name))
      .map((entry) => relative(root, join(entry.parentPath, entry.name)))
      .filter((file) => !/^(?:node_modules|dist|site|\.venv)\//u.test(file))
  return ["tsconfig.json", ...walk("src"), ...walk("test"), ...walk("scripts"), ...walk(".github"), ...walk("grammar"), ...walk("docs")]
}

/** The dev dependencies nothing in the repository names, in declaration order. */
export function unusedDevDependencies(root: string): string[] {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    scripts?: Record<string, string>
    devDependencies?: Record<string, string>
  }
  const names = Object.keys(pkg.devDependencies ?? {})
  // A tool is run from a script, not imported: the scripts are where its binary is named.
  const scripts = Object.values(pkg.scripts ?? {}).join("\n")
  const texts = new Map(textFiles(root).map((file) => [file, readFileSync(join(root, file), "utf8")]))
  return names.filter((name) => {
    if (runsBinary(scripts, name)) return false
    for (const [file, text] of texts) {
      if (file === "tsconfig.json") {
        // A `types` entry names a package's own types directory: `@types/node` is `node` there.
        const typeName = name.startsWith("@types/") ? name.slice("@types/".length) : name
        if (new RegExp(`"${typeName.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}"`, "u").test(text)) return false
        continue
      }
      if (namesPackage(text, name)) return false
    }
    return true
  })
}
