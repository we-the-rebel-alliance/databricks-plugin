// The plugin's fixed facts: its one name and what its access rules allow. No imports: every other module may read it.

/** The plugin's id, tool namespace, RPC id and capability prefix (contract §3). */
export const PLUGIN_NAME = "databricks"
export const NAMESPACE = PLUGIN_NAME
/** The name `/connect`, status and the docs show. */
export const DISPLAY_NAME = "Databricks"

/** What the generated access rules allow. */
export const ACCESS_VALUES = ["all", "ask-changes", "read-only"] as const
export type Access = (typeof ACCESS_VALUES)[number]
