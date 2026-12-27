/**
 * `SUPPORTED.md` is the row a maintainer pastes into plugin-contract's matrix, so it has to be the row the kit prints from
 * this manifest (issue 53): the kit owns the columns, and a hand-kept copy drifts the moment a method or a version moves.
 * The Wave and Status cells are a programme's decision, not the plugin's, so they are the kit's defaults here.
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { SUPPORTED_HEADERS, supportedCells } from "@we-the-rebel-alliance/plugin-contract/kit"
import { describe, expect, test } from "vitest"

const ROOT = fileURLToPath(new URL("../..", import.meta.url))
const read = (file: string) => readFileSync(join(ROOT, file), "utf8")
const pkg = JSON.parse(read("package.json")) as {
  version: string
  repository: { url: string }
  capabilities: Parameters<typeof supportedCells>[0]
}

/** The repository's short name, from its `repository.url`: `.../databricks-plugin.git` is `databricks-plugin`. */
const repository = pkg.repository.url.replace(/^git\+/u, "").replace(/\.git$/u, "").split("/").at(-1)!

/** The table's header row and its data row, each as cells, with the leading and trailing pipes removed. */
function table(text: string): { header: string[]; row: string[] } {
  const lines = text.split("\n").filter((line) => line.startsWith("|"))
  const cells = lines.map((line) => line.replace(/^\||\|$/gu, "").split("|").map((cell) => cell.trim()))
  return { header: cells[0] ?? [], row: cells.find((entry) => !entry.every((cell) => /^-*$/u.test(cell)) && entry !== cells[0]) ?? [] }
}

describe("SUPPORTED.md", () => {
  test("its header is the kit's columns, in the kit's order", () => {
    const [header] = [table(read("SUPPORTED.md")).header]
    expect(header).toEqual([...SUPPORTED_HEADERS])
  })

  test("its row is the row the kit prints from this manifest", () => {
    const { row } = table(read("SUPPORTED.md"))
    expect(row.length, "SUPPORTED.md carries exactly one row").toBe(SUPPORTED_HEADERS.length)
    // The kit's row names the beta line, so a numbered beta such as 0.0.0-beta.1 stands under 0.0.0-beta.
    expect(row).toEqual(supportedCells(pkg.capabilities, repository, pkg.version.replace(/(-beta)\.\d+$/u, "$1")))
  })
})
