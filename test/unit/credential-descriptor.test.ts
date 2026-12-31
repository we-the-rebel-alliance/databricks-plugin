import { describe, expect, it } from "vitest"
import { settingsOf } from "../../src/auth/accounts.js"
import { patToken } from "../../src/auth/headless.js"
import { loadOptions } from "../../src/options.js"

describe("the host-neutral env credential descriptor", () => {
  it("acts as tokenEnv for a pat account and holds no secret", () => {
    const options = loadOptions({
      accounts: {
        work: {
          mode: "pat",
          host: "https://dbc-work.cloud.databricks.com",
          credential: { kind: "env", name: "DATABRICKS_WORK_AUTH" },
        },
      },
    })
    const settings = settingsOf(options, "work")
    expect(settings?.tokenEnv).toBe("DATABRICKS_WORK_AUTH")
    if (settings === undefined) throw new Error("expected work settings")
    const minted = patToken("work", settings, { DATABRICKS_WORK_AUTH: "synthetic-work-access" })
    expect(minted.accessToken).toBe("synthetic-work-access")
    expect(JSON.stringify(options)).not.toContain("synthetic-work-access")
  })

  it("refuses a pasted or mismatched descriptor and a non-pat use", () => {
    expect(() =>
      loadOptions({
        accounts: { work: { mode: "pat", host: "https://dbc-work.cloud.databricks.com", credential: { kind: "pasted", value: "synthetic-secret" } } },
      }),
    ).toThrow(/OPTIONS_INVALID/)
    expect(() =>
      settingsOf(
        loadOptions({
          accounts: { work: { mode: "pat", host: "https://dbc-work.cloud.databricks.com", tokenEnv: "ONE", credential: { kind: "env", name: "TWO" } } },
        }),
        "work",
      ),
    ).toThrow(/OPTIONS_INVALID/)
    expect(() =>
      settingsOf(
        loadOptions({
          accounts: { work: { mode: "interactive", host: "https://dbc-work.cloud.databricks.com", credential: { kind: "env", name: "DATABRICKS_WORK_AUTH" } } },
        }),
        "work",
      ),
    ).toThrow(/OPTIONS_INVALID/)
  })
})
