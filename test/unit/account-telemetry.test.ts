// The account events of contract §19: one recorder per handler table, and every status list gives it its accounts.
// A ready account is signed in, an account that has never signed in needs a sign-in, and a repeated state writes nothing.
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { DatabricksError } from "../../src/domain/errors.js"
import type { Deps } from "../../src/handlers/deps.js"
import { createHandlers } from "../../src/handlers/index.js"
import { manifest, version } from "../../src/manifest.js"

const TRACE = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"

const call = {
  sessionID: "s",
  agent: "a",
  messageID: "m",
  id: "c",
  signal: new AbortController().signal,
  account: "personal",
  progress: async () => {},
  bus: {},
  access: { rules: [] },
  unguardedAgents: async () => ({ ok: true, agents: [] }),
  door: "rpc",
  traceparent: TRACE,
} as never

const deps = (): Deps =>
  ({
    options: { accounts: { personal: { mode: "interactive" }, work: { mode: "interactive" } } },
    auth: {
      account: (alias: string) => ({ alias, host: "https://example.cloud.databricks.com" }),
    },
    databricks: {
      me: async (alias: string) => {
        if (alias === "personal") return { id: "42", userName: "ana@example.com", displayName: "Ana" }
        throw new DatabricksError("AUTH_REQUIRED", "The Databricks sign-in is required.", "Run /connect and choose Databricks.")
      },
    },
  }) as unknown as Deps

interface EventLine {
  readonly type: string
  readonly traceparent?: string
  readonly tracestate?: string
  readonly data: Record<string, unknown>
}

function events(home: string): EventLine[] {
  const text = readFileSync(join(home, "opencode", "plugin-data", "databricks", "events.jsonl"), "utf8")
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as EventLine)
}

describe("the account event envelope", () => {
  let home: string
  let previous: string | undefined

  beforeEach(() => {
    previous = process.env["XDG_DATA_HOME"]
    home = mkdtempSync(join(tmpdir(), "databricks-telemetry-"))
    process.env["XDG_DATA_HOME"] = home
  })

  afterEach(() => {
    if (previous === undefined) delete process.env["XDG_DATA_HOME"]
    else process.env["XDG_DATA_HOME"] = previous
    rmSync(home, { recursive: true, force: true })
  })

  it("records each account's state once, through the one recorder the handler table builds", async () => {
    const status = createHandlers({ deps: deps(), manifest, version, hostVersion: "2.5.1", accountProblems: [] }).status!
    const answer = (await status.run({}, call)) as { accounts: { alias: string; state: string }[] }
    expect(answer.accounts.map(({ alias, state }) => ({ alias, state }))).toEqual([
      { alias: "personal", state: "ready" },
      { alias: "work", state: "needs_sign_in" },
    ])
    expect(events(home).map((event) => [event.type, event.data["account"], event.data["state"]])).toEqual([
      ["account.signed_in@1", "personal", "ready"],
      ["account.needs_sign_in@1", "work", "needs_sign_in"],
    ])

    await status.run({}, call)
    expect(events(home)).toHaveLength(2)
  })

  it("continues the call's trace onto every account event", async () => {
    const status = createHandlers({ deps: deps(), manifest, version, hostVersion: "2.5.1", accountProblems: [] }).status!
    await status.run({}, call)

    const written = events(home)
    expect(written).toHaveLength(2)
    // The W3C traceparent the call carried survives onto the record, so the collector sees one trace, not a new root.
    expect(written.map((event) => event.traceparent)).toEqual([TRACE, TRACE])
  })
})
