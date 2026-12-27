/**
 * The server entry: one `Plugin.define`, one `register` call. `register` wires every method through the agent tool, Code
 * Mode and RPC doors, resolves the account, generates the access rules and carries the bus events; this file only builds
 * the plugin's ports, handlers and packaged skills.
 */
import { Plugin } from "@opencode/plugin"
import { assertHost, register } from "@we-the-rebel-alliance/plugin-contract/register"
import { createAuth } from "./accounts.js"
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
    const skillRegistration = await registerSkills(ctx, skills)
    try {
      const options = loadOptions(ctx.options)
      const probeRecords = fileRecords()
      const auth = await createAuth({
        ctx,
        manifest,
        options,
        onRevoke: (alias) => probeRecords.delete?.(alias),
      })
      const grant = grantWiringFor(ctx, packageName)
      const ports = {
        options,
        access: options.access,
        auth: auth.port,
        databricks: createDatabricksClient({ auth: auth.port }),
        ledger: createLedger(),
        clock: { now: Date.now, uuid: () => crypto.randomUUID() },
        spendAuthority: hostRegistration === undefined && grant === undefined ? ("plugin-local" as const) : ("host" as const),
      }
      const deps: Deps = { ...ports, reads: createReadGuard(ports) }
      useRecords(deps, probeRecords)
      const handlers = createHandlers({
        deps,
        manifest,
        version,
        hostVersion: ctx.app.version,
        accountProblems: auth.problems,
        ...(auth.accountDetails === undefined ? {} : { accountDetails: auth.accountDetails }),
      })
      const registration = await (hostRegistration ?? register)(ctx, manifest, handlers, {
        ...(grant === undefined ? {} : { grant }),
        telemetry: { version },
      })
      return async () => {
        await auth.dispose?.().catch(() => undefined)
        await skillRegistration.dispose()
        await registration.dispose()
      }
    } catch (error) {
      await skillRegistration.dispose().catch(() => undefined)
      throw error
    }
  },
})
