/**
 * The declared actions (contract §8): every plan and commit pair is one action an app can preview and commit. The
 * action's input is the preview method's input without the account selector, so an app renders exactly the fields the
 * plan takes; every property carries a title for that form, and a change to the plan schema that an action misses fails
 * here rather than in a host.
 */
import { readFileSync } from "node:fs"
import * as z from "zod"
import { describe, expect, it } from "vitest"
import { act, type ActHost } from "@we-the-rebel-alliance/plugin-contract/act"
import { manifestHash, type Manifest } from "@we-the-rebel-alliance/plugin-contract/manifest"
import packageJson from "../../package.json" with { type: "json" }
import { Inputs } from "../../src/handlers/schemas.js"
import { METHOD_NAMES, methodOf } from "../../src/methods.js"

interface Action {
  readonly id: string
  readonly title: string
  readonly description: string
  readonly reversible: boolean
  readonly effects: readonly string[]
  readonly preview: string
  readonly commit: string
  readonly input: Record<string, unknown>
  readonly output: Record<string, unknown>
}

interface RecordedAction {
  readonly id: string
  readonly preview: { readonly answer: { readonly output: unknown } }
  readonly commit: { readonly answer: { readonly output?: unknown } }
}

const actions = packageJson.capabilities.actions as readonly Action[]
const fixture = JSON.parse(readFileSync(new URL("../../fixtures/conformance.json", import.meta.url), "utf8")) as { readonly actions: readonly RecordedAction[] }

/** The live input schema of one preview method, without its account selector. */
function inputSchema(name: string): Record<string, unknown> {
  const schema = z.toJSONSchema((Inputs[name as keyof typeof Inputs] as z.ZodObject).omit({ account: true }), {
    target: "draft-2020-12",
    io: "input",
    unrepresentable: "any",
  }) as Record<string, unknown>
  delete schema["$schema"]
  return schema
}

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

  it("names a preview that plans and a different commit that commits it, with complete metadata", () => {
    for (const action of actions) {
      expect(action.id.startsWith("databricks."), `${action.id} is not in the plugin's namespace`).toBe(true)
      expect(typeof action.title === "string" && action.title.trim().length > 0, `${action.id} title`).toBe(true)
      expect(typeof action.description === "string" && action.description.trim().length > 0, `${action.id} description`).toBe(true)
      expect(action.reversible, `${action.id} has no tested undo action`).toBe(false)
      expect(action.effects.length, `${action.id} effects`).toBeGreaterThan(0)
      expect(new Set(action.effects).size, `${action.id} effects unique`).toBe(action.effects.length)
      for (const effect of action.effects) expect(["local", "notify", "spend", "irreversible"]).toContain(effect)
      if (action.effects.includes("local")) expect(action.effects).toEqual(["local"])
      expect(action.preview, `${action.id} previews and commits the same method`).not.toBe(action.commit)
      const preview = methodOf(action.preview as never)
      const commit = methodOf(action.commit as never)
      expect({ action: action.id, plans: preview?.plans }).toEqual({ action: action.id, plans: true })
      expect({ action: action.id, commits: commit?.commits }).toEqual({ action: action.id, commits: action.preview })
    }
  })

  it("declares the reviewed effects for each action", () => {
    expect(Object.fromEntries(actions.map((action) => [action.id, action.effects]))).toEqual({
      "databricks.write": ["spend", "irreversible"],
      "databricks.delete": ["spend", "irreversible"],
      "databricks.share": ["spend", "notify", "irreversible"],
      "databricks.export": ["spend", "irreversible"],
      "databricks.run": ["spend", "irreversible"],
      "databricks.admin": ["spend", "irreversible"],
      "databricks.save": ["spend", "irreversible"],
      "databricks.cancel": ["irreversible"],
      "databricks.stop": ["irreversible"],
      "databricks.start": ["spend"],
    })
  })

  it("takes exactly its preview method's input, without the account selector", () => {
    for (const action of actions) {
      expect({ action: action.id, input: withoutDisplay(action.input) }).toEqual({ action: action.id, input: inputSchema(action.preview) })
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

  it("records a preview and a commit whose output the action schema accepts", () => {
    for (const action of actions) {
      const recorded = fixture.actions.find((entry) => entry.id === action.id)
      expect(recorded, `${action.id} is not recorded`).toBeDefined()
      const schema = z.fromJSONSchema(action.output as never)
      expect(schema.safeParse(recorded?.preview.answer.output).success, `${action.id} preview output`).toBe(true)
      expect(recorded?.commit.answer).toHaveProperty("output")
      expect(schema.safeParse(recorded?.commit.answer.output).success, `${action.id} commit output`).toBe(true)
    }
  })

  it("previews and commits through act with the recorded answers", async () => {
    const action = actions.find((entry) => entry.id === "databricks.write")
    const recorded = fixture.actions.find((entry) => entry.id === "databricks.write")
    expect(action).toBeDefined()
    expect(recorded).toBeDefined()
    if (action === undefined || recorded === undefined) return
    const manifest = packageJson.capabilities as unknown as Manifest
    const hash = manifestHash(manifest)
    const installed = { package: packageJson.name, version: packageJson.version, directory: process.cwd(), manifest, hash }
    const grant = { consumer: "consumer:test", action: action.id, account: "work", manifestHash: hash }
    const calls: string[] = []
    const host: ActHost = {
      async openSession() {
        return { sessionID: "session", async close() {} }
      },
      async status() {
        return { accounts: [{ alias: "work", state: "ready" }] }
      },
      async call(request) {
        calls.push(request.method)
        if (request.method === action.preview) return { ...recorded.preview.answer, planId: "plan_fixture_1", method: action.commit }
        return recorded.commit.answer
      },
    }
    const preview = await act(host, {
      installed,
      action: action.id,
      grant,
      consumer: "consumer:test",
      phase: "preview",
      input: { sql: "ALTER TABLE main.default.orders ADD COLUMNS (note STRING)" },
    })
    expect(preview.ok, preview.ok ? "" : preview.failure.message).toBe(true)
    const commit = await act(host, {
      installed,
      action: action.id,
      grant,
      consumer: "consumer:test",
      phase: "commit",
      planId: "plan_fixture_1",
      grantToken: "fixture",
    })
    expect(commit.ok, commit.ok ? "" : commit.failure.message).toBe(true)
    expect(calls).toEqual([action.preview, action.commit])
  })
})
