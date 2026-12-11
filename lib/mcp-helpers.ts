import type { getSupabaseAdmin } from "@/lib/smtp-mailer"

// Shared helpers for the MCP tools in lib/mcp-server.ts and lib/mcp-commissions.ts

export type SupabaseAdmin = ReturnType<typeof getSupabaseAdmin>
export type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean }
export type DateKind = "date" | "timestamp"

export interface DateRange {
  from: string | null
  to: string | null
}

/** LRSync runs on Philippine time: day boundaries for timestamp columns use UTC+8. */
export const PH_UTC_OFFSET = "+08:00"
export const PH_UTC_OFFSET_MS = 8 * 60 * 60 * 1000
export const PAGE_SIZE = 1000
const PARALLEL_PAGES = 5
export const TOTALS_MAX_ROWS = 100_000

export const LIMIT_PROP = { type: "number", description: "Max rows to return (1-100, default 25)" }

export function dateRangeProps(field: string) {
  return {
    date_from: { type: "string", description: `Start date, inclusive (YYYY-MM-DD), on ${field}` },
    date_to: { type: "string", description: `End date, inclusive (YYYY-MM-DD), on ${field}` },
  }
}

export function clampLimit(val: unknown, fallback = 25, max = 100): number {
  const n = Number(val)
  if (!Number.isFinite(n) || n < 1) return fallback
  return Math.min(max, Math.floor(n))
}

export function textResult(payload: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] }
}

export function searchText(value: unknown): string {
  return value ? String(value).replace(/,/g, "").trim() : ""
}

export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`)
}

function readDateArg(value: unknown, name: string): string | null {
  const s = String(value ?? "").trim()
  if (!s) return null
  const parsed = new Date(`${s}T00:00:00Z`)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== s) {
    throw new Error(`${name} must be a real date in YYYY-MM-DD format (got "${s}").`)
  }
  return s
}

export function readDateRange(args: Record<string, any>): DateRange {
  const from = readDateArg(args.date_from, "date_from")
  const to = readDateArg(args.date_to, "date_to")
  if (from && to && from > to) throw new Error(`date_from (${from}) is after date_to (${to}).`)
  return { from, to }
}

function addDays(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

export function applyDateRange(q: any, column: string, kind: DateKind, range: DateRange) {
  if (kind === "date") {
    if (range.from) q = q.gte(column, range.from)
    if (range.to) q = q.lte(column, range.to)
    return q
  }
  if (range.from) q = q.gte(column, `${range.from}T00:00:00${PH_UTC_OFFSET}`)
  if (range.to) q = q.lt(column, `${addDays(range.to, 1)}T00:00:00${PH_UTC_OFFSET}`)
  return q
}

export function monthOf(value: unknown, kind: DateKind): string {
  if (!value) return "No date"
  if (kind === "date") return String(value).slice(0, 7)
  const ms = new Date(String(value)).getTime()
  if (Number.isNaN(ms)) return "No date"
  return new Date(ms + PH_UTC_OFFSET_MS).toISOString().slice(0, 7)
}

/** Whole days between a timestamp and now. */
export function daysSince(value: unknown): number | null {
  const ms = new Date(String(value ?? "")).getTime()
  if (!value || Number.isNaN(ms)) return null
  return Math.max(0, Math.floor((Date.now() - ms) / 86_400_000))
}

export const COMPANY_SUFFIXES = new Set(["inc", "incorporated", "corp", "corporation", "co", "company", "ltd", "limited", "the"])

/**
 * Key for a company name: ignores case, accents, punctuation, spacing ("PRIMARYHOMES" = "Primary Homes")
 * and suffixes like Inc. / Corp.
 */
export function companyKey(value: unknown): string {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter((w) => w && !COMPANY_SUFFIXES.has(w))
    .join("")
}

export function toCents(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) ? Math.round(n * 100) : 0
}

/**
 * Fetches every row a query matches, PAGE_SIZE at a time (the Supabase API caps rows per request).
 * `build` must return a fresh query with a stable order each time it is called.
 */
export async function fetchAllRows(
  build: (withCount: boolean) => any,
  maxRows = TOTALS_MAX_ROWS
): Promise<{ rows: any[]; total: number; truncated: boolean }> {
  const first = await build(true).range(0, PAGE_SIZE - 1)
  if (first.error) throw first.error
  const rows: any[] = [...(first.data || [])]
  const total: number = typeof first.count === "number" ? first.count : rows.length
  const target = Math.min(total, maxRows)
  // If the API returns fewer rows per request than asked, step by what it actually returns.
  const step = rows.length > 0 ? Math.min(rows.length, PAGE_SIZE) : PAGE_SIZE

  const offsets: number[] = []
  for (let off = rows.length; off < target; off += step) offsets.push(off)
  for (let i = 0; i < offsets.length; i += PARALLEL_PAGES) {
    const batch = await Promise.all(
      offsets.slice(i, i + PARALLEL_PAGES).map((off) => build(false).range(off, Math.min(off + step, target) - 1))
    )
    for (const res of batch) {
      if (res.error) throw res.error
      rows.push(...(res.data || []))
    }
  }
  return { rows, total, truncated: total > maxRows }
}
