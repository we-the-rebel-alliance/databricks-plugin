/**
 * Deterministic screen fixtures for the connection pages: neutral, two synthetic deployment brands, and a wrong-account
 * callback. The presentation sidecar stays provider-neutral; deployment brands are fixture-only.
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { connectionPage, connectionView, parsePresentation, type ConnectionInput } from "@we-the-rebel-alliance/plugin-contract/presentation"
import { manifest } from "../../src/manifest.js"

const ROOT = fileURLToPath(new URL("../..", import.meta.url))
const presentation = parsePresentation(JSON.parse(readFileSync(join(ROOT, "presentation.v1.json"), "utf8")), manifest)
const providerIcon = `data:image/png;base64,${readFileSync(join(ROOT, "assets/icon-128.png")).toString("base64")}`

interface ScreenFixture {
  readonly name: string
  readonly kind: "connection"
  readonly brand: { readonly name: string; readonly accent?: string } | null
  readonly stage: ConnectionInput["stage"]
  readonly account?: string
  readonly scopes?: readonly string[]
  readonly target?: NonNullable<ConnectionInput["target"]>
  readonly observation?: NonNullable<ConnectionInput["observation"]>
  readonly expected: {
    readonly stage: string
    readonly title: string
    readonly body?: string
    readonly provider: string
    readonly accountLabel?: string
    readonly account?: string
    readonly access?: readonly { readonly scope: string; readonly description: string }[]
    readonly accessCount?: number
    readonly contains: readonly string[]
    readonly excludes: readonly string[]
  }
}

const files = ["neutral.json", "alternate-brand-harbor.json", "alternate-brand-fieldnote.json", "wrong-account.json"]
const fixtures = files.map((file) => JSON.parse(readFileSync(join(ROOT, "fixtures/screens", file), "utf8")) as ScreenFixture)

function inputFor(fixture: ScreenFixture): ConnectionInput {
  return {
    presentation,
    providerIcon,
    stage: fixture.stage,
    ...(fixture.brand === null ? {} : { brand: fixture.brand }),
    ...(fixture.account === undefined ? {} : { account: fixture.account }),
    ...(fixture.scopes === undefined ? {} : { scopes: fixture.scopes }),
    ...(fixture.target === undefined ? {} : { target: fixture.target }),
    ...(fixture.observation === undefined ? {} : { observation: fixture.observation }),
  }
}

describe("connection screen fixtures", () => {
  for (const fixture of fixtures) {
    it(`${fixture.name} renders the reviewed stage, copy and access`, () => {
      const input = inputFor(fixture)
      const view = connectionView(input)
      expect(view.stage).toBe(fixture.expected.stage)
      expect(view.title).toBe(fixture.expected.title)
      if (fixture.expected.body !== undefined) expect(view.body).toBe(fixture.expected.body)
      expect(view.provider).toBe(fixture.expected.provider)
      if (fixture.expected.accountLabel !== undefined) expect(view.accountLabel).toBe(fixture.expected.accountLabel)
      if (fixture.expected.account !== undefined) expect(view.account).toBe(fixture.expected.account)
      if (fixture.expected.access !== undefined) expect(view.access).toEqual(fixture.expected.access)
      if (fixture.expected.accessCount !== undefined) expect(view.access).toHaveLength(fixture.expected.accessCount)
      const html = connectionPage(input)
      for (const text of fixture.expected.contains) expect(html, `${fixture.name} contains ${text}`).toContain(text)
      for (const text of fixture.expected.excludes) expect(html, `${fixture.name} excludes ${text}`).not.toContain(text)
      if (fixture.brand === null) {
        expect(html).not.toContain('class="brand"')
      } else {
        expect(html).toContain(fixture.brand.name)
      }
      expect(html).not.toMatch(/<script|<form|<input/i) // no form, script or redirect carries the sign-in
    })
  }

  it("keeps the production presentation copy truthful about requested and granted scopes", () => {
    const connection = presentation.connection
    expect(connection).toBeDefined()
    expect(connection?.instructions).toContain("requested")
    expect(connection?.instructions).toContain("confirmation")
    expect(connection?.setup).toEqual({ kind: "provider_registration", audience: "admin" })
    expect(connection?.scopeDescriptions?.["offline_access"]).toContain("refresh token")
    expect(connection?.scopeDescriptions?.["all-apis"]).toContain("broadest")
    expect(connection?.scopeDescriptions?.["sql"]).toContain("warehouses")
  })

  it("shows granted scopes, not merely requested scopes, once connected", () => {
    const fixture = fixtures.find((entry) => entry.name === "alternate-brand-fieldnote-connected")!
    const view = connectionView(inputFor(fixture))
    expect(view.stage).toBe("connected")
    expect(view.access.map((entry) => entry.scope)).toEqual(["sql", "unity-catalog"])
    expect(view.access.map((entry) => entry.scope)).not.toContain("jobs")
  })

  it("fails closed when a callback names another account", () => {
    const fixture = fixtures.find((entry) => entry.name === "wrong-account-callback")!
    const view = connectionView(inputFor(fixture))
    expect(view.stage).toBe("failed")
    expect(view.access).toEqual([])
    expect(view.account).toBeUndefined()
  })
})
