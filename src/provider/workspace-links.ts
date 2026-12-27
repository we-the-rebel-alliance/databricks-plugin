/**
 * Workspace links for statements and job runs. Databricks returns ids, not browser URLs, so the plugin builds the
 * workspace route from the account's own https host. Only the three Databricks workspace host suffixes the sources
 * declare in `urlHosts` produce a link; a custom private-link host stays unlinked, so an event never carries a URL
 * outside its source's declared hosts.
 */
const WORKSPACE_SUFFIXES = [".cloud.databricks.com", ".azuredatabricks.net", ".gcp.databricks.com"] as const

function hostnameOf(host: string): string | undefined {
  try {
    return new URL(host).hostname.toLowerCase()
  } catch {
    const bare = host.replace(/^https?:\/\//u, "").split("/", 1)[0]?.toLowerCase()
    return bare && bare !== "" ? bare : undefined
  }
}

/** A workspace URL under a declared Databricks host suffix, or undefined for a custom host. */
export function workspaceUrl(host: string, path: string): string | undefined {
  const hostname = hostnameOf(host)
  if (hostname === undefined) return undefined
  if (!WORKSPACE_SUFFIXES.some((suffix) => hostname.endsWith(suffix) && hostname.length > suffix.length)) return undefined
  return `https://${hostname}${path.startsWith("/") ? path : `/${path}`}`
}

/** The Query History page for a statement id. */
export function statementUrl(host: string, statementId: string): string | undefined {
  if (statementId === "") return undefined
  return workspaceUrl(host, `/sql/history/${encodeURIComponent(statementId)}`)
}

/** The Jobs page for a run id, with its job when the API returned one. */
export function runUrl(host: string, runId: number, jobId?: number): string | undefined {
  if (!Number.isSafeInteger(runId) || runId <= 0) return undefined
  const encoded = encodeURIComponent(String(runId))
  if (jobId !== undefined && Number.isSafeInteger(jobId) && jobId > 0) return workspaceUrl(host, `/jobs/${jobId}/runs/${encoded}`)
  return workspaceUrl(host, `/jobs/runs/${encoded}`)
}
