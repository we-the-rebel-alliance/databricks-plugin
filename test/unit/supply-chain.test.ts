/**
 * The lockfile is past cross-spawn's GHSA-ghv9-86vm-4v8m, command injection on Windows when cross-spawn spawns batch
 * files, which covers >=7.0.0 <7.1.0. No release of a package that pulls cross-spawn carries the fixed line yet, so
 * `package.json` holds it with an override, and this test holds every copy the lock resolves to 7.1.0 or later.
 */
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, test } from "vitest"

const ROOT = fileURLToPath(new URL("../..", import.meta.url))
const FLOOR = "7.1.0"

interface Lock {
  readonly packages: Record<string, { readonly version?: string }>
}

/** A version's numeric parts, without a prerelease or build suffix. */
function parts(version: string): number[] {
  return version.split(/[-+]/u)[0]!.split(".").map(Number)
}

/** Whether a version is the floor or later, comparing each numeric part in turn. */
function atLeast(version: string, floor: string): boolean {
  const [one, other] = [parts(version), parts(floor)]
  for (let index = 0; index < Math.max(one.length, other.length); index += 1) {
    if ((one[index] ?? 0) !== (other[index] ?? 0)) return (one[index] ?? 0) > (other[index] ?? 0)
  }
  return true
}

describe("the lockfile's supply chain", () => {
  test(`resolves no cross-spawn below ${FLOOR}`, () => {
    const lock = JSON.parse(readFileSync(`${ROOT}/package-lock.json`, "utf8")) as Lock
    const copies = Object.entries(lock.packages)
      .filter(([path]) => path === "node_modules/cross-spawn" || path.endsWith("/node_modules/cross-spawn"))
      .map(([path, entry]) => ({ path, version: entry.version ?? "" }))

    expect(copies.length, "the lock records no cross-spawn, so this test proves nothing").toBeGreaterThan(0)
    for (const copy of copies) {
      expect({ ...copy, past: atLeast(copy.version, FLOOR) }).toEqual({ ...copy, past: true })
    }
  })
})
