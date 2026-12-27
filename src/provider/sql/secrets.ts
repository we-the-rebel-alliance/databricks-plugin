/**
 * Token-based redaction for secret literals in planned `CREATE`/`ALTER CONNECTION` and `CREATE`/`ALTER ... CREDENTIAL`
 * statements. Only the literal values move into the kit's in-memory `secret` handoff; the preview and persisted plan
 * keep `'[redacted]'` placeholders, and ordinary statements stay untouched so commits work across restarts.
 */
import type { Token } from "antlr4ng"
import { lex } from "./parse.js"

export interface SecretSpan {
  /** Inclusive 0-based start index. */
  readonly start: number
  /** Inclusive 0-based end index. */
  readonly stop: number
}

export interface RedactedSqlSecrets {
  /** SQL with secret literal values replaced by `'[redacted]'`. */
  readonly redacted: string
  /** Shifted spans inside `redacted`, matching `values` by index. */
  readonly spans: readonly SecretSpan[]
  /** Original raw literal token texts to keep only in the kit's in-memory `secret`. */
  readonly values: readonly string[]
}

const REPLACEMENT = "'[redacted]'"

/** Option keys in `CREATE`/`ALTER CONNECTION ... OPTIONS (...)` that never hold secrets. */
const SAFE_CONNECTION_OPTIONS = new Set([
  "host",
  "hostname",
  "port",
  "user",
  "username",
  "database",
  "db",
  "http_path",
  "sslmode",
  "ssl",
  "region",
  "type",
  "project",
  "url",
  "uri",
  "endpoint",
  "driver",
  "warehouse",
  "catalog",
  "schema",
  "client_id",
  "tenant_id",
  "workspace_id",
  "account_id",
  "base_path",
  "sfwarehouse",
  "sfrole",
  "oauth_scope",
  "authorization_endpoint",
  "token_endpoint",
  "trustservercertificate",
  "disableocspchecks",
])

/** A value under a harmless key that still carries a credential, such as a URL with a password or a user part in it. */
const CREDENTIAL_WORD = /(?:password|passwd|pwd|secret|token|key)\s*=/iu
const carriesCredential = (value: string): boolean => CREDENTIAL_WORD.test(value) || (value.includes("//") && value.includes("@"))

function unquote(text: string): string {
  if (text.length >= 2 && text.startsWith("`") && text.endsWith("`")) return text.slice(1, -1).replaceAll("``", "`")
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1).replaceAll("''", "'")
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) return text.slice(1, -1).replaceAll('""', '"')
  return text
}

const wordOf = (item: Placed): string => unquote(item.text).toLowerCase()

/** A visible token with its place in the text as JavaScript counts it; the lexer counts code points. */
interface Placed {
  readonly text: string
  readonly start: number
  readonly stop: number
}

function visibleTokens(sql: string): Placed[] {
  const offsets: number[] = [0]
  for (const char of sql) offsets.push(offsets.at(-1)! + char.length)
  return lex(sql)
    .tokens.filter((token: Token) => token.channel === 0 && token.type !== -1 && token.stop >= token.start)
    .map((token) => ({ text: token.text ?? "", start: offsets[token.start]!, stop: offsets[token.stop + 1]! - 1 }))
}

function splitStatements(tokens: readonly Placed[]): Placed[][] {
  const statements: Placed[][] = [[]]
  for (const token of tokens) {
    if (token.text === ";") statements.push([])
    else statements.at(-1)!.push(token)
  }
  return statements
}

/**
 * Finds `CREATE [OR REPLACE] CONNECTION | SERVER | [kind] CREDENTIAL`, or `ALTER` of one, also after `BEGIN` in a
 * script. The object kind must stand right behind the verb, so a table named `connection` is an ordinary table.
 */
function findSecretStatement(tokens: readonly Placed[]): { readonly kind: "connection" | "credential"; readonly from: number } | undefined {
  const raw = (index: number) => tokens[index]?.text.toLowerCase()
  for (let i = 0; i < tokens.length; i += 1) {
    if (raw(i) !== "create" && raw(i) !== "alter") continue
    let at = i + 1
    if (raw(at) === "or" && raw(at + 1) === "replace") at += 2
    if (raw(at) === "connection" || raw(at) === "server") return { kind: "connection", from: i }
    if (["storage", "service", "git"].includes(raw(at) ?? "")) at += 1
    if (raw(at) === "credential") return { kind: "credential", from: i }
  }
  return undefined
}

const isStringLiteral = (text: string): boolean => {
  if (text.length >= 2 && (text.startsWith("'") || text.startsWith('"'))) return true
  if (text.length >= 3 && (text[0] === "r" || text[0] === "R" || text[0] === "x" || text[0] === "X") && (text[1] === "'" || text[1] === '"')) return true
  return false
}

/** Collect the secret values inside an `OPTIONS (...)` or `WITH (...)` block: each whole value, up to its comma. */
function scanOptionBlock(sql: string, tokens: readonly Placed[], openIndex: number, kind: "connection" | "credential", out: SecretSpan[]): number {
  let i = openIndex + 1
  while (i < tokens.length && tokens[i]!.text !== ")") {
    let key = wordOf(tokens[i]!)
    let first = i + 1
    while (tokens[first]?.text === "." && tokens[first + 1]) {
      key += `.${wordOf(tokens[first + 1]!)}`
      first += 2
    }
    if (tokens[first]?.text === "=") first += 1
    let end = first
    for (let depth = 0; end < tokens.length; end += 1) {
      const text = tokens[end]!.text
      if (depth === 0 && (text === "," || text === ")")) break
      if (text === "(") depth += 1
      else if (text === ")") depth -= 1
    }
    const marker = tokens[first]?.text === "?" || (tokens[first]?.text === ":" && end === first + 2)
    if (end > first && !marker) {
      const span = { start: tokens[first]!.start, stop: tokens[end - 1]!.stop }
      const safe = kind === "connection" && SAFE_CONNECTION_OPTIONS.has(key) && !carriesCredential(sql.slice(span.start, span.stop + 1))
      if (!safe) out.push(span)
    }
    i = Math.max(end, first)
    if (tokens[i]?.text === ",") i += 1
  }
  return i + 1
}

/** Every other place where a redacted value, or a long line of one, stands again: it must not be shown there either. */
function repeatedSpans(sql: string, spans: readonly SecretSpan[]): SecretSpan[] {
  const texts = new Set<string>()
  for (const span of spans) {
    const value = sql.slice(span.start, span.stop + 1)
    for (const text of [value, ...value.split(/[\r\n]+/u).map((line) => line.trim())]) if (text.length >= 8) texts.add(text)
  }
  const all = [...spans]
  for (const text of [...texts].sort((a, b) => b.length - a.length)) {
    for (let at = sql.indexOf(text); at !== -1; at = sql.indexOf(text, at + text.length)) {
      const stop = at + text.length - 1
      if (!all.some((span) => at <= span.stop && stop >= span.start)) all.push({ start: at, stop })
    }
  }
  return all
}

/**
 * Find and redact secret literal values in connection and credential statements.
 * Returns `undefined` when no secret literals are found, so ordinary statements stay persisted as before.
 */
export function redactSqlSecrets(sql: string): RedactedSqlSecrets | undefined {
  const statements = splitStatements(visibleTokens(sql))
  const found: SecretSpan[] = []
  for (const tokens of statements) {
    const statement = findSecretStatement(tokens)
    if (!statement) continue
    const { kind, from } = statement
    let sawBlock = false
    for (let i = from; i < tokens.length; i += 1) {
      const word = wordOf(tokens[i]!)
      if ((word === "options" || word === "with") && tokens[i + 1]?.text === "(") {
        sawBlock = true
        i = scanOptionBlock(sql, tokens, i + 1, kind, found) - 1
      }
    }
    // Conservative fallback: in a connection or credential statement without a recognised OPTIONS/WITH block,
    // redact every string literal token in that statement.
    if (!sawBlock) {
      for (const token of tokens) {
        if (isStringLiteral(token.text)) found.push({ start: token.start, stop: token.stop })
      }
    }
  }
  if (found.length === 0) return undefined
  const spans = repeatedSpans(sql, found).sort((a, b) => a.start - b.start)
  let cursor = 0
  let redacted = ""
  const redactedSpans: SecretSpan[] = []
  const values: string[] = []
  for (const span of spans) {
    redacted += sql.slice(cursor, span.start)
    const start = redacted.length
    redacted += REPLACEMENT
    redactedSpans.push({ start, stop: start + REPLACEMENT.length - 1 })
    values.push(sql.slice(span.start, span.stop + 1))
    cursor = span.stop + 1
  }
  redacted += sql.slice(cursor)
  return { redacted, spans: redactedSpans, values }
}

/** Restore secret values from `call.secret` back into `redacted` SQL at the recorded spans. */
export function restoreSqlSecrets(redacted: string, spans: readonly SecretSpan[], values: readonly string[]): string {
  let out = redacted
  for (let i = spans.length - 1; i >= 0; i -= 1) {
    const span = spans[i]!
    const value = values[i]!
    out = out.slice(0, span.start) + value + out.slice(span.stop + 1)
  }
  return out
}
