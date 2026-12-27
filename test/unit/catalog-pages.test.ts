/**
 * Catalog objects pagination: every page of tables, functions and volumes is merged into one stable order, and the
 * method pages that merged list with its own continuation token. No object is lost or repeated as provider cursors move.
 */
import { describe, expect, it } from "vitest"
import { catalog } from "../../src/handlers/reads/index.js"
import type { Deps } from "../../src/handlers/deps.js"

const call = { sessionID: "s", agent: "a", messageID: "m", id: "c", signal: new AbortController().signal, account: "work" }

function deps(): { deps: Deps; calls: { functions: unknown[]; volumes: unknown[]; tables: unknown[] } } {
  const calls = { functions: [] as unknown[], volumes: [] as unknown[], tables: [] as unknown[] }
  const base = {
    options: { accounts: {} },
    databricks: {
      listTables: async (_account: string, _catalog: string, _schema: string, page: { pageToken?: string }) => {
        calls.tables.push(page)
        if (page.pageToken === undefined) return { items: [{ name: "orders", tableType: "MANAGED" }], nextPageToken: "t1" }
        if (page.pageToken === "t1") return { items: [{ name: "zebra", tableType: "VIEW" }] }
        return { items: [] }
      },
      listFunctions: async (_account: string, _catalog: string, _schema: string, page: { pageToken?: string }) => {
        calls.functions.push(page)
        if (page.pageToken === undefined) return { items: [{ name: "f1", routineBody: "SQL" }], nextPageToken: "f1" }
        if (page.pageToken === "f1") return { items: [{ name: "f2", routineBody: "SQL" }] }
        return { items: [] }
      },
      listVolumes: async (_account: string, _catalog: string, _schema: string, page: { pageToken?: string }) => {
        calls.volumes.push(page)
        if (page.pageToken === undefined) return { items: [{ name: "v1", volumeType: "MANAGED" }], nextPageToken: "v1" }
        if (page.pageToken === "v1") return { items: [{ name: "v2", volumeType: "EXTERNAL" }] }
        return { items: [] }
      },
    },
  }
  return { deps: base as unknown as Deps, calls }
}

const key = (item: { kind: string; name: string }): string => `${item.kind}:${item.name}`

describe("catalog object pagination", () => {
  it("pages the complete table, function and volume union stably with its own token", async () => {
    const { deps: d, calls } = deps()
    const seen: string[] = []
    let cursor: string | undefined
    for (let index = 0; index < 10; index++) {
      const answer = (await catalog({ account: "work", catalog: "main", schema: "sales", limit: 2, ...(cursor === undefined ? {} : { pageToken: cursor }) }, call, d)) as {
        items: { name: string; kind: string }[]
        nextPageToken?: string
      }
      seen.push(...answer.items.map(key))
      cursor = answer.nextPageToken
      if (cursor === undefined) break
    }
    expect(cursor).toBeUndefined()
    expect(seen).toEqual([
      "function:f1",
      "function:f2",
      "managed:orders",
      "view:zebra",
      "volume:external:v2",
      "volume:managed:v1",
    ])
    expect(new Set(seen).size).toBe(seen.length)
    expect(calls.tables).toEqual([{ maxResults: 100 }, { maxResults: 100, pageToken: "t1" }, { maxResults: 100 }, { maxResults: 100, pageToken: "t1" }, { maxResults: 100 }, { maxResults: 100, pageToken: "t1" }])
    expect(calls.functions.filter((entry) => (entry as { pageToken?: string }).pageToken === undefined)).toHaveLength(3)
    expect(calls.volumes.filter((entry) => (entry as { pageToken?: string }).pageToken === undefined)).toHaveLength(3)
  })

  it("refuses a page token it did not issue for objects", async () => {
    const { deps: d, calls } = deps()
    const error = (await catalog({ account: "work", catalog: "main", schema: "sales", pageToken: "t1" }, call, d).catch((caught: unknown) => caught)) as { code: string }
    expect(error.code).toBe("INPUT_INVALID")
    expect(calls.tables).toEqual([])
  })

  it("refuses a runaway functions cursor instead of silently truncating", async () => {
    let pages = 0
    const d = deps().deps
    ;(d.databricks as unknown as { listFunctions: () => Promise<unknown> }).listFunctions = async () => {
      pages += 1
      return { items: [], nextPageToken: "again" }
    }
    const error = (await catalog({ account: "work", catalog: "main", schema: "sales" }, call, d).catch((caught: unknown) => caught)) as { refusal?: { code: string }; code?: string }
    expect(pages).toBe(100)
    expect(error.refusal?.code ?? error.code).toBe("TOO_LARGE")
  })
})
