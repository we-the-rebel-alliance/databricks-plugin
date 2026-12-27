/**
 * Whose a page is (the contract's `owner`): the signed-in identity `GET /api/2.0/preview/scim/v2/Me` [30] returns,
 * with a scheme-qualified id. A person's user name is an address, so its id is `mailto:<userName>` when it is an
 * address. A non-address provider subject keeps the provider's own subject under `databricks:<subject>` without a
 * synthetic host, role or issuer segment. A workspace page names the workspace's own address (`<origin>`) rather than
 * inventing an account identity.
 *
 * The design's `verified: false` for a principal is **not written**: it is a v0.2.0-only key that a v0.1.x consumer
 * refuses (the source contract's `ownerShapeProblems` accepts only `false` or its absence), and the provider does name
 * the owner it returns. `probe` and the pages name the same owner where the page reads the identity.
 */
import type { Identity } from "../../ports.js"

export interface Owner {
  readonly id: string
  readonly label: string
}

/** The host a scheme-qualified id names: the workspace's host name, without its scheme. */
export const hostName = (host: string): string => {
  try {
    return new URL(host).hostname
  } catch {
    return host.replace(/^https?:\/\//u, "")
  }
}

/** A plain address observation, without control characters, angle brackets or display-name syntax. */
export const addressOf = (value: string): string | undefined => {
  const trimmed = value.trim()
  if (!/^[^\s\p{Cc}@<>()",;:\\]+@[^\s\p{Cc}@<>()",;:\\]+$/u.test(trimmed)) return undefined
  return trimmed
}

/** One non-empty display line, with control characters folded to spaces and the contract's 200-character cap. */
const labelOf = (value: string, fallback: string): string => {
  const clean = value.replace(/\p{Cc}+/gu, " ").replace(/\s+/gu, " ").trim().slice(0, 200)
  return clean || fallback.slice(0, 200)
}

/** The provider's own subject, without host, tenant or synthetic role segments. */
export const providerSubject = (value: string): string | undefined => {
  const clean = value.replace(/\p{Cc}+/gu, "").trim()
  return clean.length > 0 && clean.length <= 280 ? clean : undefined
}

export function ownerOf(identity: Identity, _host: string): Owner {
  const display = identity.displayName?.trim() || identity.userName
  const address = addressOf(identity.userName)
  if (address !== undefined) return { id: `mailto:${address}`, label: labelOf(display, address) }
  const subject = providerSubject(identity.userName) ?? providerSubject(identity.id)
  if (subject === undefined) {
    throw new Error("Databricks SCIM Me answered neither a user name nor an id")
  }
  return { id: `databricks:${subject}`, label: labelOf(display, subject) }
}

/**
 * The owner of a source that reads a workspace rather than one person's items (`databricks.runs`): its declaration keeps
 * the identity operation in `probe`, so its pages never assert it and name the workspace's address instead.
 */
export function workspaceOwner(host: string, account: string): Owner {
  let origin = host
  try {
    origin = new URL(host).origin
  } catch {
    // The host is already validated by parseWorkspaceHost; keep the truthful string if a test passes a bare origin.
  }
  return { id: origin, label: `${account} workspace` }
}
