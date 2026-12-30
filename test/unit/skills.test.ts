import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { readSkills } from "../../src/skills.js"

const ROOT = fileURLToPath(new URL("../..", import.meta.url))
const packageJson = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
  readonly capabilities: {
    readonly sources: readonly { readonly id: string }[]
    readonly actions: readonly { readonly id: string }[]
  }
}

function skillText(): string {
  return readdirSync(join(ROOT, "skills"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => readFileSync(join(ROOT, "skills", entry.name, "SKILL.md"), "utf8"))
    .join("\n")
}

function read(frontmatter: string, directoryName = "demo"): ReturnType<typeof readSkills> {
  const directory = mkdtempSync(join(tmpdir(), "databricks-skill-"))
  try {
    mkdirSync(join(directory, directoryName))
    writeFileSync(join(directory, directoryName, "SKILL.md"), `---\nname: demo\n${frontmatter}\n---\n\n# Demo\n`)
    return readSkills(directory)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

describe("the skill loader", () => {
  it("reads folded and literal block descriptions as their text", () => {
    expect(read("description: >-\n  A folded\n  description")[0]?.description).toBe("A folded description")
    expect(read("description: |-\n  A literal\n  description")[0]?.description).toBe("A literal\ndescription")
  })

  it("reads a quoted one-line description with a colon", () => {
    expect(read('description: "Use for reads: changes"')[0]?.description).toBe("Use for reads: changes")
  })

  it("refuses a bare block marker", () => {
    expect(() => read("description: >")).toThrow(/block marker|description/)
    expect(() => read('description: "|"')).toThrow(/block marker|description/)
  })

  it("refuses a plain description containing a YAML mapping colon", () => {
    expect(() => read("description: Use for reads: changes")).toThrow(/not valid YAML/)
  })

  it("refuses a name that is not its directory", () => {
    expect(() => read("description: A real description", "other")).toThrow(/names "demo", not its directory "other"/)
  })
})

describe("the packaged skill coverage", () => {
  it("covers every declared source and every declared action", () => {
    const text = skillText()
    expect(packageJson.capabilities.sources.map((source) => source.id).sort()).toEqual([
      "databricks.catalogs",
      "databricks.jobs",
      "databricks.queries",
      "databricks.runs",
      "databricks.saved",
      "databricks.warehouses",
    ])
    for (const source of packageJson.capabilities.sources) {
      expect(text, `no skill names the ${source.id} source`).toContain(source.id)
    }
    expect(packageJson.capabilities.actions).toHaveLength(10)
    for (const action of packageJson.capabilities.actions) {
      expect(text, `no skill names the ${action.id} action`).toContain(action.id)
    }
  })
})
