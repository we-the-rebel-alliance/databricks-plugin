/**
 * Action-grant wiring for host-signed commits (contract §8, §13).
 *
 * A host publishes its Ed25519 public action key on `globalThis` under `metal.action-key` or `opencode.action-key`.
 * The plugin backs single-use replay protection with OpenCode's durable storage. Without a published key the wiring is
 * absent, so the permission-ask path still works and a grant-bearing call fails closed with `GRANT_INVALID`.
 */
import { createPublicKey, type KeyObject } from "node:crypto"
import type { GrantClaims, GrantKeys, GrantStore } from "@we-the-rebel-alliance/plugin-contract/grant"
import type { GrantWiring } from "@we-the-rebel-alliance/plugin-contract/register"

/** The durable storage slice the grant ledger needs. */
export interface GrantStorage {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
}

const PREFIX = "grant:jti:"
const KID = /^[A-Za-z0-9._:-]{1,64}$/u
const PRIVATE_PEM = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/u

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

/** A public Ed25519 key from a JWK or a PEM string; a private key is never accepted. */
function publicKeyOf(value: unknown): KeyObject | undefined {
  if (typeof value === "string") {
    if (PRIVATE_PEM.test(value)) return undefined
    try {
      const key = createPublicKey(value)
      return key.type === "public" && key.asymmetricKeyType === "ed25519" ? key : undefined
    } catch {
      return undefined
    }
  }
  if (record(value) && value["kty"] === "OKP" && value["crv"] === "Ed25519" && typeof value["x"] === "string" && value["d"] === undefined) {
    try {
      const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: value["x"] }, format: "jwk" })
      return key.type === "public" && key.asymmetricKeyType === "ed25519" ? key : undefined
    } catch {
      return undefined
    }
  }
  return undefined
}

/** The keys a host publishes: one `kid`, one public key, and optional revoked ids. */
function keysOf(value: unknown): GrantKeys | undefined {
  if (!record(value) || typeof value["kid"] !== "string" || !KID.test(value["kid"])) return undefined
  const key = value["jwk"] !== undefined ? publicKeyOf(value["jwk"]) : publicKeyOf(value["publicKey"])
  if (key === undefined) return undefined
  const revoked =
    Array.isArray(value["revoked"]) && value["revoked"].every((item): item is string => typeof item === "string")
      ? [...value["revoked"]]
      : undefined
  return { keys: { [value["kid"]]: key }, ...(revoked === undefined ? {} : { revoked }) }
}

/** The host's published action key, if there is one. */
function hostKeys(): GrantKeys | undefined {
  const globals = globalThis as Record<PropertyKey, unknown>
  return keysOf(globals[Symbol.for("metal.action-key")] ?? globals[Symbol.for("opencode.action-key")])
}

/**
 * The in-flight jtis are shared process-wide, so two store instances over one host storage, or two wrappers over one
 * backing store, cannot both pass the get-before-set window and consume the same grant twice.
 */
const inFlight = new Set<string>()

/**
 * A durable single-use ledger. It never falls back to memory: missing or failing storage throws, so `verifyGrant`
 * refuses with `GRANT_STORE_UNAVAILABLE` rather than accepting a grant twice after a restart.
 */
export function createGrantStore(storage: GrantStorage | undefined): GrantStore {
  return {
    async consume(claims: GrantClaims): Promise<boolean> {
      if (storage === undefined) throw new Error("GRANT_STORE_UNAVAILABLE: host storage is not available for action grant tracking.")
      const key = `${PREFIX}${claims.jti}`
      if (inFlight.has(key)) return false
      inFlight.add(key)
      try {
        if ((await storage.get(key)) !== undefined) return false
        await storage.set(key, { act: claims.act, digest: claims.digest, exp: claims.exp, cfm: claims.cfm === true })
        return true
      } finally {
        inFlight.delete(key)
      }
    },
  }
}

/** The verifier wiring, or undefined when the host publishes no key. */
export function grantWiringFor(
  context: { readonly storage?: GrantStorage | undefined },
  audience: string,
  now?: () => number,
): GrantWiring | undefined {
  const keys = hostKeys()
  if (keys === undefined) return undefined
  return {
    keys,
    audience,
    store: createGrantStore(context.storage),
    ...(now === undefined ? {} : { now }),
  }
}
