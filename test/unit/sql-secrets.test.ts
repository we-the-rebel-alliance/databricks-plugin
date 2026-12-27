/**
 * Token-based secret redaction for `CREATE`/`ALTER CONNECTION`, `CREATE`/`ALTER SERVER` and `CREATE`/`ALTER ... CREDENTIAL`
 * plans: secret option values stay in memory through the kit's `secret` / `call.secret`, never in the preview, question
 * or persisted SQLite plan, while ordinary SQL statements stay stored normally so they continue to commit across restarts.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { register, type RegisterContext } from "@we-the-rebel-alliance/plugin-contract/register"
import packageJson from "../../package.json" with { type: "json" }
import { createDatabricksClient } from "../../src/provider/client.js"
import { createReadGuard } from "../../src/provider/guards/read.js"
import { createLedger } from "../../src/provider/ledger.js"
import { createHandlers } from "../../src/handlers/index.js"
import { loadOptions } from "../../src/options.js"
import type { Deps } from "../../src/handlers/deps.js"
import type { Warehouse } from "../../src/ports.js"
import { redactSqlSecrets, restoreSqlSecrets } from "../../src/provider/sql/secrets.js"
import { fakeAuth, fakeDatabricks } from "./fake-databricks.js"

// The kit measures how long it holds a plan's secret on the real clock, so the plan's clock has to be the real one too.
const NOW = Date.now()
const HOST = "https://dbc-work.cloud.databricks.com"
const warehouse: Warehouse = {
  id: "wh-work",
  name: "work-small",
  state: "RUNNING",
  warehouseType: "PRO",
  serverless: true,
  clusterSize: "Small",
  autoStopMins: 5,
  minNumClusters: 1,
  maxNumClusters: 4,
  numClusters: 1,
}

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "databricks-secrets-"))
  dirs.push(dir)
  const dbPath = join(dir, "execution.sqlite")
  const account = {
    alias: "work",
    host: HOST,
    token: "example-work-credential",
    me: { id: "42", userName: "ana@work.example" },
    warehouses: [warehouse],
    tables: { "main.sales.orders": { fullName: "main.sales.orders", tableType: "MANAGED" } },
    catalogs: [{ name: "main" }],
    schemas: { main: [{ name: "sales" }] },
    history: [],
  }
  const fake = fakeDatabricks({ accounts: [account] })
  const auth = fakeAuth([account], { work: { warehouse: "wh-work", catalog: "main", schema: "sales" } })
  const options = loadOptions({
    access: "all",
    admin: { enabled: true },
    accounts: { work: { warehouse: "wh-work", catalog: "main", schema: "sales" } },
    resultsDir: join(dir, "results"),
  })
  const clock = { now: () => NOW, uuid: () => "id-1" }
  const ledger = createLedger({ path: join(dir, "spend.jsonl"), now: () => new Date(NOW) })
  const databricks = createDatabricksClient({ auth, fetch: fake.fetch, clock, maxAttempts: 1, retryBaseMs: 1 })
  const deps = {
    options,
    access: options.access,
    auth,
    databricks,
    reads: createReadGuard({ options, auth, databricks, ledger, clock }),
    ledger,
    clock,
  } as unknown as Deps
  const handlers = createHandlers({ deps, manifest: packageJson.capabilities as never, version: packageJson.version, hostVersion: "2.6.7", accountProblems: [] })
  const rpcHandlers = new Map<string, (input: unknown, call: unknown) => Promise<unknown>>()
  const permissionCalls: Record<string, unknown>[] = []
  const agents = [{ id: "build", permissions: [] as unknown[] }]
  const context = {
    options: { access: "all", accounts: { work: {} } },
    agent: {
      async transform(callback: (editor: { list(): typeof agents; update(id: string, update: (agent: { permissions: unknown[] }) => void): void }) => void) {
        callback({ list: () => agents, update: (id, update) => { const found = agents.find((a) => a.id === id); if (found) update(found) } })
        return { dispose: async () => undefined }
      },
      list: async () => ({ data: agents }),
      get: async () => ({ data: { permissions: [] } }),
    },
    session: { get: async () => ({ agent: "build", permissions: [] }) },
    permission: {
      assert: async (entry: Record<string, unknown>) => {
        permissionCalls.push(entry)
      },
      hook: async () => ({ dispose: async () => undefined }),
      list: async () => [],
      reply: async () => undefined,
    },
    rpc: {
      async register(_def: unknown, table: Readonly<Record<string, (input: unknown, call: unknown) => Promise<unknown>>>) {
        for (const [name, handler] of Object.entries(table)) rpcHandlers.set(name, handler)
        return { events: { emit: async () => undefined }, dispose: async () => undefined }
      },
    },
    tool: { async transform() { return { dispose: async () => undefined } } },
  } as unknown as RegisterContext
  const registration = await register(context, packageJson.capabilities as never, handlers, { execution: { path: dbPath, now: () => NOW } })
  const rpc = async (method: string, input: unknown) =>
    rpcHandlers.get(method)!(
      { sessionID: "session", input },
      { signal: new AbortController().signal, error: (_t: "failed", m: string) => { throw new Error(m) } },
    )
  return { dbPath, fake, rpc, permissionCalls, close: () => registration.dispose() }
}

describe("SQL secret redaction for plans", () => {
  it("redacts connection and credential secret literals via tokens and restores them losslessly", () => {
    const conn = "CrEaTe /* c */ CONNECTION pg_conn\nTYPE postgresql\n`options` (\n  host 'db.example.com',\n  `PaSsWoRd` 'super-secret-password',\n  client_secret 'another-secret-value',\n  unknown_opt 'maybe-secret-12345'\n)"
    const result = redactSqlSecrets(conn)
    expect(result).toBeDefined()
    expect(result?.redacted).toContain("host 'db.example.com'")
    expect(result?.redacted).toContain("'[redacted]'")
    expect(result?.redacted).not.toContain("super-secret-password")
    expect(result?.redacted).not.toContain("another-secret-value")
    expect(result?.redacted).not.toContain("maybe-secret-12345")
    expect(restoreSqlSecrets(result?.redacted ?? "", result?.spans ?? [], result?.values ?? [])).toBe(conn)

    const cred = "ALTER STORAGE CREDENTIAL my_cred WITH (token 'cred-token-987654')"
    const credRes = redactSqlSecrets(cred)
    expect(credRes).toBeDefined()
    expect(credRes?.redacted).not.toContain("cred-token-987654")
    expect(restoreSqlSecrets(credRes?.redacted ?? "", credRes?.spans ?? [], credRes?.values ?? [])).toBe(cred)

    expect(redactSqlSecrets("CREATE TABLE main.sales.orders (id INT)")).toBeUndefined()
  })

  it("handles each statement case end to end (hidden text, question, file contents, submitted SQL)", async () => {
    const secret = "example-value-4711"
    const cases: readonly {
      readonly name: string
      readonly planMethod: "plan_run" | "plan_write"
      readonly commitMethod: "run" | "write"
      readonly sql: string
      readonly hidden: readonly string[]
      readonly shown: readonly string[]
      readonly fileMustNotContain: readonly string[]
      readonly fileMayContain?: readonly string[]
    }[] = [
      {
        name: "emoji comment before password",
        planMethod: "plan_run",
        commitMethod: "run",
        sql: `/* 🔑🔑🔑🔑🔑🔑🔑🔑🔑🔑🔑🔑🔑🔑🔑🔑🔑🔑🔑🔑🔑🔑🔑 */ CREATE CONNECTION c TYPE postgresql OPTIONS (password '${secret}')`,
        hidden: [secret, secret.slice(-6)],
        shown: ["CREATE CONNECTION", "'[redacted]'"],
        fileMustNotContain: [secret, secret.slice(-6)],
      },
      {
        name: "joined SQL string literals",
        planMethod: "plan_run",
        commitMethod: "run",
        sql: `CREATE CONNECTION c TYPE postgresql OPTIONS (password 'abc' '${secret}', host 'h')`,
        hidden: [secret, "'abc'"],
        shown: ["host 'h'", "'[redacted]'"],
        fileMustNotContain: [secret, secret.slice(-6)],
      },
      {
        name: "concat expression",
        planMethod: "plan_run",
        commitMethod: "run",
        sql: `CREATE CONNECTION c TYPE postgresql OPTIONS (password concat('a', '${secret}'))`,
        hidden: [secret],
        shown: ["'[redacted]'"],
        fileMustNotContain: [secret],
      },
      {
        name: "dollar-quoted secret",
        planMethod: "plan_run",
        commitMethod: "run",
        sql: `CREATE CONNECTION c TYPE postgresql OPTIONS (password $$${secret}$$)`,
        hidden: [secret],
        shown: ["'[redacted]'"],
        fileMustNotContain: [secret],
      },
      {
        name: "nested credential WITH block",
        planMethod: "plan_run",
        commitMethod: "run",
        sql: `CREATE STORAGE CREDENTIAL sc WITH (AWS (role_arn 'arn:aws:iam::123:role/r'), token '${secret}')`,
        hidden: [secret, "arn:aws:iam::123:role/r"],
        shown: ["CREATE STORAGE CREDENTIAL", "'[redacted]'"],
        fileMustNotContain: [secret, "arn:aws:iam::123:role/r"],
      },
      {
        name: "jdbc url with password query param",
        planMethod: "plan_run",
        commitMethod: "run",
        sql: `CREATE CONNECTION c TYPE postgresql OPTIONS (url 'jdbc:postgresql://h/db?password=${secret}')`,
        hidden: [secret],
        shown: ["'[redacted]'"],
        fileMustNotContain: [secret],
      },
      {
        name: "url with inline user:password",
        planMethod: "plan_run",
        commitMethod: "run",
        sql: `CREATE CONNECTION c TYPE postgresql OPTIONS (url 'https://ana:${secret}@h/db')`,
        hidden: [secret],
        shown: ["'[redacted]'"],
        fileMustNotContain: [secret],
      },
      {
        name: "CREATE SERVER alias",
        planMethod: "plan_run",
        commitMethod: "run",
        sql: `CREATE SERVER c TYPE postgresql OPTIONS (password '${secret}')`,
        hidden: [secret],
        shown: ["CREATE SERVER", "'[redacted]'"],
        fileMustNotContain: [secret],
      },
      {
        name: "CREATE CONNECTION inside BEGIN script",
        planMethod: "plan_run",
        commitMethod: "run",
        sql: `BEGIN CREATE CONNECTION c TYPE postgresql OPTIONS (password '${secret}'); END`,
        hidden: [secret],
        shown: ["CREATE CONNECTION", "'[redacted]'"],
        fileMustNotContain: [secret],
      },
      {
        name: "repeated secret value across safe option and comment",
        planMethod: "plan_run",
        commitMethod: "run",
        sql: `CREATE CONNECTION c TYPE postgresql OPTIONS (user '${secret}', password '${secret}') COMMENT '${secret}'`,
        hidden: [secret],
        shown: ["'[redacted]'"],
        fileMustNotContain: [secret],
      },
      {
        name: "Snowflake user and sfRole sharing a non-secret name",
        planMethod: "plan_run",
        commitMethod: "run",
        sql: `CREATE CONNECTION sf TYPE snowflake OPTIONS (user 'ACCOUNTADMIN', sfRole 'ACCOUNTADMIN', password '${secret}')`,
        hidden: [secret],
        shown: ["user 'ACCOUNTADMIN'", "sfRole 'ACCOUNTADMIN'", "'[redacted]'"],
        fileMustNotContain: [secret],
        fileMayContain: ["ACCOUNTADMIN"],
      },
      {
        name: "ordinary table named connection",
        planMethod: "plan_write",
        commitMethod: "write",
        sql: "CREATE TABLE main.sales.connection AS SELECT * FROM main.sales.orders WHERE region = 'north'",
        hidden: [],
        shown: ["region = 'north'"],
        fileMustNotContain: ["'[redacted]'"],
        fileMayContain: ["region = 'north'"],
      },
      {
        name: "ordinary table named credential",
        planMethod: "plan_write",
        commitMethod: "write",
        sql: "CREATE TABLE main.sales.credential (id INT) COMMENT 'plain'",
        hidden: [],
        shown: ["COMMENT 'plain'"],
        fileMustNotContain: ["'[redacted]'"],
        fileMayContain: ["COMMENT 'plain'"],
      },
      {
        name: "foreign catalog using connection",
        planMethod: "plan_run",
        commitMethod: "run",
        sql: "CREATE FOREIGN CATALOG f USING CONNECTION c OPTIONS (authorized_paths 's3://b/p')",
        hidden: [],
        shown: ["s3://b/p"],
        fileMustNotContain: ["'[redacted]'"],
        fileMayContain: ["s3://b/p"],
      },
      {
        name: "parameter marker password :pw",
        planMethod: "plan_run",
        commitMethod: "run",
        sql: "CREATE CONNECTION c TYPE postgresql OPTIONS (host 'h', password :pw)",
        hidden: [],
        shown: ["password :pw"],
        fileMustNotContain: ["'[redacted]'"],
        fileMayContain: ["password :pw"],
      },
    ]

    for (const entry of cases) {
      const { dbPath, fake, rpc, permissionCalls, close } = await setup()
      try {
        const planned = (await rpc(entry.planMethod, { account: "work", warehouse: "wh-work", sql: entry.sql })) as {
          planId: string
          output: { sql: string }
          changes: string[]
        }
        const fileText = readFileSync(dbPath, "utf8") + (existsSync(`${dbPath}-wal`) ? readFileSync(`${dbPath}-wal`, "utf8") : "")
        for (const text of entry.hidden) {
          expect(planned.output.sql, `${entry.name}: output hides ${text}`).not.toContain(text)
          expect(planned.changes.join("\n"), `${entry.name}: changes hides ${text}`).not.toContain(text)
        }
        for (const text of entry.fileMustNotContain) {
          expect(fileText, `${entry.name}: sqlite omits ${text}`).not.toContain(text)
        }
        for (const text of entry.fileMayContain ?? []) {
          expect(fileText, `${entry.name}: sqlite keeps ${text}`).toContain(text)
        }

        const beforeAsk = permissionCalls.length
        await rpc(entry.commitMethod, { planId: planned.planId })
        const askText = JSON.stringify(permissionCalls.slice(beforeAsk).map((item) => item.metadata))
        for (const text of entry.hidden) {
          expect(askText, `${entry.name}: question hides ${text}`).not.toContain(text)
        }
        for (const text of entry.shown) {
          expect(askText, `${entry.name}: question shows ${text}`).toContain(text)
        }
        expect(fake.state.statementsSubmitted, `${entry.name}: submitted once`).toHaveLength(1)
        expect((fake.state.statementsSubmitted[0] as { statement?: string }).statement, `${entry.name}: exact SQL sent`).toBe(entry.sql)
      } finally {
        await close()
      }
    }
  }, 60_000)

  it("refuses committing a secret-bearing plan when secret values are missing after a restart", async () => {
    const { dbPath, fake, rpc, close } = await setup()
    const secretPw = "restart-secret-password-99"
    const sql = `CREATE CONNECTION pg_conn TYPE postgresql OPTIONS (host 'db.example.com', password '${secretPw}')`
    const planned = (await rpc("plan_run", { account: "work", warehouse: "wh-work", sql })) as { planId: string }
    await close()

    const account = {
      alias: "work",
      host: HOST,
      token: "example-work-credential",
      me: { id: "42", userName: "ana@work.example" },
      warehouses: [warehouse],
      tables: { "main.sales.orders": { fullName: "main.sales.orders", tableType: "MANAGED" } },
      catalogs: [{ name: "main" }],
      schemas: { main: [{ name: "sales" }] },
      history: [],
    }
    const fake2 = fakeDatabricks({ accounts: [account] })
    const auth2 = fakeAuth([account], { work: { warehouse: "wh-work", catalog: "main", schema: "sales" } })
    const options2 = loadOptions({ access: "all", admin: { enabled: true }, accounts: { work: { warehouse: "wh-work", catalog: "main", schema: "sales" } } })
    const clock2 = { now: () => NOW, uuid: () => "id-2" }
    const ledger2 = createLedger({ path: join(mkdtempSync(join(tmpdir(), "db-l-")), "spend.jsonl"), now: () => new Date(NOW) })
    const db2 = createDatabricksClient({ auth: auth2, fetch: fake2.fetch, clock: clock2, maxAttempts: 1, retryBaseMs: 1 })
    const deps2 = { options: options2, access: options2.access, auth: auth2, databricks: db2, reads: createReadGuard({ options: options2, auth: auth2, databricks: db2, ledger: ledger2, clock: clock2 }), ledger: ledger2, clock: clock2 } as unknown as Deps
    const handlers2 = createHandlers({ deps: deps2, manifest: packageJson.capabilities as never, version: packageJson.version, hostVersion: "2.6.7", accountProblems: [] })
    const rpcHandlers2 = new Map<string, (input: unknown, call: unknown) => Promise<unknown>>()
    const ctx2 = {
      options: { access: "all", accounts: { work: {} } },
      agent: { async transform() { return { dispose: async () => undefined } }, list: async () => ({ data: [] }), get: async () => ({ data: { permissions: [] } }) },
      session: { get: async () => ({ agent: "build", permissions: [] }) },
      permission: { assert: async () => undefined, hook: async () => ({ dispose: async () => undefined }), list: async () => [], reply: async () => undefined },
      rpc: { async register(_d: unknown, t: Record<string, (i: unknown, c: unknown) => Promise<unknown>>) { for (const [k, v] of Object.entries(t)) rpcHandlers2.set(k, v); return { events: { emit: async () => undefined }, dispose: async () => undefined } } },
      tool: { async transform() { return { dispose: async () => undefined } } },
    } as unknown as RegisterContext
    const reg2 = await register(ctx2, packageJson.capabilities as never, handlers2, { execution: { path: dbPath, now: () => NOW } })
    try {
      await expect(
        rpcHandlers2.get("run")!(
          { sessionID: "session", input: { planId: planned.planId } },
          { signal: new AbortController().signal, error: (_t: "failed", m: string) => { throw new Error(m) } },
        ),
      ).rejects.toThrow(/PLAN_INVALID|Preview again/i)
      expect(fake.state.statementsSubmitted).toHaveLength(0)
      expect(fake2.state.statementsSubmitted).toHaveLength(0)
    } finally {
      await reg2.dispose()
    }
  })
})
