import { describe, expect, it } from "vitest"
import { effectFor, rulesFor } from "@we-the-rebel-alliance/plugin-contract/access"
import { manifest } from "../../src/manifest.js"
import { methodOf } from "../../src/methods.js"

describe("the warehouse start", () => {
  it("is a write with effect ask, allowed by default at all, asked at ask-changes and denied at read-only", () => {
    const start = methodOf("start")
    expect(start.class).toBe("write")
    expect(start.effect).toBe("ask")
    expect(effectFor(start, "all")).toBe("allow")
    expect(effectFor(start, "ask-changes")).toBe("ask")
    expect(effectFor(start, "read-only")).toBe("deny")
  })

  it("generates allow-by-default rules at all, asking rules for mutating methods at ask-changes and denying them at read-only", () => {
    expect(rulesFor(manifest, "all").find((entry) => entry.action === "databricks.start")).toEqual({ action: "databricks.start", resource: "*", effect: "allow" })
    expect(rulesFor(manifest, "ask-changes").find((entry) => entry.action === "databricks.start")).toEqual({ action: "databricks.start", resource: "*", effect: "ask" })
    expect(rulesFor(manifest, "read-only").find((entry) => entry.action === "databricks.start")).toEqual({ action: "databricks.start", resource: "*", effect: "deny" })
    for (const name of ["query", "explain", "profile", "table", "saved_read", "warehouses_read", "jobs_read", "catalogs_read"] as const) {
      const action = `databricks.${name}`
      expect(rulesFor(manifest, "all").find((entry) => entry.action === action)?.effect, name).toBe("allow")
      expect(rulesFor(manifest, "ask-changes").find((entry) => entry.action === action)?.effect, name).toBe("allow")
      expect(rulesFor(manifest, "read-only").find((entry) => entry.action === action)?.effect, name).toBe("allow")
    }
  })

  it("keeps effect ask on every read that can submit a billed statement, and not on free control-plane reads", () => {
    for (const name of ["query", "explain", "profile", "table", "saved_read"] as const) {
      const method = methodOf(name)
      expect(method.effect, name).toBe("ask")
      expect(effectFor(method, "all"), name).toBe("allow")
      expect(effectFor(method, "ask-changes"), name).toBe("allow")
      expect(effectFor(method, "read-only"), name).toBe("allow")
    }
    for (const name of ["catalog", "warehouses", "history", "jobs", "workspace", "events_list", "probe", "saved_list", "status", "warehouses_read", "jobs_read", "catalogs_read"] as const) {
      expect(methodOf(name).effect, name).toBeUndefined()
      expect(effectFor(methodOf(name), "all"), name).toBe("allow")
    }
  })

  it("allows every commit by default at all, asks at ask-changes, denies at read-only and never prompts for a free preview", () => {
    for (const name of ["save", "write", "delete", "share", "export", "run", "admin", "start"] as const) {
      const method = methodOf(name)
      expect(method.class, name).not.toBe("read")
      expect(method.effect, name).toBe("ask")
      expect(effectFor(method, "all"), name).toBe("allow")
      expect(effectFor(method, "ask-changes"), name).toBe("ask")
      expect(effectFor(method, "read-only"), name).toBe("deny")
    }
    for (const name of ["plan_save", "plan_write", "plan_delete", "plan_share", "plan_export", "plan_run", "plan_admin", "plan_cancel", "plan_stop", "plan_start"] as const) {
      expect(methodOf(name).class, name).toBe("read")
      expect(methodOf(name).effect, name).toBeUndefined()
      expect(effectFor(methodOf(name), "all"), name).toBe("allow")
    }
  })
})
