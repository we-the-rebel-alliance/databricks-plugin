/**
 * Pure independent checks for the Databricks fixture tests: effect comparison, state transition comparison,
 * expected permission resources and expected-state application. They read expected data supplied by the caller and
 * never import the fixture adapter or its expected-effects table.
 */
import type { SyntheticEffectInput, SyntheticExpectedEffect } from "@we-the-rebel-alliance/plugin-contract/conformance"
import type { Manifest } from "@we-the-rebel-alliance/plugin-contract/manifest"

const canonical = (value: unknown): string => JSON.stringify(value)

const plain = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

export function sameJson(left: unknown, right: unknown): boolean {
  return canonical(left) === canonical(right)
}

function atPath(root: unknown, path: readonly string[]): { present: boolean; value: unknown } {
  let current = root
  for (const key of path) {
    if (!plain(current) || !Object.hasOwn(current, key)) return { present: false, value: undefined }
    current = current[key]
  }
  return { present: true, value: current }
}

function withoutPath(value: unknown, path: readonly string[]): unknown {
  if (path.length === 0) return null
  if (!plain(value)) return value
  const [head, ...rest] = path
  if (head === undefined || !Object.hasOwn(value, head)) return value
  if (rest.length === 0) {
    const copy = { ...value }
    delete copy[head]
    return copy
  }
  return { ...value, [head]: withoutPath(value[head], rest) }
}

export function setAtPath(root: unknown, path: readonly string[], value: unknown): unknown {
  const [head, ...rest] = path
  if (head === undefined) return value
  const base = plain(root) ? { ...root } : {}
  if (rest.length === 0) {
    if (value === undefined) delete base[head]
    else base[head] = value
    return base
  }
  base[head] = setAtPath(base[head], rest, value)
  return base
}

export function applyTransition<T>(state: T, transition: SyntheticExpectedEffect["state"]): T {
  const before = atPath(state, transition.path)
  if (Object.hasOwn(transition, "before") && (!before.present || !sameJson(before.value, transition.before))) {
    throw new Error(`expected state before at ${transition.path.join(".")} does not match`)
  }
  return setAtPath(state, transition.path, "after" in transition ? structuredClone(transition.after) : undefined) as T
}

export function transitionProblems(before: unknown, after: unknown, expected: SyntheticExpectedEffect | undefined): string[] {
  if (sameJson(before, after)) return ["state was unchanged"]
  if (expected === undefined) return ["mutation has no expected effect"]
  const transition = expected.state
  const problems: string[] = []
  if (!sameJson(withoutPath(before, transition.path), withoutPath(after, transition.path))) {
    problems.push(`state changed outside ${transition.path.join(".")}`)
  }
  const hasBefore = Object.hasOwn(transition, "before")
  const hasAfter = Object.hasOwn(transition, "after")
  const beforeAt = atPath(before, transition.path)
  const afterAt = atPath(after, transition.path)
  if (hasBefore && (!beforeAt.present || !sameJson(beforeAt.value, transition.before))) {
    problems.push(`before at ${transition.path.join(".")} differs`)
  }
  if (!hasBefore && beforeAt.present) problems.push(`before at ${transition.path.join(".")} should be absent`)
  if (hasAfter && (!afterAt.present || !sameJson(afterAt.value, transition.after))) {
    problems.push(`after at ${transition.path.join(".")} differs`)
  }
  if (!hasAfter && afterAt.present) problems.push(`after at ${transition.path.join(".")} should be absent`)
  return problems
}

export function effectProblems(actual: readonly SyntheticEffectInput[], expected: SyntheticExpectedEffect | undefined): string[] {
  if (expected === undefined) return ["mutation has no expected effect"]
  if (actual.length !== 1) return [`recorded ${actual.length} effects, expected exactly 1`]
  const [effect] = actual
  if (effect === undefined) return ["no effect recorded"]
  const problems: string[] = []
  if (effect.operation !== expected.operation) problems.push(`operation ${effect.operation} != ${expected.operation}`)
  if (effect.account !== expected.account) problems.push(`account ${String(effect.account)} != ${expected.account}`)
  if (effect.target !== expected.target) problems.push(`target ${effect.target} != ${expected.target}`)
  return problems
}

export function expectedResources(manifest: Manifest, _plugin: string, method: string, account = "work"): string[] {
  const entry = manifest.methods[method]
  if (entry === undefined) throw new Error(`no manifest method ${method}`)
  const operations = entry.operations ?? []
  return operations.length === 0 ? [`${account}:*`] : operations.map((operation) => `${account}:${operation}`)
}
