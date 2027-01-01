/**
 * Direct proof of the programmatic Databricks synthetic fixture and its independent transport adapter. These tests do
 * not call a live provider, a model, the generic conformance worker or `plugin-kit check`. They exercise the public
 * fixture factory, immutable reference, exact positive inputs and expected effects, independent state transitions,
 * ordered boundary attempts, refusals, fresh asks and negative controls.
 */
import { createHash } from "node:crypto"
import { appendFileSync, cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { describe, expect, test } from "vitest"
import {
  isTrustedSyntheticFixture,
  syntheticProviderFixture,
  type SyntheticAsk,
  type SyntheticEffectInput,
  type SyntheticFetchRequest,
  type SyntheticProviderContext,
  type SyntheticProviderFixtureSpec,
} from "@we-the-rebel-alliance/plugin-contract/conformance"
import { createAuth } from "../../src/auth/index.js"
import type { AuthContext, HostConnection, HostCredential, MethodRegistration } from "../../src/auth/types.js"
import { createHandlers } from "../../src/handlers/index.js"
import type { Deps } from "../../src/handlers/deps.js"
import { manifest, version } from "../../src/manifest.js"
import { loadOptions } from "../../src/options.js"
import { signInMetadata } from "../../src/auth/credential.js"
import {
  DATABRICKS_ACTION_SQL,
  DATABRICKS_COMMIT_METHODS,
  DATABRICKS_FIXTURE_ACCOUNTS,
  DATABRICKS_FIXTURE_BASE_NOW,
  DATABRICKS_FIXTURE_REFERENCE,
  DATABRICKS_PERSONAL_CREDENTIAL,
  DATABRICKS_PERSONAL_HOST,
  DATABRICKS_SAVED_QUERY_BINDING,
  DATABRICKS_WORK_CREDENTIAL,
  DATABRICKS_WORK_HOST,
  DATABRICKS_WRAPPED_SAVE_SQL,
  createDatabricksFixtureAdapter,
  createFixture,
  databricksAnswerAsk,
  databricksAskResources,
  databricksFixtureAdapters,
  databricksFixtureController,
  databricksFixtureFetch,
  databricksSyntheticFixture,
  type DatabricksFixtureAlias,
  type DatabricksFixtureAttempt,
  type DatabricksFixtureState,
  type HistoryRecord,
  type RunRecord,
  type SyntheticProviderFixture,
} from "./synthetic-fixture.js"
import { applyTransition, effectProblems, sameJson, transitionProblems } from "./fixture-checks.js"

const clone = <T>(value: T): T => structuredClone(value)

const request = (
  method: "GET" | "POST",
  path: string,
  alias: DatabricksFixtureAlias,
  options: { readonly body?: unknown; readonly bodyText?: string; readonly token?: string; readonly headers?: Record<string, string>; readonly account?: string } = {},
): SyntheticFetchRequest => {
  const host = alias === "work" ? DATABRICKS_WORK_HOST : DATABRICKS_PERSONAL_HOST
  const token = options.token ?? (alias === "work" ? DATABRICKS_WORK_CREDENTIAL : DATABRICKS_PERSONAL_CREDENTIAL)
  const url = path.startsWith("http") ? path : `${host}${path}`
  const bodyText = method === "POST" ? (options.bodyText ?? JSON.stringify(options.body ?? {})) : (options.bodyText ?? "")
  let json: unknown
  if (bodyText.trim() !== "") {
    try {
      json = JSON.parse(bodyText)
    } catch {
      json = undefined
    }
  }
  return {
    url,
    method,
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json",
      ...(method === "POST" && options.bodyText === undefined ? { "content-type": "application/json" } : {}),
      ...(options.bodyText !== undefined && method === "POST" ? { "content-type": "application/json" } : {}),
      ...(options.headers ?? {}),
    },
    body: bodyText,
    json,
    ...(options.account === undefined ? {} : { account: options.account }),
  }
}

const statementBody = (sql: string, tool: string, options: { readonly parameters?: unknown[]; readonly extras?: Record<string, unknown>; readonly catalog?: string; readonly schema?: string } = {}) => ({
  statement: sql,
  warehouse_id: "wh-work",
  ...(options.catalog === undefined ? {} : { catalog: options.catalog }),
  ...(options.schema === undefined ? {} : { schema: options.schema }),
  ...(options.parameters === undefined ? {} : { parameters: options.parameters }),
  row_limit: 100,
  byte_limit: 1048576,
  disposition: tool === "save" ? "EXTERNAL_LINKS" : "INLINE",
  format: tool === "save" ? "ARROW_STREAM" : "JSON_ARRAY",
  wait_timeout: tool === "save" ? "50s" : "50s",
  on_wait_timeout: tool === "save" ? "CONTINUE" : "CANCEL",
  query_tags: [
    { key: "oc_tool", value: tool },
    { key: "oc_plugin", value: "databricks" },
    { key: "oc_plan", value: "plan-fixture" },
  ],
  ...(options.extras ?? {}),
})

const mutationRequest = (commit: (typeof DATABRICKS_COMMIT_METHODS)[number]): SyntheticFetchRequest => {
  switch (commit) {
    case "write":
      return request("POST", "/api/2.0/sql/statements", "work", { body: statementBody(DATABRICKS_ACTION_SQL.write, "write") })
    case "delete":
      return request("POST", "/api/2.0/sql/statements", "work", { body: statementBody(DATABRICKS_ACTION_SQL.delete, "delete") })
    case "share":
      return request("POST", "/api/2.0/sql/statements", "work", { body: statementBody(DATABRICKS_ACTION_SQL.share, "share") })
    case "export":
      return request("POST", "/api/2.0/sql/statements", "work", { body: statementBody(DATABRICKS_ACTION_SQL.export, "export") })
    case "save":
      return request("POST", "/api/2.0/sql/statements", "work", { body: statementBody(DATABRICKS_WRAPPED_SAVE_SQL, "save") })
    case "run":
      return request("POST", "/api/2.0/sql/statements", "work", { body: statementBody(DATABRICKS_ACTION_SQL.run, "run") })
    case "admin":
      return request("POST", "/api/2.0/sql/warehouses/wh-edit/edit", "work", {
        body: {
          name: "wh-edit",
          cluster_size: "Medium",
          min_num_clusters: 1,
          max_num_clusters: 1,
          auto_stop_mins: 5,
          enable_serverless_compute: true,
          warehouse_type: "PRO",
        },
      })
    case "cancel":
      return request("POST", "/api/2.0/sql/statements/stmt-running/cancel", "work", { body: {} })
    case "stop":
      return request("POST", "/api/2.0/sql/warehouses/wh-stop/stop", "work", { body: {} })
    case "start":
      return request("POST", "/api/2.0/sql/warehouses/wh-start/start", "work", { body: {} })
  }
}

const contextFor = (
  state: DatabricksFixtureState,
  account: DatabricksFixtureAlias | undefined,
  effects: SyntheticEffectInput[],
  method?: string,
): SyntheticProviderContext => ({
  state: state as unknown as Record<string, unknown>,
  ...(account === undefined ? {} : { account }),
  ...(method === undefined ? {} : { method }),
  credentials: { work: DATABRICKS_WORK_CREDENTIAL, personal: DATABRICKS_PERSONAL_CREDENTIAL },
  recordEffect: (effect) => effects.push(clone(effect)),
})

describe("the public Databricks syntheticProviderFixture", () => {
  test("is trusted, complete for all methods, ten actions and six sources, and keeps an immutable independent reference", () => {
    const fixture = createFixture()
    expect(isTrustedSyntheticFixture(fixture)).toBe(true)
    expect(fixture.plugin).toBe("databricks")
    expect(fixture.accounts).toEqual(DATABRICKS_FIXTURE_ACCOUNTS)
    expect(fixture.state).toEqual(DATABRICKS_FIXTURE_REFERENCE.state)
    expect(fixture.inputs).toEqual(DATABRICKS_FIXTURE_REFERENCE.inputs)
    expect(fixture.expectedEffects).toEqual(DATABRICKS_FIXTURE_REFERENCE.expectedEffects)
    const withInputs = Object.entries(manifest.methods)
      .filter(([, item]) => item.commits === undefined)
      .map(([method]) => method)
      .sort()
    expect(Object.keys(fixture.inputs).sort()).toEqual(withInputs)
    expect(Object.keys(fixture.expectedEffects).sort()).toEqual([...DATABRICKS_COMMIT_METHODS].sort())
    expect(Object.hasOwn(fixture.expectedEffects, "accounts_add")).toBe(false)
    expect(Object.hasOwn(fixture.expectedEffects, "accounts_remove")).toBe(false)
    for (const action of manifest.actions) {
      expect(DATABRICKS_COMMIT_METHODS).toContain(action.commit)
      expect(fixture.expectedEffects[action.commit]).toBeDefined()
      expect(fixture.inputs[action.preview]).toBeDefined()
    }
    expect(manifest.sources.map((source) => source.method).sort()).toEqual(["catalogs_read", "events_list", "events_list", "jobs_read", "saved_read", "warehouses_read"])
    expect(manifest.sources.map((source) => source.id).sort()).toEqual([
      "databricks.catalogs",
      "databricks.jobs",
      "databricks.queries",
      "databricks.runs",
      "databricks.saved",
      "databricks.warehouses",
    ])
    for (const source of manifest.sources) {
      const method = source.method
      if (method === "events_list") {
        expect(["queries", "runs"]).toContain(fixture.inputs.events_list?.["source"])
      } else {
        expect(fixture.inputs[method]).toBeDefined()
      }
    }
    for (const method of ["table", "explain", "query", "profile", "saved_read"]) {
      expect(fixture.inputs[method]).toBeDefined()
    }
    expect(fixture.inputs.saved_read).toEqual({ scope: { queries: [DATABRICKS_SAVED_QUERY_BINDING] } })

    const assertFrozen = (value: unknown): void => {
      if (typeof value !== "object" || value === null) return
      expect(Object.isFrozen(value)).toBe(true)
      for (const child of Object.values(value as Record<string, unknown>)) assertFrozen(child)
    }
    assertFrozen(DATABRICKS_FIXTURE_REFERENCE)
    expect(() => {
      const state = DATABRICKS_FIXTURE_REFERENCE.state as { workspaces: { work: { warehouses: Record<string, { state: string }> } } }
      state.workspaces.work.warehouses["wh-edit"]!.state = "STOPPED"
    }).toThrow()
    expect(() => {
      const effect = DATABRICKS_FIXTURE_REFERENCE.expectedEffects.write as { target: string }
      effect.target = "wrong"
    }).toThrow()
  })

  test("builds through a supplied public factory, validates its result against the reference, and supports a separate module instance", async () => {
    const before = clone({
      plugin: DATABRICKS_FIXTURE_REFERENCE.plugin,
      accounts: DATABRICKS_FIXTURE_REFERENCE.accounts,
      state: DATABRICKS_FIXTURE_REFERENCE.state,
      inputs: DATABRICKS_FIXTURE_REFERENCE.inputs,
      expectedEffects: DATABRICKS_FIXTURE_REFERENCE.expectedEffects,
    })
    let captured: SyntheticProviderFixtureSpec | undefined
    let calls = 0
    const injected = createFixture((spec) => {
      calls += 1
      captured = spec
      expect(spec.plugin).toBe("databricks")
      expect(spec.accounts).toEqual(before.accounts)
      expect(spec.state).toEqual(before.state)
      expect(spec.inputs).toEqual(before.inputs)
      expect(spec.expectedEffects).toEqual(before.expectedEffects)
      expect(spec.answerAsk).toBe(databricksAnswerAsk)
      expect("options" in spec).toBe(false)
      expect("mcpStatus" in spec).toBe(false)
      expect("uncertain" in spec).toBe(false)
      return syntheticProviderFixture(spec)
    })
    expect(calls).toBe(1)
    expect(isTrustedSyntheticFixture(injected)).toBe(true)
    expect(injected.plugin).toBe("databricks")
    expect(injected.state).not.toBe(DATABRICKS_FIXTURE_REFERENCE.state)
    expect(captured?.state).toEqual(before.state)
    expect(databricksFixtureController(injected)).toBeDefined()

    const controlsInput = { options: { budget: { reserve: "off" } }, mcpStatus: { "databricks-work": { status: "connected" as const } } } satisfies import("./synthetic-fixture.js").DatabricksFixtureControls
    const controls = createFixture(controlsInput)
    expect(isTrustedSyntheticFixture(controls)).toBe(true)
    const withKitFields = (fields: import("./synthetic-fixture.js").DatabricksFixtureControls) =>
      createFixture((spec) => {
        const base = syntheticProviderFixture(spec)
        const cloned = structuredClone(fields)
        const freeze = (value: unknown): unknown => {
          if (typeof value !== "object" || value === null) return value
          for (const child of Object.values(value as Record<string, unknown>)) freeze(child)
          return Object.freeze(value)
        }
        return Object.freeze({ ...base, options: freeze(cloned.options), mcpStatus: freeze(cloned.mcpStatus) }) as SyntheticProviderFixture
      }, fields)
    const extended = withKitFields(controlsInput)
    expect((extended as unknown as Record<string, unknown>)["options"]).toEqual(controlsInput.options)
    expect((extended as unknown as Record<string, unknown>)["mcpStatus"]).toEqual(controlsInput.mcpStatus)
    const defaults = withKitFields({ options: {}, mcpStatus: {} })
    expect((defaults as unknown as Record<string, unknown>)["options"]).toEqual({})
    expect((defaults as unknown as Record<string, unknown>)["mcpStatus"]).toEqual({})
    expect(() => createFixture({ options: { access: "all" } })).toThrow(/SYNTHETIC_FIXTURE_INVALID/)
    expect(() => createFixture({ options: { accounts: {} } })).toThrow(/SYNTHETIC_FIXTURE_INVALID/)
    expect(() => createFixture({ options: { execution: {} } })).toThrow(/SYNTHETIC_FIXTURE_INVALID/)
    expect(() => createFixture({ mcpStatus: { bad: { status: "other" as never } } })).toThrow(/SYNTHETIC_FIXTURE_INVALID/)
    expect(() => createFixture({ unknown: true } as never)).toThrow(/SYNTHETIC_FIXTURE_INVALID/)

    expect(() => createFixture((spec) => syntheticProviderFixture({ ...spec, plugin: "other" }))).toThrow(/SYNTHETIC_FIXTURE_MISMATCH/)
    expect(() => createFixture((spec) => syntheticProviderFixture({ ...spec, inputs: { ...spec.inputs, status: { tampered: true } } }))).toThrow(/SYNTHETIC_FIXTURE_MISMATCH/)
    expect(() =>
      createFixture((spec) =>
        syntheticProviderFixture({
          ...spec,
          expectedEffects: { ...spec.expectedEffects, write: { ...spec.expectedEffects!.write!, account: "personal" } },
        }),
      ),
    ).toThrow(/SYNTHETIC_FIXTURE_MISMATCH/)

    const separateSpecifier = "./synthetic-fixture.ts?separate-instance=1"
    const second = (await import(/* @vite-ignore */ separateSpecifier)) as typeof import("./synthetic-fixture.ts")
    expect(second.databricksAnswerAsk).not.toBe(databricksAnswerAsk)
    let secondSpec: { plugin?: string; answerAsk?: unknown; inputs?: Record<string, unknown>; expectedEffects?: Record<string, unknown> } | undefined
    const secondFixture = second.createFixture((spec) => {
      secondSpec = spec as unknown as typeof secondSpec
      return syntheticProviderFixture(spec)
    })
    expect(isTrustedSyntheticFixture(secondFixture)).toBe(true)
    expect(secondSpec?.plugin).toBe("databricks")
    expect(secondSpec?.answerAsk).toBe(second.databricksAnswerAsk)
    expect(secondSpec?.answerAsk).not.toBe(databricksAnswerAsk)
    expect(Object.keys(secondSpec?.inputs ?? {}).sort()).toEqual(Object.keys(DATABRICKS_FIXTURE_REFERENCE.inputs).sort())
    expect(Object.keys(secondSpec?.expectedEffects ?? {}).sort()).toEqual([...DATABRICKS_COMMIT_METHODS].sort())
  })

  test("proves clean and instrumented contract copies, frozen descriptors, retained adapters and hidden substitutions", async () => {
    const root = mkdtempSync(join(tmpdir(), "databricks-contract-"))
    try {
      const clean = await loadContractCopy(root, "clean", false)
      const probe = await loadContractCopy(root, "probe", true)
      expect(clean.mod.syntheticProviderFixture).not.toBe(syntheticProviderFixture)
      expect(probe.mod.syntheticProviderFixture).not.toBe(syntheticProviderFixture)
      expect(probe.mod.syntheticProviderFixture).not.toBe(clean.mod.syntheticProviderFixture)
      const observe = probe.observe
      expect(observe).toBeDefined()
      if (observe === undefined) return
      const expectedSerialized = {
        plugin: DATABRICKS_FIXTURE_REFERENCE.plugin,
        accounts: clone(DATABRICKS_FIXTURE_REFERENCE.accounts),
        state: clone(DATABRICKS_FIXTURE_REFERENCE.state),
        inputs: clone(DATABRICKS_FIXTURE_REFERENCE.inputs),
        expectedEffects: clone(DATABRICKS_FIXTURE_REFERENCE.expectedEffects),
        mcpTools: [],
        hasFetch: true,
        hasAnswerAsk: true,
        hasMcp: false,
        hasMcpCall: false,
      }
      const assertFrozen = (value: unknown): void => {
        if (typeof value !== "object" || value === null) return
        expect(Object.isFrozen(value)).toBe(true)
        for (const key of Reflect.ownKeys(value)) {
          if (key === "length") continue
          const descriptor = Object.getOwnPropertyDescriptor(value, key)
          expect(descriptor?.enumerable).toBe(true)
          expect(descriptor && "value" in descriptor).toBe(true)
          if (descriptor !== undefined && "value" in descriptor) assertFrozen(descriptor.value)
        }
      }

      let cleanSpec: SyntheticProviderFixtureSpec | undefined
      let cleanCalls = 0
      let cleanArity = 0
      const cleanFixture = createFixture(function (this: unknown, spec: SyntheticProviderFixtureSpec, ...extra: unknown[]) {
        cleanCalls += 1
        cleanArity = 1 + extra.length
        cleanSpec = spec
        return clean.mod.syntheticProviderFixture(spec)
      })
      expect(cleanCalls).toBe(1)
      expect(cleanArity).toBe(1)
      expect(cleanSpec?.answerAsk).toBe(databricksAnswerAsk)
      expect(clean.mod.isTrustedSyntheticFixture(cleanFixture)).toBe(true)
      expect(isTrustedSyntheticFixture(cleanFixture)).toBe(false)
      expect(cleanFixture.plugin).toBe(DATABRICKS_FIXTURE_REFERENCE.plugin)
      expect(cleanFixture.accounts).toEqual(DATABRICKS_FIXTURE_REFERENCE.accounts)
      expect(cleanFixture.state).toEqual(DATABRICKS_FIXTURE_REFERENCE.state)
      expect(cleanFixture.inputs).toEqual(DATABRICKS_FIXTURE_REFERENCE.inputs)
      expect(cleanFixture.expectedEffects).toEqual(DATABRICKS_FIXTURE_REFERENCE.expectedEffects)
      assertFrozen(cleanFixture)

      let probeSpec: SyntheticProviderFixtureSpec | undefined
      let probeCalls = 0
      let probeArity = 0
      const fixture = createFixture(function (this: unknown, spec: SyntheticProviderFixtureSpec, ...extra: unknown[]) {
        probeCalls += 1
        probeArity = 1 + extra.length
        probeSpec = spec
        return probe.mod.syntheticProviderFixture(spec)
      })
      expect(probeCalls).toBe(1)
      expect(probeArity).toBe(1)
      expect(probe.mod.isTrustedSyntheticFixture(fixture)).toBe(true)
      expect(isTrustedSyntheticFixture(fixture)).toBe(false)
      expect(probeSpec?.fetch).toBeTypeOf("function")
      expect(probeSpec?.answerAsk).toBe(databricksAnswerAsk)
      assertFrozen(fixture)
      const observed = observe(fixture)
      expect(observed.serialized).toEqual(expectedSerialized)
      expect(Object.keys(observed.adapters).sort()).toEqual(["answerAsk", "fetch"])
      expect(observed.adapters.fetch).toBe(probeSpec?.fetch)
      expect(observed.adapters.answerAsk).toBe(probeSpec?.answerAsk)
      expect(observed.adapters.answerAsk).toBe(databricksAnswerAsk)
      expect(() => observe(cleanFixture)).toThrow(/SYNTHETIC_FIXTURE_UNTRUSTED/)
      expect(() => observe(databricksSyntheticFixture)).toThrow(/SYNTHETIC_FIXTURE_UNTRUSTED/)

      // Exercise the actual retained callback objects, not only their identities.
      const state = clone(DATABRICKS_FIXTURE_REFERENCE.state) as unknown as Record<string, unknown>
      const beforeCallback = JSON.stringify(state)
      const callbackEffects: SyntheticEffectInput[] = []
      const context: SyntheticProviderContext = {
        state,
        method: "query",
        account: "work",
        credentials: { work: DATABRICKS_WORK_CREDENTIAL, personal: DATABRICKS_PERSONAL_CREDENTIAL },
        recordEffect: (effect) => callbackEffects.push(clone(effect)),
      }
      const callbackFetch = observed.adapters.fetch as (request: SyntheticFetchRequest, context: SyntheticProviderContext) => Promise<{ status?: number; body?: unknown }>
      const refused = await callbackFetch({ ...request("GET", "/api/2.0/preview/scim/v2/Me", "work"), url: "https://foreign.example/api/2.0/preview/scim/v2/Me" }, context)
      expect(refused.status).toBe(401)
      expect(JSON.stringify(state)).toBe(beforeCallback)
      expect(callbackEffects).toEqual([])
      const positive = await callbackFetch(request("GET", "/api/2.0/preview/scim/v2/Me", "work"), context)
      expect(positive.status).toBe(200)
      expect(positive.body).toEqual(DATABRICKS_FIXTURE_REFERENCE.responses.meWork)
      expect(JSON.stringify(state)).toBe(beforeCallback)
      expect(callbackEffects).toEqual([])
      const answer = observed.adapters.answerAsk as typeof databricksAnswerAsk
      expect(answer({ action: "databricks.write", resources: [...databricksAskResources("write", "work")], probe: "approval" })).toBe("approve")
      expect(answer({ action: "databricks.write", resources: [...databricksAskResources("write", "work")], probe: "refusal" })).toBe("deny")
      expect(() => answer({ action: "databricks.write", resources: ["foreign:sql.statements.change"], probe: "approval" })).toThrow(/INPUT_INVALID/)

      // Public substitutions on the returned fixture are rejected before they can be returned to a runner.
      const publicMutations: Record<string, (spec: SyntheticProviderFixtureSpec) => unknown> = {
        identity: (spec) => syntheticProviderFixture({ ...spec, plugin: "wrong-fixture-name" }),
        state: (spec) => syntheticProviderFixture({ ...spec, state: { ...(spec.state as Record<string, unknown>), unexpected: true } }),
        inputs: (spec) => syntheticProviderFixture({ ...spec, inputs: { ...spec.inputs, extra_method: {} } }),
        expectedEffects: (spec) =>
          syntheticProviderFixture({
            ...spec,
            expectedEffects: { ...spec.expectedEffects, extra_method: { operation: "unrelated", account: "work", target: "wrong", state: { path: ["wrong"], after: 1 } } },
          }),
        accounts: (spec) => syntheticProviderFixture({ ...spec, accounts: [...(spec.accounts ?? []), { alias: "unrelated", profile: {} }] }),
        uncertain: (spec) => syntheticProviderFixture({ ...spec, uncertain: { method: "unexpected_method" } }),
        nullAccounts: (spec) => {
          const value = { ...syntheticProviderFixture(spec), accounts: null }
          return Object.freeze(value)
        },
        sparseAccounts: (spec) => {
          const base = syntheticProviderFixture(spec)
          const value = { ...base, accounts: Object.freeze(Array((base.accounts ?? []).length || 1)) }
          return Object.freeze(value)
        },
        decoratedAccounts: (spec) => {
          const base = syntheticProviderFixture(spec)
          const value = { ...base, accounts: Object.freeze(Object.assign([...(base.accounts ?? [])], { unexpected: true })) }
          return Object.freeze(value)
        },
        hiddenUncertain: (spec) => {
          const value = { ...syntheticProviderFixture(spec) }
          Object.defineProperty(value, "uncertain", { value: Object.freeze({ method: "extra" }) })
          return Object.freeze(value)
        },
        extraField: (spec) => {
          const value = { ...syntheticProviderFixture(spec), extra: null } as Record<string, unknown>
          return Object.freeze(value)
        },
        hiddenSymbol: (spec) => {
          const value = { ...syntheticProviderFixture(spec) }
          Object.defineProperty(value, Symbol("extra"), { value: true })
          return Object.freeze(value)
        },
        extraUndefined: (spec) => {
          const value = { ...syntheticProviderFixture(spec), uncertain: undefined } as Record<string, unknown>
          return Object.freeze(value)
        },
        mutableState: (spec) => {
          const base = syntheticProviderFixture(spec)
          return Object.freeze({ ...base, state: { ...(base.state as Record<string, unknown>) } })
        },
        nestedUndefined: (spec) => {
          const base = syntheticProviderFixture(spec)
          return Object.freeze({ ...base, inputs: Object.freeze({ ...base.inputs, extra: undefined }) })
        },
        accessor: (spec) => {
          const value = { ...syntheticProviderFixture(spec) }
          let getters = 0
          Object.defineProperty(value, "plugin", { get() { getters += 1; return DATABRICKS_FIXTURE_REFERENCE.plugin }, enumerable: true })
          const frozen = Object.freeze(value)
          expect(getters).toBe(0)
          return frozen
        },
        kind: (spec) => Object.freeze({ ...syntheticProviderFixture(spec), kind: "replacement" }),
        options: (spec) => Object.freeze({ ...syntheticProviderFixture(spec), options: Object.freeze({ unrelated: true }), mcpStatus: Object.freeze({}) }),
        mcpStatus: (spec) => Object.freeze({ ...syntheticProviderFixture(spec), options: Object.freeze({}), mcpStatus: Object.freeze({ unrelated: true }) }),
      }
      for (const [trial, mutate] of Object.entries(publicMutations)) {
        let called = 0
        let arity = 0
        let seen: SyntheticProviderFixtureSpec | undefined
        let beforeSpec: string | undefined
        const canonicalSpec = (spec: SyntheticProviderFixtureSpec): string =>
          JSON.stringify({ keys: Reflect.ownKeys(spec), plugin: spec.plugin, accounts: spec.accounts, state: spec.state, inputs: spec.inputs, expectedEffects: spec.expectedEffects })
        expect(
          () =>
            createFixture(function (this: unknown, spec: SyntheticProviderFixtureSpec, ...extra: unknown[]) {
              called += 1
              arity = 1 + extra.length
              seen = spec
              beforeSpec = canonicalSpec(spec)
              return mutate(spec) as SyntheticProviderFixture
            }),
          trial,
        ).toThrow(/SYNTHETIC_FIXTURE_MISMATCH/)
        expect(called, trial).toBe(1)
        expect(arity, trial).toBe(1)
        expect(seen, trial).toBeDefined()
        expect(beforeSpec, trial).toBeDefined()
        expect(canonicalSpec(seen!), `${trial} leaves original spec intact`).toBe(beforeSpec!)
      }

      // Hidden substitutions in callbacks or declarations can leave the public object identical; the matching
      // instrumented graph observes the original spec and catches them at the owning boundary.
      const privateMutations: Record<string, (spec: SyntheticProviderFixtureSpec) => unknown> = {
        answerAsk: (spec) => probe.mod.syntheticProviderFixture({ ...spec, answerAsk: () => "deny" }),
        fetch: (spec) => probe.mod.syntheticProviderFixture({ ...spec, fetch: () => ({ status: 200, body: {} }) }),
        tools: (spec) => probe.mod.syntheticProviderFixture({ ...spec, mcp: { tools: [{ name: "unknown_probe" }] } }),
        uncertain: (spec) => probe.mod.syntheticProviderFixture({ ...spec, uncertain: { method: "unexpected_method" } }),
      }
      for (const [trial, mutate] of Object.entries(privateMutations)) {
        let called = 0
        let arity = 0
        let originalCallbacks: { fetch: unknown; answerAsk: unknown } | undefined
        let beforeSpec: string | undefined
        const canonicalSpec = (spec: SyntheticProviderFixtureSpec): string =>
          JSON.stringify({ keys: Reflect.ownKeys(spec), plugin: spec.plugin, accounts: spec.accounts, state: spec.state, inputs: spec.inputs, expectedEffects: spec.expectedEffects })
        const attempt = () => {
          const value = createFixture(function (this: unknown, spec: SyntheticProviderFixtureSpec, ...extra: unknown[]) {
            called += 1
            arity = 1 + extra.length
            originalCallbacks = { fetch: spec.fetch, answerAsk: spec.answerAsk }
            beforeSpec = canonicalSpec(spec)
            return mutate(spec) as SyntheticProviderFixture
          })
          return value
        }
        if (trial === "uncertain") {
          expect(attempt, trial).toThrow(/SYNTHETIC_FIXTURE_MISMATCH/)
        } else {
          const substituted = attempt()
          expect(probe.mod.isTrustedSyntheticFixture(substituted), trial).toBe(true)
          expect(isTrustedSyntheticFixture(substituted), trial).toBe(false)
          const seen = observe(substituted)
          if (trial === "tools") {
            expect(seen.serialized["hasMcp"], trial).toBe(true)
            expect(seen.serialized["mcpTools"], trial).toEqual([{ name: "unknown_probe" }])
            expect(seen.serialized, `${trial} declaration differs`).not.toEqual(expectedSerialized)
            expect(seen.adapters.fetch, trial).toBe(originalCallbacks?.fetch)
            expect(seen.adapters.answerAsk, trial).toBe(originalCallbacks?.answerAsk)
          } else {
            expect(seen.serialized, `${trial} public data unchanged`).toEqual(expectedSerialized)
            if (trial === "answerAsk") {
              expect(seen.adapters.answerAsk, trial).not.toBe(originalCallbacks?.answerAsk)
              expect(seen.adapters.fetch, trial).toBe(originalCallbacks?.fetch)
            }
            if (trial === "fetch") {
              expect(seen.adapters.fetch, trial).not.toBe(originalCallbacks?.fetch)
              expect(seen.adapters.answerAsk, trial).toBe(originalCallbacks?.answerAsk)
            }
          }
        }
        expect(called, trial).toBe(1)
        expect(arity, trial).toBe(1)
        expect(beforeSpec, trial).toBeDefined()
      }
      // A frozen public copy with identical data keeps no module ownership and cannot be observed by the matching graph.
      const copy = createFixture((spec) => Object.freeze({ ...probe.mod.syntheticProviderFixture(spec) }) as SyntheticProviderFixture)
      expect(probe.mod.isTrustedSyntheticFixture(copy)).toBe(false)
      expect(isTrustedSyntheticFixture(copy)).toBe(false)
      expect(() => observe(copy)).toThrow(/SYNTHETIC_FIXTURE_UNTRUSTED/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("answers deterministic asks, refuses foreign asks and rejects a plain fixture for controls", () => {
    for (const method of Object.keys(manifest.methods)) {
      for (const account of ["work", "personal", "default"] as const) {
        const resources = databricksAskResources(method, account)
        const ask: SyntheticAsk = { action: `databricks.${method}`, resources: [...resources], probe: "refusal" }
        expect(databricksAnswerAsk(ask), `${method} refusal`).toBe("deny")
        for (const probe of ["normal", "approval", "repeat", "uncertain"] as const) {
          expect(databricksAnswerAsk({ ...ask, probe }), `${method} ${account} ${probe}`).toBe("approve")
        }
      }
    }
    const valid = { action: "databricks.write", resources: [...databricksAskResources("write", "work")], probe: "approval" as const }
    expect(databricksAnswerAsk(valid)).toBe("approve")
    const wrongOperation = [...databricksAskResources("write", "work")].reverse()
    const decorated = [...databricksAskResources("write", "work")]
    Object.defineProperty(decorated, "extra", { value: true, enumerable: true })
    const sparse = [...databricksAskResources("write", "work")]
    delete sparse[0]
    const invalidAsks: readonly unknown[] = [
      null,
      [],
      {},
      { action: "other.write", resources: valid.resources, probe: "approval" },
      { action: "databricks.write", resources: [], probe: "approval" },
      { action: "databricks.write", resources: ["x"], probe: "approval" },
      { action: "databricks.write", resources: ["foreign:sql.statements.change"], probe: "approval" },
      { action: "databricks.write", resources: ["work:sql.warehouses.edit"], probe: "approval" },
      { action: "databricks.write", resources: wrongOperation, probe: "approval" },
      { action: "databricks.write", resources: [...valid.resources, "work:extra"], probe: "approval" },
      { action: "databricks.write", resources: decorated, probe: "approval" },
      { action: "databricks.write", resources: sparse, probe: "approval" },
      { action: "databricks.write", resources: valid.resources, probe: "other" },
      { action: "databricks.write", resources: valid.resources, probe: "approval", extra: true },
      (() => {
        const ask = { ...valid }
        Object.defineProperty(ask, Symbol("extra"), { value: true })
        return ask
      })(),
      (() => {
        const ask = { ...valid }
        Object.defineProperty(ask, "probe", { get() { throw new Error("getter ran") }, enumerable: true })
        return ask
      })(),
    ]
    for (const [index, ask] of invalidAsks.entries()) expect(() => databricksAnswerAsk(ask as never), `invalid ask ${index}`).toThrow(/INPUT_INVALID/)
    expect(() => databricksFixtureController({ plugin: "databricks" } as unknown as SyntheticProviderFixture)).toThrow(/SYNTHETIC_FIXTURE_INVALID/)
    expect(() => databricksFixtureAdapters({ plugin: "databricks" } as unknown as SyntheticProviderFixture)).toThrow(/SYNTHETIC_FIXTURE_INVALID/)
  })
})

describe("the independent Databricks transport and expected effects", () => {
  test("answers exact positive reads for both aliases without effects or state change, preserving time filters", async () => {
    const initial = clone(DATABRICKS_FIXTURE_REFERENCE.state)
    const effects: SyntheticEffectInput[] = []
    const state = clone(initial)
    const context = contextFor(state, undefined, effects)
    const meWork = await databricksFixtureFetch(request("GET", "/api/2.0/preview/scim/v2/Me", "work"), context)
    expect(meWork).toEqual({ status: 200, headers: { "content-type": "application/json" }, body: DATABRICKS_FIXTURE_REFERENCE.responses.meWork })
    const mePersonal = await databricksFixtureFetch(request("GET", "/api/2.0/preview/scim/v2/Me", "personal"), context)
    expect(mePersonal.body).toEqual(DATABRICKS_FIXTURE_REFERENCE.responses.mePersonal)
    const tableWork = await databricksFixtureFetch(request("GET", "/api/2.1/unity-catalog/tables/main.default.orders", "work"), context)
    expect(tableWork.body).toEqual(DATABRICKS_FIXTURE_REFERENCE.responses.workOrders)
    const tablePersonal = await databricksFixtureFetch(request("GET", "/api/2.1/unity-catalog/tables/main.default.orders", "personal"), context)
    expect(tablePersonal.body).toEqual(DATABRICKS_FIXTURE_REFERENCE.responses.personalOrders)
    const statement = await databricksFixtureFetch(request("GET", "/api/2.0/sql/statements/stmt-done", "work"), context)
    expect(statement.body).toEqual(DATABRICKS_FIXTURE_REFERENCE.responses.statementDone)

    const workHistory = DATABRICKS_FIXTURE_REFERENCE.state.workspaces.work.history
    const second = workHistory["stmt-work-2"]!
    const first = workHistory["stmt-work-1"]!
    const narrowFrom = Number(first.query_start_time_ms) + 1
    const narrowTo = Number(second.query_start_time_ms) + 1
    const history = await databricksFixtureFetch(
      request("GET", `/api/2.0/sql/history/queries?filter_by.user_ids=101&filter_by.query_start_time_range.start_time_ms=${narrowFrom}&filter_by.query_start_time_range.end_time_ms=${narrowTo}&max_results=10`, "work"),
      context,
    )
    expect(history.status).toBe(200)
    const historyRows = (history.body as { res: HistoryRecord[] }).res
    expect(historyRows.map((row) => row.query_id)).toEqual(["stmt-work-2"])
    expect(historyRows[0]).toEqual(second)
    const wrongUserHistory = await databricksFixtureFetch(request("GET", "/api/2.0/sql/history/queries?filter_by.user_ids=202&max_results=10", "work"), context)
    expect((wrongUserHistory.body as { res: unknown[] }).res).toEqual([])

    const workRuns = DATABRICKS_FIXTURE_REFERENCE.state.workspaces.work.runs
    const run2 = workRuns["102"]!
    const narrowRunFrom = Number(workRuns["101"]!.start_time) + 1
    const runs = await databricksFixtureFetch(
      request("GET", `/api/2.2/jobs/runs/list?job_id=42&start_time_from=${narrowRunFrom}&start_time_to=${Number(run2.start_time)}&limit=25`, "work"),
      context,
    )
    expect((runs.body as { runs: RunRecord[] }).runs.map((run) => run.run_id)).toEqual([102])
    const wrongJobRuns = await databricksFixtureFetch(request("GET", "/api/2.2/jobs/runs/list?job_id=52&limit=25", "work"), context)
    expect((wrongJobRuns.body as { runs: unknown[] }).runs).toEqual([])

    const savedQueries = await databricksFixtureFetch(request("GET", "/api/2.0/sql/queries?page_size=100", "work"), context)
    expect(savedQueries.body).toEqual({ results: Object.values(DATABRICKS_FIXTURE_REFERENCE.state.workspaces.work.savedQueries) })
    const warehouseList = await databricksFixtureFetch(request("GET", "/api/2.0/sql/warehouses", "work"), context)
    expect((warehouseList.body as { warehouses: { id: string }[] }).warehouses.map((item) => item.id)).toEqual(["wh-work", "wh-edit", "wh-stop", "wh-start"])
    expect(state).toEqual(initial)
    expect(effects).toEqual([])
  })

  test("derives every one of the ten mutation effects and exact transitions from the transport and changed state", async () => {
    for (const commit of DATABRICKS_COMMIT_METHODS) {
      const initial = clone(DATABRICKS_FIXTURE_REFERENCE.state)
      const adapter = createDatabricksFixtureAdapter(initial)
      const before = clone(adapter.state)
      const response = await adapter.fetch(mutationRequest(commit))
      const expected = DATABRICKS_FIXTURE_REFERENCE.expectedEffects[commit]
      expect(response.status, commit).toBe(200)
      expect(effectProblems(adapter.effects, expected), `${commit} effects`).toEqual([])
      expect(transitionProblems(before, adapter.state, expected), `${commit} state`).toEqual([])
      expect(adapter.state.workspaces.personal, `${commit} sibling workspace`).toEqual(before.workspaces.personal)
      expect(adapter.attempts, `${commit} attempt`).toHaveLength(1)
      expect(adapter.attempts[0]).toMatchObject({ accepted: true, ok: true, status: 200, applied: true, effects: 1, account: "work" })
      if (commit === "write") expect(response.body).toEqual(DATABRICKS_FIXTURE_REFERENCE.responses.write)
      if (commit === "save") {
        expect(adapter.state.workspaces.work.results[DATABRICKS_WRAPPED_SAVE_SQL]).toEqual({ sql: DATABRICKS_WRAPPED_SAVE_SQL, rows: 2 })
        expect(adapter.state.workspaces.work.results[DATABRICKS_WRAPPED_SAVE_SQL]).toEqual(applyTransition(before, expected.state).workspaces.work.results[DATABRICKS_WRAPPED_SAVE_SQL])
      }
      const expectedAfter = applyTransition(before, expected.state)
      expect(adapter.state, `${commit} complete state`).toEqual(expectedAfter)
    }
  })

  test("routes the personal alias positively without touching work, and refuses mismatched aliases and foreign hosts", async () => {
    const initial = clone(DATABRICKS_FIXTURE_REFERENCE.state)
    const personalWrite = request("POST", "/api/2.0/sql/statements", "personal", {
      body: { ...statementBody("CREATE TABLE main.default.personal_only (id INT)", "write"), warehouse_id: "wh-personal" },
    })
    const response = await databricksFixtureFetch(personalWrite, contextFor(clone(initial), "personal", [], "write"))
    expect(response.status).toBe(200)
    expect((response.body as { statement_id: string }).statement_id).toBe(`stmt-write-${createDigest("CREATE TABLE main.default.personal_only (id INT)")}`)
    const adapter = createDatabricksFixtureAdapter(initial)
    await adapter.fetch(personalWrite)
    expect(adapter.effects).toEqual([
      { operation: "sql.statements.change", account: "personal", target: "main.default.personal_only", detail: { statement: "CREATE" } },
    ])
    expect(adapter.state.workspaces.personal.tables["main.default.personal_only"]).toMatchObject({ full_name: "main.default.personal_only" })
    expect(adapter.state.workspaces.work).toEqual(initial.workspaces.work)

    const wrongContext = createDatabricksFixtureAdapter(initial)
    const refused = await wrongContext.fetch(mutationRequest("write"), { account: "personal", method: "write" })
    expect(refused.status).toBe(401)
    expect(wrongContext.state).toEqual(initial)
    expect(wrongContext.effects).toEqual([])
    expect(wrongContext.attempts[0]).toMatchObject({ accepted: false, ok: false, status: 401, applied: false, effects: 0, error: expect.stringContaining("active account does not match") })

    const wrongHost = createDatabricksFixtureAdapter(initial)
    const foreign = await wrongHost.fetch({ ...mutationRequest("write"), url: "https://dbc-other.cloud.databricks.com/api/2.0/sql/statements" })
    expect(foreign.status).toBe(401)
    expect(wrongHost.state).toEqual(initial)
    expect(wrongHost.effects).toEqual([])
  })

  test("records full ordered boundary attempts including a refused call before success and after an applied write", async () => {
    const initial = clone(DATABRICKS_FIXTURE_REFERENCE.state)
    const adapter = createDatabricksFixtureAdapter(initial)
    const invalidBefore = request("POST", "/api/2.0/sql/statements", "work", {
      body: statementBody(DATABRICKS_ACTION_SQL.write, "write", { extras: { unexpected: null } }),
    })
    const first = await adapter.fetch(invalidBefore, { method: "write" })
    expect(first.status).toBe(400)
    expect(adapter.state).toEqual(initial)
    expect(adapter.effects).toEqual([])
    expect(adapter.attempts).toHaveLength(1)
    expect(adapter.attempts[0]).toMatchObject({
      seq: 1,
      account: "work",
      method: "POST",
      url: `${DATABRICKS_WORK_HOST}/api/2.0/sql/statements`,
      headers: invalidBefore.headers,
      body: invalidBefore.body,
      json: invalidBefore.json,
      accepted: false,
      ok: false,
      status: 400,
      applied: false,
      effects: 0,
    })
    expect(adapter.attempts[0]?.error).toContain("unknown field unexpected")

    const valid = request("POST", "/api/2.0/sql/statements", "work", {
      body: statementBody(DATABRICKS_ACTION_SQL.write, "write", { parameters: [{ name: "note", type: "STRING" }], catalog: "main", schema: "default" }),
    })
    const second = await adapter.fetch(valid, { method: "write" })
    expect(second.status).toBe(200)
    const expected = DATABRICKS_FIXTURE_REFERENCE.expectedEffects.write
    const stateAfterSuccess = clone(adapter.state)
    expect(effectProblems(adapter.effects, expected)).toEqual([])
    expect(adapter.attempts).toHaveLength(2)
    expect(adapter.attempts[1]).toMatchObject({ seq: 2, accepted: true, ok: true, status: 200, applied: true, effects: 1 })
    const validJson = adapter.attempts[1]?.json as { parameters: Record<string, unknown>[]; catalog: string; schema: string }
    expect(validJson.catalog).toBe("main")
    expect(validJson.schema).toBe("default")
    expect(validJson.parameters).toEqual([{ name: "note", type: "STRING" }])
    expect(Object.hasOwn(validJson.parameters[0]!, "value")).toBe(false)
    expect(adapter.attempts[1]?.body).not.toContain('"value":null')

    const invalidAfter = request("POST", "/api/2.0/sql/statements", "work", {
      body: statementBody("DROP TABLE main.default.orders", "delete", { extras: { unknown: null } }),
    })
    const third = await adapter.fetch(invalidAfter, { method: "delete" })
    expect(third.status).toBe(400)
    expect(adapter.state).toEqual(stateAfterSuccess)
    expect(adapter.effects).toHaveLength(1)
    expect(adapter.attempts).toHaveLength(3)
    expect(adapter.attempts[2]).toMatchObject({ seq: 3, accepted: false, ok: false, status: 400, applied: false, effects: 0 })
    expect(adapter.attempts.map((attempt: DatabricksFixtureAttempt) => [attempt.seq, attempt.accepted, attempt.applied, attempt.effects, attempt.status])).toEqual([
      [1, false, false, 0, 400],
      [2, true, true, 1, 200],
      [3, false, false, 0, 400],
    ])

    const minimal = createDatabricksFixtureAdapter(initial)
    await minimal.fetch(request("POST", "/api/2.0/sql/statements", "work", { body: statementBody(DATABRICKS_ACTION_SQL.write, "write") }))
    expect(minimal.effects).toEqual(adapter.effects)
    expect(minimal.state).toEqual(stateAfterSuccess)
    expect(sameJson(minimal.attempts[0]?.json, adapter.attempts[1]?.json)).toBe(false)
  })

  test("rejects every unknown or malformed boundary call without effects or state change", async () => {
    const initial = clone(DATABRICKS_FIXTURE_REFERENCE.state)
    const cases: [string, SyntheticFetchRequest, number, RegExp][] = [
      ["foreign host", { ...request("GET", "/api/2.0/preview/scim/v2/Me", "work"), url: "https://foreign.example/api/2.0/preview/scim/v2/Me" }, 401, /foreign synthetic workspace host/],
      ["wrong token", request("GET", "/api/2.0/preview/scim/v2/Me", "work", { token: "synthetic-example-wrong" }), 401, /credential does not match/],
      ["missing auth", { ...request("GET", "/api/2.0/preview/scim/v2/Me", "work"), headers: { accept: "application/json" } }, 401, /missing synthetic bearer/],
      ["foreign header", request("GET", "/api/2.0/preview/scim/v2/Me", "work", { headers: { "x-extra": "yes" } }), 400, /unknown header/],
      ["wrong method", request("POST", "/api/2.0/preview/scim/v2/Me", "work", { body: {} }), 405, /Me is GET only/],
      ["unknown route", request("GET", "/api/2.0/unknown", "work"), 404, /no synthetic route/],
      ["unknown query", request("GET", "/api/2.0/sql/warehouses?extra=null", "work"), 400, /query parameter extra/],
      ["get body", { ...request("GET", "/api/2.0/preview/scim/v2/Me", "work"), body: "{}", json: {} }, 400, /GET requests carry no body/],
      ["bad json", request("POST", "/api/2.0/sql/statements", "work", { bodyText: "{bad" }), 400, /body is not JSON/],
      ["body json disagree", { ...request("POST", "/api/2.2/jobs/run-now", "work", { body: { job_id: 42, idempotency_token: "x" } }), json: { job_id: 43, idempotency_token: "x" } }, 400, /json and body disagree/],
      ["missing content type", { ...request("POST", "/api/2.2/jobs/run-now", "work", { body: { job_id: 42, idempotency_token: "x" } }), headers: { authorization: `Bearer ${DATABRICKS_WORK_CREDENTIAL}`, accept: "application/json" } }, 400, /content-type/],
      ["statement unknown field", request("POST", "/api/2.0/sql/statements", "work", { body: statementBody(DATABRICKS_ACTION_SQL.write, "write", { extras: { unexpected: null } }) }), 400, /unknown field unexpected/],
      ["statement missing warehouse", request("POST", "/api/2.0/sql/statements", "work", { body: { ...statementBody(DATABRICKS_ACTION_SQL.write, "write"), warehouse_id: undefined } }), 400, /warehouse_id is required/],
      ["statement bad parameter", request("POST", "/api/2.0/sql/statements", "work", { body: statementBody(DATABRICKS_ACTION_SQL.write, "write", { parameters: [{ name: "p", value: null }] }) }), 400, /parameter value/],
      ["statement unknown tool", request("POST", "/api/2.0/sql/statements", "work", { body: { ...statementBody("SELECT 1", "query"), query_tags: [{ key: "oc_plugin", value: "databricks" }, { key: "oc_tool", value: "other" }] } }), 400, /unknown statement tool/],
      ["statement missing plugin tag", request("POST", "/api/2.0/sql/statements", "work", { body: { ...statementBody("SELECT 1", "query"), query_tags: [{ key: "oc_tool", value: "query" }] } }), 400, /query_tags must name the plugin/],
      ["unknown mutation sql", request("POST", "/api/2.0/sql/statements", "work", { body: statementBody("VACUUM main.default.orders", "write") }), 400, /cannot derive a target/],
      ["warehouse edit extra", request("POST", "/api/2.0/sql/warehouses/wh-edit/edit", "work", { body: { cluster_size: "Medium", extra: null } }), 400, /unknown field extra/],
      ["warehouse unknown", request("POST", "/api/2.0/sql/warehouses/missing/stop", "work", { body: {} }), 404, /no such synthetic warehouse/],
      ["run-now extra", request("POST", "/api/2.2/jobs/run-now", "work", { body: { job_id: 42, idempotency_token: "x", extra: null } }), 400, /unknown field extra/],
      ["run-now missing idempotency", request("POST", "/api/2.2/jobs/run-now", "work", { body: { job_id: 42 } }), 400, /idempotency_token is required/],
      ["history bad max", request("GET", "/api/2.0/sql/history/queries?max_results=0", "work"), 400, /max_results/],
      ["history bad numeric", request("GET", "/api/2.0/sql/history/queries?filter_by.query_start_time_range.start_time_ms=x", "work"), 400, /start_time_ms/],
      ["cancel unknown", request("POST", "/api/2.0/sql/statements/missing/cancel", "work", { body: {} }), 404, /no such synthetic statement/],
      ["cancel extra body", request("POST", "/api/2.0/sql/statements/stmt-running/cancel", "work", { body: { force: true } }), 400, /unknown field force/],
      ["request account mismatch", request("GET", "/api/2.0/preview/scim/v2/Me", "work", { account: "personal" }), 401, /request account does not match/],
      ["wrong http scheme", { ...request("GET", "/api/2.0/preview/scim/v2/Me", "work"), url: "http://dbc-work.cloud.databricks.com/api/2.0/preview/scim/v2/Me" }, 401, /unknown synthetic workspace/],
      ["wrong post type", request("POST", "/api/2.0/sql/warehouses/wh-work/start", "work", { body: [] }), 400, /JSON object/],
      ["bad row limit", request("POST", "/api/2.0/sql/statements", "work", { body: { ...statementBody("SELECT 1", "query"), row_limit: 0 } }), 400, /row_limit/],
    ]
    for (const [label, call, status, pattern] of cases) {
      const adapter = createDatabricksFixtureAdapter(initial)
      const response = await adapter.fetch(call, { method: label.startsWith("request account") ? "query" : undefined } as never)
      expect(response.status, label).toBe(status)
      expect(adapter.attempts, label).toHaveLength(1)
      expect(adapter.attempts[0], label).toMatchObject({ accepted: false, ok: false, status, applied: false, effects: 0 })
      expect(adapter.attempts[0]?.error, label).toMatch(pattern)
      expect(adapter.effects, label).toEqual([])
      expect(adapter.state, label).toEqual(initial)
    }
  })

  test("validates the actual SQL operation against the requested commit or read tool and returns LIMIT 1 rows", async () => {
    const initial = clone(DATABRICKS_FIXTURE_REFERENCE.state)
    const statements = (tool: string, sql: string) => request("POST", "/api/2.0/sql/statements", "work", { body: statementBody(sql, tool) })
    const cases: [string, SyntheticFetchRequest, { method?: string; account?: DatabricksFixtureAlias }, RegExp][] = [
      ["write mislabelled drop", statements("write", DATABRICKS_ACTION_SQL.delete), {}, /write commit cannot run drop SQL/],
      ["delete mislabelled create", statements("delete", DATABRICKS_ACTION_SQL.write), {}, /delete commit cannot run create SQL/],
      ["share mislabelled call", statements("share", DATABRICKS_ACTION_SQL.run), {}, /share commit cannot run call SQL/],
      ["export without location", statements("export", "CREATE TABLE main.default.exported AS SELECT 1"), {}, /export commit cannot run create SQL/],
      ["write mislabelled export", statements("write", DATABRICKS_ACTION_SQL.export), {}, /write commit cannot run create SQL/],
      ["run mislabelled create", statements("run", DATABRICKS_ACTION_SQL.write), {}, /run commit cannot run create SQL/],
      ["save mislabelled drop", statements("save", DATABRICKS_ACTION_SQL.delete), {}, /save commit requires a read-only SELECT/],
      ["query mislabelled mutation", statements("query", DATABRICKS_ACTION_SQL.delete), { method: "query" }, /read tool query cannot run mutation SQL/],
      ["table mislabelled mutation", statements("table", DATABRICKS_ACTION_SQL.write), { method: "table" }, /read tool table cannot run mutation SQL/],
      ["admin statement submit", statements("admin", DATABRICKS_ACTION_SQL.write), {}, /admin is not a statement commit tool/],
      ["cancel statement submit", statements("cancel", DATABRICKS_ACTION_SQL.run), {}, /cancel is not a statement commit tool/],
      ["stop statement submit", statements("stop", DATABRICKS_ACTION_SQL.write), {}, /stop is not a statement commit tool/],
      ["start statement submit", statements("start", DATABRICKS_ACTION_SQL.write), {}, /start is not a statement commit tool/],
      ["context method mismatch", mutationRequest("write"), { method: "delete" }, /does not match the requested delete method/],
    ]
    for (const [label, call, options, pattern] of cases) {
      const adapter = createDatabricksFixtureAdapter(initial)
      const response = await adapter.fetch(call, options)
      expect(response.status, label).toBe(400)
      expect(adapter.attempts[0]?.error, label).toMatch(pattern)
      expect(adapter.state, label).toEqual(initial)
      expect(adapter.effects, label).toEqual([])
    }
    const limitState = clone(initial)
    const limitEffects: SyntheticEffectInput[] = []
    const limitContext = contextFor(limitState, "work", limitEffects, "table")
    const sampleSql = "SELECT * FROM `main`.`default`.`orders` LIMIT 1"
    const sample = await databricksFixtureFetch(
      request("POST", "/api/2.0/sql/statements", "work", { body: statementBody(sampleSql, "table") }),
      limitContext,
    )
    expect(sample.status).toBe(200)
    expect(sample.body).toEqual({
      statement_id: `stmt-table-${createDigest(sampleSql)}`,
      status: { state: "SUCCEEDED" },
      manifest: { schema: { columns: [{ name: "id", type_name: "INT", type_text: "int", position: 0 }, { name: "amount", type_name: "INT", type_text: "int", position: 1 }] }, total_row_count: 1, total_chunk_count: 1 },
      result: { data_array: [["1", "10"]] },
    })
    expect(limitState).toEqual(initial)
    expect(limitEffects).toEqual([])
  })

  test("the actual factory fetch callback records every refused and applied attempt in order", async () => {
    const fixture = createFixture()
    const controller = databricksFixtureController(fixture)
    const adapters = databricksFixtureAdapters(fixture)
    const state = clone(fixture.state) as unknown as DatabricksFixtureState
    const effects: SyntheticEffectInput[] = []
    const context = (method?: string): SyntheticProviderContext => ({
      state: state as unknown as Record<string, unknown>,
      method,
      credentials: { work: DATABRICKS_WORK_CREDENTIAL, personal: DATABRICKS_PERSONAL_CREDENTIAL },
      recordEffect: (effect) => effects.push(clone(effect)),
    })
    const invalid = request("POST", "/api/2.0/sql/statements", "work", {
      body: statementBody(DATABRICKS_ACTION_SQL.write, "write", { extras: { unexpected: null } }),
    })
    expect((await adapters.fetch(invalid, context("write"))).status).toBe(400)
    expect((await adapters.fetch(mutationRequest("write"), context("write"))).status).toBe(200)
    expect((await adapters.fetch(request("GET", "/api/2.0/preview/scim/v2/Me", "work", { token: "synthetic-example-wrong" }), context("status"))).status).toBe(401)
    expect(controller.attempts.map((attempt) => [attempt.seq, attempt.account, attempt.accepted, attempt.applied, attempt.status, attempt.effects])).toEqual([
      [1, "work", false, false, 400, 0],
      [2, "work", true, true, 200, 1],
      [3, undefined, false, false, 401, 0],
    ])
    expect(effects).toEqual([{ operation: "sql.statements.change", account: "work", target: "main.default.new_orders", detail: { statement: "CREATE" } }])
    expect(state).toEqual(applyTransition(clone(fixture.state), DATABRICKS_FIXTURE_REFERENCE.expectedEffects.write.state))
  })

  test("fails independent effect checks for missing, doubled, misrouted or tampered effects and state transitions", async () => {
    const initial = clone(DATABRICKS_FIXTURE_REFERENCE.state)
    const missing = createDatabricksFixtureAdapter(initial)
    missing.faultOnce("missing-effect")
    expect((await missing.fetch(mutationRequest("write"))).status).toBe(200)
    expect(missing.effects).toEqual([])
    expect(transitionProblems(initial, missing.state, DATABRICKS_FIXTURE_REFERENCE.expectedEffects.write)).toEqual([])
    expect(effectProblems(missing.effects, DATABRICKS_FIXTURE_REFERENCE.expectedEffects.write)).toEqual(["recorded 0 effects, expected exactly 1"])

    const doubled = createDatabricksFixtureAdapter(initial)
    doubled.faultOnce("double-effect")
    expect((await doubled.fetch(mutationRequest("write"))).status).toBe(200)
    expect(doubled.effects).toHaveLength(2)
    expect(effectProblems(doubled.effects, DATABRICKS_FIXTURE_REFERENCE.expectedEffects.write)).toEqual(["recorded 2 effects, expected exactly 1"])

    const normal = createDatabricksFixtureAdapter(initial)
    expect((await normal.fetch(mutationRequest("write"))).status).toBe(200)
    expect(effectProblems(normal.effects, DATABRICKS_FIXTURE_REFERENCE.expectedEffects.write)).toEqual([])
    expect(effectProblems([{ ...normal.effects[0]!, target: "wrong" }], DATABRICKS_FIXTURE_REFERENCE.expectedEffects.write).length).toBeGreaterThan(0)
    expect(effectProblems([{ ...normal.effects[0]!, account: "personal" }], DATABRICKS_FIXTURE_REFERENCE.expectedEffects.write).length).toBeGreaterThan(0)
    expect(effectProblems([{ ...normal.effects[0]!, operation: "wrong.op" }], DATABRICKS_FIXTURE_REFERENCE.expectedEffects.write).length).toBeGreaterThan(0)
    const tamperedState = clone(normal.state)
    ;(tamperedState.workspaces.work as unknown as Record<string, unknown>).audit = [{ extra: true }]
    expect(transitionProblems(initial, tamperedState, DATABRICKS_FIXTURE_REFERENCE.expectedEffects.write).length).toBeGreaterThan(0)
    expect(transitionProblems(initial, clone(initial), DATABRICKS_FIXTURE_REFERENCE.expectedEffects.write)).toEqual(["state was unchanged"])
  })
})

describe("host-local dynamic accounts with persisted storage and actual registrations", () => {
  test("persists additions and removals, isolates siblings and re-registers the full set after reopening storage", async () => {
    const dir = mkdtempSync(join(tmpdir(), "databricks-dynamic-"))
    const storageFile = join(dir, "storage.json")
    const now = Date.UTC(2027, 0, 1, 12, 0, 0)
    const makeStore = () => {
      const data = new Map<string, unknown>()
      if (!existsSync(storageFile)) writeJson(storageFile, {})
      const loaded = JSON.parse(readFileSync(storageFile, "utf8")) as Record<string, unknown>
      for (const [key, value] of Object.entries(loaded)) data.set(key, value)
      return {
        data,
        storage: {
          get: async (key: string) => data.get(key),
          set: async (key: string, value: unknown) => {
            data.set(key, value)
            writeJson(storageFile, Object.fromEntries(data))
          },
        },
      }
    }
    const open = async () => {
      const store = makeStore()
      const integrations = new Map<string, { id: string; name: string }>()
      const methods = new Map<string, MethodRegistration>()
      const connections = new Map<string, { conn: HostConnection; cred: HostCredential }>([
        [
          "databricks-work",
          {
            conn: { type: "credential", id: "cred_work", label: "Work" },
            cred: credentialFor(DATABRICKS_WORK_HOST, "acc-work", "ref-work", now),
          },
        ],
        [
          "databricks-personal",
          {
            conn: { type: "credential", id: "cred_personal", label: "Personal" },
            cred: credentialFor(DATABRICKS_PERSONAL_HOST, "acc-personal", "ref-personal", now),
          },
        ],
      ])
      const ctx: AuthContext = {
        mcp: { transform: async () => ({ dispose: async () => undefined }) },
        storage: store.storage,
        integration: {
          transform: async (callback) => {
            const draft = {
              list: () => [...integrations.values()],
              get: (id: string) => integrations.get(id),
              update: (id: string, update: (entry: { id: string; name: string }) => void) => {
                const entry = integrations.get(id) ?? { id, name: "" }
                update(entry)
                integrations.set(id, entry)
              },
              method: {
                update: (registration: MethodRegistration) => {
                  methods.set(registration.integrationID, registration)
                },
              },
            }
            Object.defineProperty(draft, "remove", {
              value: (id: string) => {
                integrations.delete(id)
                methods.delete(id)
              },
            })
            callback(draft as never)
            return { dispose: async () => undefined }
          },
          connection: {
            active: async (integrationID) => connections.get(integrationID)?.conn,
            resolve: async (connection) => {
              for (const entry of connections.values()) if (entry.conn.id === connection.id) return entry.cred
              return undefined
            },
          },
        },
      }
      const options = loadOptions({
        accounts: {
          work: { host: DATABRICKS_WORK_HOST },
          personal: { host: DATABRICKS_PERSONAL_HOST },
        },
      })
      const auth = await createAuth({ ctx, manifest, options, now: () => now })
      const handlers = createHandlers({
        deps: { options, auth: auth.port, getAccounts: () => auth.profiles?.() } as unknown as Deps,
        manifest,
        version,
        hostVersion: "2.6.7",
        accountProblems: auth.problems,
        accountDetails: auth.accountDetails,
        dynamicAccounts: { add: auth.addAccount!, remove: auth.removeAccount! },
      })
      return { auth, handlers, integrations, methods, connections, store }
    }
    try {
      const first = await open()
      expect([...first.integrations.keys()].sort()).toEqual(["databricks-personal", "databricks-work"])
      expect([...first.methods.keys()].sort()).toEqual(["databricks-personal", "databricks-work"])
      const duplicateAdd = await first.handlers.accounts_add!.run({ alias: "work", profile: {} }, {} as never).catch((error: unknown) => error)
      expect(duplicateAdd).toMatchObject({ refusal: { code: "INPUT_INVALID" } })
      expect(first.integrations.has("databricks-fixturetemp")).toBe(false)

      const added = (await first.handlers.accounts_add!.run({ alias: "fixturetemp", profile: {}, label: "Fixture temporary account" }, {} as never)) as Record<string, unknown>
      expect(added).toMatchObject({ alias: "fixturetemp", name: "databricks-fixturetemp", label: "Fixture temporary account", problems: [] })
      expect([...first.integrations.keys()].sort()).toEqual(["databricks-fixturetemp", "databricks-personal", "databricks-work"])
      expect([...first.methods.keys()].sort()).toEqual(["databricks-fixturetemp", "databricks-personal", "databricks-work"])
      const stored = JSON.parse(readFileSync(storageFile, "utf8")) as Record<string, unknown>
      const records = stored["accounts.dynamic.v1"] as { alias: string; label?: string; profile?: unknown; addedAt?: string }[]
      expect(records).toHaveLength(1)
      expect(records[0]).toMatchObject({ alias: "fixturetemp", label: "Fixture temporary account", profile: { mode: "interactive", features: [] } })
      expect(typeof records[0]?.addedAt).toBe("string")
      await first.auth.dispose?.()

      const reopened = await open()
      expect([...reopened.integrations.keys()].sort()).toEqual(["databricks-fixturetemp", "databricks-personal", "databricks-work"])
      expect([...reopened.methods.keys()].sort()).toEqual(["databricks-fixturetemp", "databricks-personal", "databricks-work"])
      const listed = (await reopened.handlers.accounts_list!.run({}, {} as never)) as { accounts: { account: string; integration: string; host?: string }[] }
      expect(listed.accounts.map((entry) => [entry.account, entry.integration, entry.host])).toEqual([
        ["work", "databricks-work", DATABRICKS_WORK_HOST],
        ["personal", "databricks-personal", DATABRICKS_PERSONAL_HOST],
        ["fixturetemp", "databricks-fixturetemp", undefined],
      ])
      const fixed = await reopened.handlers.accounts_remove!.run({ alias: "work" }, {} as never).catch((error: unknown) => error)
      expect(fixed).toMatchObject({ refusal: { code: "INPUT_INVALID" } })
      const removed = (await reopened.handlers.accounts_remove!.run({ alias: "fixturetemp" }, {} as never)) as Record<string, unknown>
      expect(removed).toMatchObject({ alias: "fixturetemp", name: "databricks-fixturetemp", removed: true, problems: [] })
      expect([...reopened.integrations.keys()].sort()).toEqual(["databricks-personal", "databricks-work"])
      expect([...reopened.methods.keys()].sort()).toEqual(["databricks-personal", "databricks-work"])
      expect((JSON.parse(readFileSync(storageFile, "utf8")) as Record<string, unknown>)["accounts.dynamic.v1"]).toEqual([])
      await reopened.auth.dispose?.()

      const afterRemove = await open()
      expect([...afterRemove.integrations.keys()].sort()).toEqual(["databricks-personal", "databricks-work"])
      expect([...afterRemove.methods.keys()].sort()).toEqual(["databricks-personal", "databricks-work"])
      const finalListed = (await afterRemove.handlers.accounts_list!.run({}, {} as never)) as { accounts: { account: string; integration: string; host?: string }[] }
      expect(finalListed.accounts).toEqual(listed.accounts.slice(0, 2))
      await afterRemove.auth.dispose?.()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

interface CopiedContract {
  readonly mod: {
    readonly syntheticProviderFixture: (spec: SyntheticProviderFixtureSpec) => SyntheticProviderFixture
    readonly isTrustedSyntheticFixture: (value: unknown) => boolean
  }
  readonly observe?: (fixture: SyntheticProviderFixture) => {
    readonly serialized: Record<string, unknown>
    readonly adapters: Record<string, unknown>
  }
}

async function loadContractCopy(root: string, name: string, instrument: boolean): Promise<CopiedContract> {
  const source = fileURLToPath(new URL("../../node_modules/@we-the-rebel-alliance/plugin-contract/dist", import.meta.url))
  const directory = join(root, name)
  cpSync(source, directory, { recursive: true })
  const chunks = join(directory, "chunks")
  const entries = readdirSync(chunks)
    .filter((file) => file.endsWith(".js"))
    .map((file) => join(chunks, file))
    .filter((file) => readFileSync(file, "utf8").includes("function serializeSyntheticFixture("))
  expect(entries).toHaveLength(1)
  const entry = entries[0]!
  if (instrument) appendFileSync(entry, "\nexport {serializeSyntheticFixture as observeRealFixture}\n")
  const mod = (await import(/* @vite-ignore */ pathToFileURL(join(directory, "conformance.js")).href)) as CopiedContract["mod"]
  const observe = instrument
    ? ((await import(/* @vite-ignore */ pathToFileURL(entry).href)) as {
        readonly observeRealFixture: NonNullable<CopiedContract["observe"]>
      }).observeRealFixture
    : undefined
  return { mod, ...(observe === undefined ? {} : { observe }) }
}

function createDigest(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12)
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value))
}

function credentialFor(host: string, access: string, refresh: string, now: number): HostCredential {
  return {
    type: "oauth",
    methodID: "databricks",
    access,
    refresh,
    expires: now + 3_600_000,
    metadata: signInMetadata({
      host,
      clientId: "client-id-1234",
      scopes: "fine",
      requestedScopes: ["sql"],
      grantedScopes: ["sql"],
      generation: 100,
    }),
  }
}
