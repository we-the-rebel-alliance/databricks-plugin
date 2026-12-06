/**
 * The declared actions (contract §8): every plan and commit pair is one action an app can preview and commit. The
 * action's input is the preview method's input without the account selector, so an app renders exactly the fields the
 * plan takes; every property carries a title for that form, and a change to the plan schema that an action misses fails
 * here rather than in a host.
 */
import * as z from "zod"
import { describe, expect, it } from "vitest"
import packageJson from "../../package.json" with { type: "json" }
import { Inputs } from "../../src/handlers/schemas.js"
import { METHOD_NAMES, methodOf } from "../../src/methods.js"

interface Action {
  readonly id: string
  readonly effect: string
  readonly preview: string
  readonly commit: string
  readonly input: Record<string, unknown>
  readonly output: Record<string, unknown>
}

const actions = packageJson.capabilities.actions as readonly Action[]
const planSchema = (() => {
  const schema = z.toJSONSchema(Inputs.plan_write.omit({ account: true }), {
    target: "draft-2020-12",
    io: "input",
    unrepresentable: "any",
  }) as Record<string, unknown>
  delete schema["$schema"]
  return schema
})()

/** A schema without its display metadata, so the structure can be compared with the method's own schema. */
function withoutDisplay(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutDisplay)
  if (value === null || typeof value !== "object") return value
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([key]) => key !== "title" && key !== "description")
      .map(([key, item]) => [key, withoutDisplay(item)]),
  )
}

/** Every property a form renders, at any depth, and whether it has a title. */
function properties(value: unknown, path = "input"): Array<{ path: string; title: unknown }> {
  if (Array.isArray(value)) return value.flatMap((item, index) => properties(item, `${path}[${index}]`))
  if (value === null || typeof value !== "object") return []
  const record = value as Record<string, unknown>
  const found: Array<{ path: string; title: unknown }> = []
  const held = record["properties"]
  if (held !== null && typeof held === "object" && !Array.isArray(held)) {
    for (const [name, schema] of Object.entries(held as Record<string, unknown>)) {
      const child = schema as Record<string, unknown>
      found.push({ path: `${path}.${name}`, title: child["title"] })
      found.push(...properties(child, `${path}.${name}`))
    }
  }
  for (const key of ["items", "additionalProperties"]) {
    if (record[key] !== undefined && typeof record[key] === "object") found.push(...properties(record[key], `${path}.${key}`))
  }
  for (const key of ["anyOf", "oneOf", "allOf"]) {
    if (Array.isArray(record[key])) found.push(...properties(record[key], `${path}.${key}`))
  }
  return found
}

describe("the declared actions", () => {
  it("declares one action for every plan and commit pair, and no other", () => {
    const entries = METHOD_NAMES.map(methodOf)
    const plans = entries.filter((method) => method.plans === true).map((method) => method.name).sort()
    const commits = entries.filter((method) => method.commits !== undefined).map((method) => method.name).sort()
    expect(actions.map((action) => action.preview).sort()).toEqual(plans)
    expect(actions.map((action) => action.commit).sort()).toEqual(commits)
    expect(new Set(actions.map((action) => action.id)).size).toBe(actions.length)
  })

  it("names a preview that plans and a different commit that commits it", () => {
    for (const action of actions) {
      expect(action.id.startsWith("databricks."), `${action.id} is not in the plugin's namespace`).toBe(true)
      expect(["local", "notify", "spend", "irreversible"]).toContain(action.effect)
      expect(action.preview, `${action.id} previews and commits the same method`).not.toBe(action.commit)
      const preview = methodOf(action.preview as never)
      const commit = methodOf(action.commit as never)
      expect({ action: action.id, plans: preview?.plans }).toEqual({ action: action.id, plans: true })
      expect({ action: action.id, commits: commit?.commits }).toEqual({ action: action.id, commits: action.preview.slice("plan_".length) })
    }
  })

  it("takes exactly the preview method's input, without the account selector", () => {
    for (const action of actions) {
      expect({ action: action.id, input: withoutDisplay(action.input) }).toEqual({ action: action.id, input: planSchema })
      expect(action.input["additionalProperties"]).toBe(false)
      expect(action.output["type"]).toBe("object")
    }
  })

  it("titles every property an app renders", () => {
    for (const action of actions) {
      for (const { path, title } of properties(action.input)) {
        expect({ action: action.id, path, title: typeof title === "string" && title.trim() !== "" }).toEqual({
          action: action.id,
          path,
          title: true,
        })
      }
    }
  })
})
