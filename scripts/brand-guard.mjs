#!/usr/bin/env node
/**
 * The brand guard (principle 4.5): the repository names no product brand, in any case, in its files or its paths.
 * The three names are assembled from fragments so this file passes its own scan; `dist/` is generated from the pinned
 * contract and is not this repository's text, as the organisation's repository check also holds.
 *
 *   node scripts/brand-guard.mjs                 check the tree
 *   node scripts/brand-guard.mjs --self-test     prove a clean file passes and a planted file and path fail
 *   node scripts/brand-guard.mjs --root <dir>    check another tree, for the test
 *   node scripts/brand-guard.mjs --json          print the findings as JSON
 */
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const NAMES = ["jel" + "ly", "to" + "qan", "ru" + "ne"]
const PATTERN = new RegExp(`(?:^|[^a-z0-9])(${NAMES.join("|")})(?=$|[^a-z0-9])`, "giu")
const SKIP = new Set([".git", "node_modules", "dist"])

/** Every tracked or new file, in sorted order, outside the generated and vendored directories. */
export function repositoryFiles(root = ROOT) {
  return execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8" })
    .split("\0")
    .filter(Boolean)
    .filter((file) => !file.split("/").some((part) => SKIP.has(part)))
    .sort()
}

/** The whole-word names a path or a line carries, lower-cased and without their delimiter. */
export function namesIn(text) {
  return [...text.matchAll(new RegExp(PATTERN.source, "giu"))].map((match) => match[1].toLowerCase())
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
function isText(root, file) {
  return !readFileSync(path.join(root, file)).includes(0)
}

/** Every finding in a tree, in its paths and its text. */
export function findings(root = ROOT) {
  const found = []
  for (const file of repositoryFiles(root)) {
    for (const name of new Set(namesIn(file))) found.push({ file, line: 0, name })
    if (!isText(root, file)) continue
    found.push(...findingsIn(file, readFileSync(path.join(root, file), "utf8")))
  }
  return found
}

/** The guard's own proof: a clean file passes, and a planted file and a planted path both fail. */
export function selfTest() {
  const planted = NAMES[0]
  const clean = findingsIn("clean.ts", "const value = 1\n")
  const dirty = findingsIn("planted.ts", `const value = "${planted}"\n`)
  const inPath = namesIn(`src/${planted}/file.ts`)
  if (clean.length !== 0) throw new Error("brand-guard self-test: a clean file failed")
  if (dirty.length !== 1 || dirty[0]?.name !== planted) throw new Error("brand-guard self-test: a planted file passed")
  if (inPath.length !== 1 || inPath[0] !== planted) throw new Error("brand-guard self-test: a planted path passed")
  console.log("brand-guard: self-test ok")
}

if (import.meta.url === `file://${process.argv[1]}`) {
  if (process.argv.includes("--self-test")) {
    selfTest()
    process.exit(0)
  }
  const at = process.argv.indexOf("--root")
  const root = at === -1 ? ROOT : path.resolve(process.argv[at + 1] ?? ROOT)
  const found = findings(root)
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(found, null, 2))
  } else if (found.length === 0) {
    console.log(`brand-guard: ok (${repositoryFiles(root).length} files)`)
  } else {
    console.error(`brand-guard: ${found.length} finding(s)`)
    for (const finding of found) console.error(`${finding.file}:${finding.line}: ${finding.name}`)
  }
  process.exitCode = found.length === 0 ? 0 : 1
}
