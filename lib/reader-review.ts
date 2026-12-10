// Shared (server + browser) rules for the AI file readers (Attachments Reader, Old Received,
// Old Releases): the "unreadable" status, AI attempt counting and the Verified tag.
// The columns come from scripts/46-add-unreadable-and-verified-to-readers.sql; until that script
// is run, saves fall back to the older columns so uploads keep working.

import type { SupabaseClient } from "@supabase/supabase-js"

export type ReaderStatus = "processing" | "completed" | "failed" | "unreadable"

/** After this many AI tries that end in a timeout / unusable answer, the file is tagged unreadable. */
export const MAX_AI_ATTEMPTS = 2

export const REVIEW_SQL_SCRIPT = "scripts/46-add-unreadable-and-verified-to-readers.sql"

const REVIEW_COLUMNS = [
  "ai_attempts",
  "unreadable_reason",
  "is_verified",
  "verified_by",
  "verified_by_name",
  "verified_at",
] as const

/** Words the AI uses when it is told to flag a document it cannot read. */
export const UNREADABLE_PROMPT_RULE = `- readable: false ONLY when the document is too blurry, faint, dark, cut off, rotated beyond reading, blank, or is not a document, so its main details cannot be read with confidence. When you can read the main details, readable is true even if a few words are unclear. When readable is false, give the reason in unreadable_reason (e.g. "Scan is too faint to read the amounts") and use null for everything you cannot read clearly. Never guess values from an unreadable document.`

/** True when an error means scripts/46 has not been run yet (missing column / old status rule). */
export function isReviewSchemaMissing(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false
  const message = error.message || ""
  if (error.code === "23514" && /status/i.test(message)) return true
  // Undefined column: in these updates only the scripts/46 columns can be missing
  if (error.code === "42703" || error.code === "PGRST204") return true
  return /(ai_attempts|unreadable_reason|is_verified|verified_by|verified_at)/.test(message) && /column|schema cache/i.test(message)
}

/** The same update without the scripts/46 columns ("unreadable" is stored as a failure). */
export function toPreReviewColumns(columns: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...columns }
  for (const key of REVIEW_COLUMNS) delete out[key]
  if (out.status === "unreadable") {
    out.status = "failed"
    out.ai_error = `Unreadable: ${String(columns.unreadable_reason || "the AI could not read this file")}`.slice(0, 500)
  }
  return out
}

/**
 * Updates one reader row, falling back to the pre-scripts/46 columns when needed.
 * `onlyStatuses` limits which current statuses may be overwritten.
 */
export async function writeReaderColumns(
  db: SupabaseClient,
  table: string,
  id: string,
  columns: Record<string, unknown>,
  onlyStatuses?: ReaderStatus[]
): Promise<{ ok: boolean; rows: number; error?: string }> {
  const run = (cols: Record<string, unknown>) => {
    let q = db.from(table).update(cols).eq("id", id)
    if (onlyStatuses && onlyStatuses.length > 0) q = q.in("status", onlyStatuses)
    return q.select("id")
  }
  let { data, error } = await run(columns)
  if (error && isReviewSchemaMissing(error)) ({ data, error } = await run(toPreReviewColumns(columns)))
  if (error) return { ok: false, rows: 0, error: error.message }
  return { ok: true, rows: data?.length ?? 0 }
}

/**
 * Counts one more AI try on the row before reading it (so a try that never finishes still counts).
 * Returns the new count, or null when the column does not exist yet.
 */
export async function countAiAttempt(db: SupabaseClient, table: string, id: string): Promise<number | null> {
  try {
    const { data, error } = await db.from(table).select("ai_attempts").eq("id", id).maybeSingle()
    if (error || !data) return null
    const next = (Number((data as { ai_attempts?: unknown }).ai_attempts) || 0) + 1
    const { error: updateError } = await db.from(table).update({ ai_attempts: next }).eq("id", id)
    return updateError ? null : next
  } catch {
    return null
  }
}

/**
 * Columns + allowed current statuses for a failed AI try. A timeout or unusable answer on the
 * MAX_AI_ATTEMPTS-th try tags the file unreadable; other failures (AI service down, rate limit)
 * leave it "failed" so it can be tried again. Never overwrites a completed reading.
 */
export function failedTryUpdate(
  message: string,
  attempts: number | null,
  fileProblem: boolean
): { columns: Record<string, unknown>; onlyStatuses: ReaderStatus[] } {
  const error = message.slice(0, 500)
  if (fileProblem && attempts !== null && attempts >= MAX_AI_ATTEMPTS) {
    return {
      columns: {
        status: "unreadable",
        ai_error: error,
        unreadable_reason: `The AI could not read this file after ${attempts} tries (${error.replace(/\.?\s*Try Re-read\.?$/i, "")}).`,
      },
      onlyStatuses: ["processing", "failed", "unreadable"],
    }
  }
  return { columns: { status: "failed", ai_error: error }, onlyStatuses: ["processing", "failed"] }
}

/**
 * Allowed current statuses when saving a reading: a new "unreadable" answer never replaces a
 * reading that was already completed (it keeps the good one).
 */
export function readingSaveStatuses(unreadable: boolean): ReaderStatus[] | undefined {
  return unreadable ? ["processing", "failed", "unreadable"] : undefined
}

/** Columns that mark a row unreadable without asking the AI again (used for stuck rows). */
export function giveUpColumns(attempts: number): Record<string, unknown> {
  return {
    status: "unreadable",
    unreadable_reason: `The AI could not finish reading this file after ${attempts} tries.`,
  }
}

/**
 * Inserts a new reader row. `source_folder` (scripts/47) is dropped and the insert retried when
 * that column does not exist yet, so uploads keep working before the script is run.
 */
export async function insertReaderRow(
  db: SupabaseClient,
  table: string,
  row: Record<string, unknown>
): Promise<{ id: string | null; error: { code?: string; message: string } | null }> {
  const run = (values: Record<string, unknown>) => db.from(table).insert(values).select("id").single()
  let { data, error } = await run(row)
  if (error && "source_folder" in row && (error.code === "42703" || error.code === "PGRST204")) {
    const { source_folder: _dropped, ...rest } = row
    ;({ data, error } = await run(rest))
  }
  return { id: (data as { id?: string } | null)?.id ?? null, error }
}
