/**
 * The plugin's ports, as one object every handler receives. The contract's register owns the doors, the account and the
 * permission gate; this object is what the plugin's own provider, read path and accounting need.
 */
import type { AccountProfile, AccountStatus } from "@we-the-rebel-alliance/plugin-contract/accounts"
import type { Access } from "../constants.js"
import type { Options } from "../options.js"
import type { AuthPort, Clock, DatabricksPort, LedgerPort, ReadGuardPort } from "../ports.js"
import type { SpendAuthority } from "../provider/guards/spend.js"

export interface Deps {
  readonly options: Options
  readonly access: Access
  readonly auth: AuthPort
  readonly databricks: DatabricksPort
  /** The shared read path: SQL analysis, catalog checks and the warehouse policy. */
  readonly reads: ReadGuardPort
  readonly ledger: LedgerPort
  readonly clock: Clock
  /** Where plan cost bounds come from: hosted USD or stock OpenCode's unknown-price vendor units. */
  readonly spendAuthority?: SpendAuthority
  /** Live merged static + dynamic account profiles from `createDynamicAccountsManager`. */
  readonly getAccounts?: () => readonly AccountProfile[]
  /** Hook notified when `status` computes fresh account statuses (used to update quiet skill gating). */
  readonly onStatuses?: (statuses: readonly AccountStatus[]) => Promise<void> | void
}
