/**
 * Owner identifiers are truthful observations: a person's address stays mailto and a non-address provider subject keeps
 * its provider bytes without host, role or principal segments.
 */
import { describe, expect, it } from "vitest"
import { ownerOf } from "../../src/handlers/sources/owner.js"

const HOST = "https://dbc-work.cloud.databricks.com"

describe("source owner identifiers", () => {
  it("keeps an address observation as mailto and a display label on one line", () => {
    expect(ownerOf({ id: "42", userName: "ana@example.com", displayName: "Ana\nSilva" }, HOST)).toEqual({
      id: "mailto:ana@example.com",
      label: "Ana Silva",
    })
  })

  it("uses a non-address provider subject without inventing a host, role or issuer", () => {
    const owner = ownerOf({ id: "99", userName: "7f3e2a10-5c4b-4d8e-9a1f-2b6c8d0e4f12", displayName: "Refresh SP" }, HOST)
    expect(owner.id).toBe("databricks:7f3e2a10-5c4b-4d8e-9a1f-2b6c8d0e4f12")
    expect(owner.id).not.toContain(HOST)
    expect(owner.id).not.toContain(":principal:")
    expect(owner.id).not.toContain(":user:")
    expect(owner.label).toBe("Refresh SP")
  })
})
