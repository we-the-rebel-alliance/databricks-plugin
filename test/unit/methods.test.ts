import { describe, expect, it } from "vitest"
import packageJson from "../../package.json" with { type: "json" }
import { METHOD_NAMES, methodOf } from "../../src/methods.js"

describe("the method table", () => {
  it("names every manifest method once, and no other", () => {
    const declared = Object.keys(packageJson.capabilities.methods).sort()
    expect([...METHOD_NAMES].sort()).toEqual(declared)
  })

  it("has 41 methods: 29 reads, 3 admin and the other change classes", () => {
    const entries = METHOD_NAMES.map(methodOf)
    const byClass = entries.reduce<Record<string, number>>((counts, method) => ({ ...counts, [method.class]: (counts[method.class] ?? 0) + 1 }), {})
    expect(entries.length).toBe(41)
    expect(byClass.read).toBe(29)
    expect(byClass.write).toBe(4)
    expect(byClass.delete).toBe(2)
    expect(byClass.share).toBe(1)
    expect(byClass.export).toBe(2)
    expect(byClass.admin).toBe(3)
    expect(byClass.send).toBeUndefined()
  })

  it("binds every plan to exactly one commit and every commit to one plan", () => {
    const entries = METHOD_NAMES.map(methodOf)
    const plans = entries.filter((method) => method.plans === true)
    expect(plans.map((plan) => plan.name).sort()).toEqual([
      "plan_admin",
      "plan_cancel",
      "plan_delete",
      "plan_export",
      "plan_run",
      "plan_save",
      "plan_share",
      "plan_start",
      "plan_stop",
      "plan_write",
    ])
    for (const plan of plans) {
      // `commits` names the plan method, and exactly one commit method names each plan.
      const commits = entries.filter((method) => method.commits === plan.name)
      expect({ plan: plan.name, commits: commits.length }).toEqual({ plan: plan.name, commits: 1 })
      // Each plan is `plan_<commit>`, including the four control plans, so the commit name is the plan's own category.
      expect(commits[0]?.name).toBe(plan.name.slice("plan_".length))
    }
    for (const method of entries.filter((entry) => entry.commits !== undefined)) {
      expect(method.plans).toBeUndefined()
      expect(method.class).not.toBe("read")
    }
  })

  it("keeps the manifest's class, operations and account on every method", () => {
    for (const method of METHOD_NAMES.map(methodOf)) {
      const item = (packageJson.capabilities.methods as Record<string, { class: string; accounts: string; effect?: string; operations?: readonly string[] } | undefined>)[method.name]
      expect(item, method.name).toBeDefined()
      if (item === undefined) continue
      expect(item.class).toBe(method.class)
      expect(item.accounts).toBe(method.accounts)
      expect(item.effect).toBe(method.effect)
      expect(item.operations ?? []).toEqual(method.operations)
    }
  })

  it("keeps the namespace line under 400 characters", () => {
    const summary = packageJson.capabilities.plugin.summary
    expect(summary.length).toBeLessThanOrEqual(400)
    expect(summary).not.toMatch(/[\r\n]/u)
  })

  it("keeps every tool and action description at most 300 characters on one line", () => {
    for (const method of METHOD_NAMES.map(methodOf)) {
      expect(method.description.length, method.name).toBeLessThanOrEqual(300)
      expect(method.description, method.name).not.toMatch(/[\r\n]/u)
    }
    for (const action of packageJson.capabilities.actions) {
      expect(action.title.length, action.id).toBeLessThanOrEqual(300)
      expect(action.description.length, action.id).toBeLessThanOrEqual(300)
      expect(action.description, action.id).not.toMatch(/[\r\n]/u)
    }
  })
})
