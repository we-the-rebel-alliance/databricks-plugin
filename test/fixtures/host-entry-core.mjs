// A real embedded-host registrar for qualification: it keeps the contract's host execution authority, ceiling and
// independent measurement active instead of discarding the registrar. All provider calls remain synthetic and local.
import { appendFileSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createHostExecution, openExecutionJournal } from "@we-the-rebel-alliance/plugin-contract/execution"
import { createHostRegistration } from "@we-the-rebel-alliance/plugin-contract/register"

const DEFAULT_PRINCIPAL = {
  actor: { kind: "agent", id: "build" },
  onBehalfOf: { kind: "person", id: "acc_qualification" },
}

export function withHost(plugin, options = {}) {
  return {
    id: plugin.id,
    async setup(ctx, _discardedRegistrar) {
      for (const [name, value] of Object.entries(options.env ?? {})) process.env[name] = value
      const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "databricks-host-"))
      const journal = openExecutionJournal({ path: join(dir, "execution.sqlite") })
      let call = 0
      const ceiling = options.ceiling ?? 10_000_000
      const execution = createHostExecution({
        journal,
        authorize(request) {
          return {
            operationId: `op:qualification:${request.plugin}:${request.phase}:${request.method}:${request.planId ?? request.account ?? "none"}`,
            package: request.package,
            principal: ctx.principal ?? DEFAULT_PRINCIPAL,
            credential: `credential:${request.account}`,
            policyVersion: "policy:qualification:1",
            authority: { grantRev: 1, scope: "qualification" },
            authorityExpiresAt: 4102444800000,
            targets: {
              package: request.package,
              plugin: request.plugin,
              account: request.account,
              resource: request.action ?? "plugin",
            },
            maxCostUsdMicros: ceiling,
          }
        },
        measurementAvailable: async () => options.measurementAvailable !== false,
        measure(request) {
          const micros = request.approvedCostMicros ?? 0
          if (options.measurementLog !== false) {
            try {
              appendFileSync(
                join(process.env.TMPDIR ?? tmpdir(), "host-measurements.jsonl"),
                `${JSON.stringify({
                  executionId: request.executionId,
                  planId: request.planId,
                  capability: request.capability,
                  account: request.account,
                  approvedCostMicros: micros,
                  maxCostUsdMicros: request.maxCostUsdMicros,
                })}\n`,
              )
            } catch {
              // The file is test evidence; measurement still returns.
            }
          }
          call += 1
          return {
            ...request,
            phase: "result",
            complete: true,
            calls: [{ id: `measure-${call}`, complete: true, usage: { usd_micros: micros } }],
            usage: { usd_micros: micros },
          }
        },
      })
      const hostRegistration = createHostRegistration({ execution })
      const cleanup = await plugin.setup(ctx, hostRegistration.register)
      return async () => {
        await cleanup?.()
        journal.close()
        rmSync(dir, { recursive: true, force: true })
      }
    },
  }
}
