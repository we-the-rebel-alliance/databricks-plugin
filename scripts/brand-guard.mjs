#!/usr/bin/env node
/**
 * The brand guard (principle 4.5): the repository names no product brand, in any case, in its files or its paths.
 * The three names are assembled from fragments so this file passes its own scan; `dist/` is generated from the pinned
 * contract and is not this repository's text, as the organisation's repository check also holds.
 *
 *   node scripts/brand-guard.mjs           check the tree
 *   node scripts/brand-guard.mjs --json    print the findings as JSON
 */
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const NAMES = ["jel" + "ly", "to" + "qan", "ru" + "ne"]
const PATTERN = new RegExp(`(?:^|[^a-z0-9])(?:${NAMES.join("|")})(?=$|[^a-z0-9])`, "giu")
const SKIP = new Set([".git", "node_modules", "dist"])

/** Every tracked or new file, in sorted order, outside the generated and vendored directories. */
export function repositoryFiles(root = ROOT) {
  return execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8" })
    .split("\0")
    .filter(Boolean)
    .filter((file) => !file.split("/").some((part) => SKIP.has(part)))
    .sort()
}

/** The whole-word names a path or a line carries. */
export function namesIn(text) {
  return [...text.matchAll(new RegExp(PATTERN.source, "giu"))].map((match) => match[0].trim().toLowerCase())
}

/** Every finding in one file's text, with the line it sits on. */
export function findingsIn(file, text) {
  const findings = []
  for (const [index, line] of text.split("\n").entries()) {
    for (const name of new Set(namesIn(line))) findings.push({ file, line: index + 1, name })
  }
  return findings
}

/** A file is text unless it holds a NUL byte; a font, an image and an archive never are. */
function isText(file) {
  const bytes = readFileSync(path.join(ROOT, file))
  return !bytes.includes(0)
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const findings = []
  for (const file of repositoryFiles()) {
    for (const name of new Set(namesIn(file))) findings.push({ file, line: 0, name })
    if (!isText(file)) continue
    findings.push(...findingsIn(file, readFileSync(path.join(ROOT, file), "utf8")))
  }
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(findings, null, 2))
  } else if (findings.length === 0) {
    console.log(`brand-guard: ok (${repositoryFiles().length} files)`)
  } else {
    console.error(`brand-guard: ${findings.length} finding(s)`)
    for (const finding of findings) console.error(`${finding.file}:${finding.line}: ${finding.name}`)
  }
  process.exitCode = findings.length === 0 ? 0 : 1
}
