import { describe, expect, it } from "vitest"
import { createAuth } from "../../src/accounts.js"
import { signInMetadata } from "../../src/auth/credential.js"
import { createHandlers } from "../../src/handlers/index.js"
import { manifest, version } from "../../src/manifest.js"
import { loadOptions } from "../../src/options.js"
import type { AuthContext, HostConnection, HostCredential, MethodRegistration } from "../../src/auth/types.js"
import type { Deps } from "../../src/handlers/deps.js"

const NOW = 1_700_000_000_000

const credentialFor = (host: string, access: string, refresh: string): HostCredential => ({
  type: "oauth",
  methodID: "databricks",
  access,
  refresh,
  expires: NOW + 3_600_000,
  metadata: signInMetadata({
    host,
    clientId: "client-id-1234",
    scopes: "fine",
    requestedScopes: ["sql"],
    grantedScopes: ["sql"],
    generation: 100,
  }),
})

describe("multi-account registration, accounts_list and per-alias revoke", () => {
  it("registers, lists without mutating credentials, resolves and revokes default, work and personal independently", async () => {
    const integrations = new Map<string, { id: string; name: string }>()
    const methods = new Map<string, MethodRegistration>()
    const connections = new Map<string, { conn: HostConnection; cred: HostCredential }>([
      [
        "databricks",
        {
          conn: { type: "credential", id: "cred_default", label: "Default\nWorkspace" },
          cred: credentialFor("https://dbc-default.cloud.databricks.com", "acc-default", "ref-default"),
        },
      ],
      [
        "databricks-work",
        {
          conn: { type: "credential", id: "cred_work", label: "Work Workspace" },
          cred: credentialFor("https://dbc-work.cloud.databricks.com", "acc-work", "ref-work"),
        },
      ],
      [
        "databricks-personal",
        {
          conn: { type: "credential", id: "cred_personal", label: "Personal Workspace" },
          cred: credentialFor("https://dbc-personal.cloud.databricks.com", "acc-personal", "ref-personal"),
        },
      ],
    ])
    const storageData = new Map<string, unknown>()
    let resolveCalls = 0
    let pushEvent: ((event: unknown) => void) | undefined
    let eventStreamEnded = false

    const ctx: AuthContext = {
      mcp: { transform: async () => ({ dispose: async () => undefined }) },
      storage: {
        get: async (key) => storageData.get(key),
        set: async (key, value) => void storageData.set(key, value),
      },
      integration: {
        transform: async (callback) => {
          callback({
            list: () => [...integrations.values()],
            get: (id) => integrations.get(id),
            update: (id, update) => {
              const entry = integrations.get(id) ?? { id, name: "" }
              update(entry)
              integrations.set(id, entry)
            },
            method: {
              update: (registration) => {
                methods.set(registration.integrationID, registration)
              },
            },
          })
          return { dispose: async () => undefined }
        },
        connection: {
          active: async (integrationID) => connections.get(integrationID)?.conn,
          resolve: async (connection) => {
            resolveCalls += 1
            for (const entry of connections.values()) {
              if (entry.conn.id === connection.id) return entry.cred
            }
            return undefined
          },
        },
      },
      event: {
        subscribe: ({ signal }) => ({
          [Symbol.asyncIterator]() {
            return {
              next: () =>
                new Promise((resolve) => {
                  if (signal?.aborted) {
                    eventStreamEnded = true
                    resolve({ value: undefined, done: true })
                    return
                  }
                  pushEvent = (event) => resolve({ value: event, done: false })
                  signal?.addEventListener(
                    "abort",
                    () => {
                      eventStreamEnded = true
                      resolve({ value: undefined, done: true })
                    },
                    { once: true },
                  )
                }),
            }
          },
        }),
      },
    }

    const options = loadOptions({
      accounts: {
        default: { host: "https://dbc-default.cloud.databricks.com" },
        work: { host: "https://dbc-work.cloud.databricks.com" },
        personal: { host: "https://dbc-personal.cloud.databricks.com" },
      },
    })

    const auth = await createAuth({ ctx, manifest, options, now: () => NOW })
    try {
      expect([...integrations.keys()].sort()).toEqual(["databricks", "databricks-personal", "databricks-work"])
      expect([...methods.keys()].sort()).toEqual(["databricks", "databricks-personal", "databricks-work"])
      expect(typeof methods.get("databricks")?.revoke).toBe("function")
      expect(typeof methods.get("databricks-work")?.revoke).toBe("function")
      expect(typeof methods.get("databricks-personal")?.revoke).toBe("function")

      const handlers = createHandlers({
        deps: { options, auth: auth.port } as unknown as Deps,
        manifest,
        version,
        hostVersion: "2.6.4",
        accountProblems: auth.problems,
        accountDetails: auth.accountDetails,
      })

      // accounts_list returns all aliases without calling connection.resolve().
      const listed = (await handlers.accounts_list!.run({}, {} as never)) as {
        accounts: readonly { account: string; integration: string; mode: string; host?: string; credentialID?: string; label?: string; active: boolean }[]
        trust: string
      }
      expect(resolveCalls).toBe(0)
      expect(listed).toEqual({
        accounts: [
          {
            account: "default",
            integration: "databricks",
            mode: "interactive",
            host: "https://dbc-default.cloud.databricks.com",
            credentialID: "cred_default",
            label: "Default Workspace",
            active: true,
          },
          {
            account: "work",
            integration: "databricks-work",
            mode: "interactive",
            host: "https://dbc-work.cloud.databricks.com",
            credentialID: "cred_work",
            label: "Work Workspace",
            active: true,
          },
          {
            account: "personal",
            integration: "databricks-personal",
            mode: "interactive",
            host: "https://dbc-personal.cloud.databricks.com",
            credentialID: "cred_personal",
            label: "Personal Workspace",
            active: true,
          },
        ],
        trust: "untrusted",
      })
      await expect(handlers.accounts_list!.run({ extra: true }, {} as never)).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } })

      // Resolve tokens independently across all three aliases (which populates SignInSummaries).
      const signal = new AbortController().signal
      expect((await auth.port.token("default", ["sql"], signal)).accessToken).toBe("acc-default")
      expect((await auth.port.token("work", ["sql"], signal)).accessToken).toBe("acc-work")
      expect((await auth.port.token("personal", ["sql"], signal)).accessToken).toBe("acc-personal")
      const storedBefore = storageData.get("sign-ins") as { accounts: Record<string, unknown> }
      expect(Object.keys(storedBefore.accounts).sort()).toEqual(["default", "personal", "work"])

      // Revoke work via the OAuth method's native revoke hook; only work is cleared.
      const workCred = connections.get("databricks-work")!.cred
      connections.delete("databricks-work")
      await methods.get("databricks-work")!.revoke!(workCred)
      const storedAfterWork = storageData.get("sign-ins") as { accounts: Record<string, unknown> }
      expect(Object.keys(storedAfterWork.accounts).sort()).toEqual(["default", "personal"])

      const listedAfterWork = (await handlers.accounts_list!.run({}, {} as never)) as { accounts: readonly { account: string; active: boolean }[] }
      expect(listedAfterWork.accounts.map((entry) => [entry.account, entry.active])).toEqual([
        ["default", true],
        ["work", false],
        ["personal", true],
      ])
      expect((await auth.port.token("default", ["sql"], signal)).accessToken).toBe("acc-default")
      expect((await auth.port.token("personal", ["sql"], signal)).accessToken).toBe("acc-personal")
      await expect(auth.port.token("work", ["sql"], signal)).rejects.toMatchObject({ code: "AUTH_REQUIRED" })

      // Disconnect personal via event stream; default stays unaffected.
      connections.delete("databricks-personal")
      pushEvent?.({ type: "credential.updated", data: { integrationID: "databricks-personal" } })
      await new Promise((resolve) => setTimeout(resolve, 20))
      const storedAfterPersonal = storageData.get("sign-ins") as { accounts: Record<string, unknown> }
      expect(Object.keys(storedAfterPersonal.accounts)).toEqual(["default"])
      expect((await auth.port.token("default", ["sql"], signal)).accessToken).toBe("acc-default")
    } finally {
      await auth.dispose?.()
      expect(eventStreamEnded).toBe(true)
    }
  })
})
