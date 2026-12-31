// A real embedded-host registrar for qualification. The original kit registrar path is used unchanged for non-spending
// proof; spending proofs use a distinct explicit cost-control override with authenticated invocation, a retained
// isolated SQLite journal and independent synthetic usage measurement. Nothing here reaches the network.
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createHostExecution, openExecutionJournal } from "@we-the-rebel-alliance/plugin-contract/execution"
import { createHostRegistration } from "@we-the-rebel-alliance/plugin-contract/register"

const DEFAULT_PRINCIPAL = {
  actor: { kind: "agent", id: "build" },
  onBehalfOf: { kind: "person", id: "acc_qualification" },
}

function usageLines(path, offset) {
  if (typeof path !== "string" || !existsSync(path)) return []
  return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).slice(offset)
}

export function withHost(plugin, options = {}) {
  return {
    id: plugin.id,
    async setup(ctx, kitRegistrar) {
      for (const [name, value] of Object.entries(options.env ?? {})) process.env[name] = value
      if (typeof options.cwd === "string" && existsSync(options.cwd)) process.chdir(options.cwd)
      if (options.registrar === "original") {
        const cleanup = await plugin.setup(ctx, kitRegistrar)
        return cleanup ?? (async () => undefined)
      }
      if (options.registrar === "stock") {
        if (typeof options.dataHome === "string") process.env.XDG_DATA_HOME = options.dataHome
        const cleanup = await plugin.setup(ctx)
        return cleanup ?? (async () => undefined)
      }
      const ownedDir = typeof options.journalPath === "string" ? undefined : mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "databricks-host-"))
      const journalPath = options.journalPath ?? join(ownedDir, "execution.sqlite")
      const nowReader =
        typeof options.nowFile === "string" && existsSync(options.nowFile)
          ? () => Number(readFileSync(options.nowFile, "utf8").trim())
          : undefined
      const journal = openExecutionJournal({ path: journalPath, ...(nowReader === undefined ? {} : { now: nowReader }) })
      let measuredCalls = 0
      let usageOffset = 0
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
          const lines = usageLines(options.usageLogPath, usageOffset)
          usageOffset += lines.length
          const calls =
            lines.length > 0
              ? lines.map((line) => {
                  measuredCalls += 1
                  let parsed = {}
                  try {
                    parsed = JSON.parse(line)
                  } catch {
                    parsed = {}
                  }
                  const usageMicros = typeof parsed.usageMicros === "number" ? parsed.usageMicros : 0
                  return { id: `measure-${measuredCalls}`, complete: true, usage: { usd_micros: usageMicros } }
                })
              : (() => {
                  measuredCalls += 1
                  return [{ id: `measure-${measuredCalls}`, complete: true, usage: { usd_micros: 0 } }]
                })()
          const total = calls.reduce((sum, call) => sum + call.usage.usd_micros, 0)
          if (options.measurementLog !== false && typeof options.measurementLogPath === "string") {
            try {
              appendFileSync(
                options.measurementLogPath,
                `${JSON.stringify({
                  executionId: request.executionId,
                  planId: request.planId,
                  capability: request.capability,
                  account: request.account,
                  approvedCostMicros: request.approvedCostMicros ?? 0,
                  maxCostUsdMicros: request.maxCostUsdMicros,
                  measuredUsdMicros: total,
                  calls: calls.length,
                })}\n`,
              )
            } catch {
              // The file is test evidence; measurement still returns.
            }
          }
          return {
            ...request,
            phase: "result",
            complete: true,
            calls,
            usage: { usd_micros: total },
          }
        },
      })
      const hostRegistration = createHostRegistration({
        execution,
        authenticateInvocation(request) {
          return {
            sessionID: request.claimedSessionID,
            agent: "build",
            consumer: "build",
            messageID: "msg_qualification_rpc",
          }
        },
      })
      const cleanup = await plugin.setup(ctx, hostRegistration.register)
      return async () => {
        await cleanup?.()
        journal.close()
        if (ownedDir !== undefined) rmSync(ownedDir, { recursive: true, force: true })
      }
    },
  }
}
