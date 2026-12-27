/**
 * The server entry: one `Plugin.define`, one `register` call. `register` wires every method through the agent tool, Code
 * Mode and RPC doors, resolves the account, generates the access rules and carries the bus events; this file only builds
 * the plugin's ports, handlers and packaged skills.
 */
import { Plugin } from "@opencode/plugin"
import { createQuietSurface, hasConnectedAccount, type QuietSurface } from "@we-the-rebel-alliance/plugin-contract/accounts"
import { assertHost, register } from "@we-the-rebel-alliance/plugin-contract/register"
import { createAuth, type AuthSetup } from "./accounts.js"
import { manifest, packageName, version } from "./manifest.js"
import { grantWiringFor } from "./grant.js"
import { loadOptions } from "./options.js"
import { createDatabricksClient } from "./provider/client.js"
import { createReadGuard } from "./provider/guards/read.js"
import { createLedger } from "./provider/ledger.js"
import { createHandlers } from "./handlers/index.js"
import { fileRecords, useRecords } from "./handlers/sources/records.js"
import { readSkills, registerSkills } from "./skills.js"
import type { Deps } from "./handlers/deps.js"

export default Plugin.define({
  id: manifest.plugin.name,
  async setup(ctx, hostRegistration?: typeof register) {
    assertHost(ctx, manifest)
    // Check every skill before anything registers, so a malformed file fails setup with one clear error.
    const skills = readSkills()
    let skillSurface: QuietSurface | undefined
    let auth: AuthSetup | undefined
    let registration: Awaited<ReturnType<typeof register>> | undefined
    try {
      const options = loadOptions(ctx.options)
      const probeRecords = fileRecords()
      auth = await createAuth({
        ctx,
        manifest,
        options,
        onRevoke: (alias) => probeRecords.delete?.(alias),
        deferSync: true,
      })
      const activeAuth = auth
      const refreshSkillSurface = async () => {
        if (activeAuth.statuses === undefined) return
        const current = await activeAuth.statuses()
        await skillSurface?.setConnected(hasConnectedAccount(current))
      }
      const grant = grantWiringFor(ctx, packageName)
      const ports = {
        options,
        access: options.access,
        auth: activeAuth.port,
        databricks: createDatabricksClient({ auth: activeAuth.port }),
        ledger: createLedger(),
        clock: { now: Date.now, uuid: () => crypto.randomUUID() },
        spendAuthority: hostRegistration === undefined && grant === undefined ? ("plugin-local" as const) : ("host" as const),
      }
      const deps: Deps = {
        ...ports,
        reads: createReadGuard(ports),
        ...(activeAuth.profiles === undefined ? {} : { getAccounts: () => activeAuth.profiles!() }),
        onStatuses: async (statuses) => {
          await skillSurface?.setConnected(hasConnectedAccount(statuses))
        },
      }
      useRecords(deps, probeRecords)
      const dynamicAccounts =
        activeAuth.addAccount !== undefined && activeAuth.removeAccount !== undefined
          ? {
              add: activeAuth.addAccount,
              remove: activeAuth.removeAccount,
            }
          : undefined
      const handlers = createHandlers({
        deps,
        manifest,
        version,
        hostVersion: ctx.app.version,
        accountProblems: activeAuth.problems,
        ...(activeAuth.accountDetails === undefined ? {} : { accountDetails: activeAuth.accountDetails }),
        ...(dynamicAccounts === undefined ? {} : { dynamicAccounts }),
        onAccountsChanged: refreshSkillSurface,
      })
      // Install rules and guards before syncing dynamic integrations.
      registration = await (hostRegistration ?? register)(ctx, manifest, handlers, {
        ...(grant === undefined ? {} : { grant }),
        telemetry: { version },
        ...(activeAuth.profiles === undefined ? {} : { getAccounts: () => activeAuth.profiles!() }),
      })
      await activeAuth.sync?.()
      const initialStatuses = activeAuth.statuses === undefined ? [] : await activeAuth.statuses()
      skillSurface = await createQuietSurface({
        connected: hasConnectedAccount(initialStatuses),
        register: async () => {
          const skillRegistration = await registerSkills(ctx, skills)
          return () => skillRegistration.dispose()
        },
      })
      return async () => {
        await skillSurface?.dispose()
        await activeAuth.dispose?.().catch(() => undefined)
        await registration?.dispose()
      }
    } catch (error) {
      await skillSurface?.dispose().catch(() => undefined)
      await auth?.dispose?.().catch(() => undefined)
      await registration?.dispose().catch(() => undefined)
      throw error
    }
  },
})
