import { describe, expect, it } from "vitest"
import { effectFor, rulesFor } from "@we-the-rebel-alliance/plugin-contract/access"
import { manifest } from "../../src/manifest.js"
import { methodOf } from "../../src/methods.js"

describe("the warehouse start", () => {
  it("is a write with effect ask, so it asks even at all and is off at read-only", () => {
    const start = methodOf("start")
    expect(start.class).toBe("write")
    expect(start.effect).toBe("ask")
    expect(effectFor(start, "all")).toBe("ask")
    expect(effectFor(start, "ask-changes")).toBe("ask")
    expect(effectFor(start, "read-only")).toBe("deny")
  })

  it("generates an asking rule for databricks.start at all", () => {
    const rule = rulesFor(manifest, "all").find((entry) => entry.action === "databricks.start")
    expect(rule).toEqual({ action: "databricks.start", resource: "*", effect: "ask" })
  })

  it("asks for every read that can submit a billed statement, and not for free control-plane reads", () => {
    for (const name of ["query", "explain", "profile", "table", "saved_read"] as const) {
      const method = methodOf(name)
      expect(method.effect, name).toBe("ask")
      expect(effectFor(method, "all"), name).toBe("ask")
      expect(effectFor(method, "read-only"), name).toBe("ask")
    }
    for (const name of ["catalog", "warehouses", "history", "jobs", "workspace", "events_list", "probe", "saved_list", "status"] as const) {
      expect(methodOf(name).effect, name).toBeUndefined()
      expect(effectFor(methodOf(name), "all"), name).toBe("allow")
    }
  })

  it("asks on every commit that can spend, and never on a free preview", () => {
    for (const name of ["save", "write", "delete", "share", "export", "run", "admin", "start"] as const) {
      const method = methodOf(name)
      expect(method.class, name).not.toBe("read")
      expect(method.effect, name).toBe("ask")
      expect(effectFor(method, "all"), name).toBe("ask")
      expect(effectFor(method, "read-only"), name).toBe("deny")
    }
    for (const name of ["plan_save", "plan_write", "plan_delete", "plan_share", "plan_export", "plan_run", "plan_admin", "plan_cancel", "plan_stop", "plan_start"] as const) {
      expect(methodOf(name).class, name).toBe("read")
      expect(methodOf(name).effect, name).toBeUndefined()
    }
  })
})
