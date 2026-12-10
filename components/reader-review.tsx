"use client"

// Shared pieces for the AI file readers (Attachments Reader, Old Received, Old Releases):
// the "Unreadable" status and the Verified / Unverified tag.

import React, { useCallback, useEffect, useState } from "react"
import { supabase } from "@/lib/supabase/client"
import { isReviewSchemaMissing, REVIEW_SQL_SCRIPT, type ReaderStatus } from "@/lib/reader-review"
import { Button } from "@/components/ui/button"
import { AlertCircle, AlertTriangle, BadgeCheck, CircleDashed, Loader2, ShieldCheck, ShieldQuestion } from "lucide-react"

export interface ReviewFields {
  status: ReaderStatus
  ai_error: string | null
  // scripts/46; undefined until that script is run
  ai_attempts?: number | null
  unreadable_reason?: string | null
  is_verified?: boolean | null
  verified_by?: string | null
  verified_by_name?: string | null
  verified_at?: string | null
}

export type VerifyFilter = "all" | "verified" | "unverified"

function formatWhen(iso: string | null | undefined): string {
  if (!iso) return ""
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ""
  return d.toLocaleString("en-PH", { year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
}

/** Whether scripts/46 (unreadable + verified columns) has been run on `table`. */
export function useReviewColumns(table: string) {
  const [state, setState] = useState<"unknown" | "ready" | "missing">("unknown")
  const probe = useCallback(async () => {
    const { error } = await supabase.from(table).select("is_verified, ai_attempts, unreadable_reason").limit(1)
    if (!error) setState("ready")
    else if (isReviewSchemaMissing(error)) setState("missing")
  }, [table])
  useEffect(() => {
    probe()
  }, [probe])
  return { reviewColumns: state, probeReviewColumns: probe }
}

/** Applies the Verified filter to a reader query ("unverified" = read but not yet checked). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function applyVerifyFilter(q: any, filter: VerifyFilter): any {
  if (filter === "verified") return q.eq("is_verified", true)
  if (filter === "unverified") return q.eq("is_verified", false).eq("status", "completed")
  return q
}

/** Marks a row verified / unverified. Returns the columns written, for updating local state. */
export async function saveVerification(
  table: string,
  rowId: string,
  verified: boolean,
  person: { id?: string | null; name: string | null }
): Promise<{ ok: boolean; columns: Partial<ReviewFields>; error?: string }> {
  const columns: Partial<ReviewFields> = verified
    ? {
        is_verified: true,
        verified_by: person.id || null,
        verified_by_name: person.name,
        verified_at: new Date().toISOString(),
      }
    : { is_verified: false, verified_by: null, verified_by_name: null, verified_at: null }
  let q = supabase.from(table).update(columns).eq("id", rowId)
  if (verified) q = q.eq("status", "completed")
  const { data, error } = await q.select("id")
  if (error) {
    return {
      ok: false,
      columns: {},
      error: isReviewSchemaMissing(error) ? `Run ${REVIEW_SQL_SCRIPT} in Supabase first.` : error.message,
    }
  }
  if (!data || data.length === 0) {
    return { ok: false, columns: {}, error: verified ? "Only files the AI has read can be verified." : "File not found." }
  }
  return { ok: true, columns }
}

export function ReviewSchemaBanner() {
  return (
    <div className="rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900 flex gap-3">
      <ShieldQuestion className="h-5 w-5 shrink-0 text-amber-600" />
      <div>
        <p className="font-semibold">Verified tags and the Unreadable status are not set up yet</p>
        <p className="mt-0.5">
          Run <code className="rounded bg-amber-100 px-1">{REVIEW_SQL_SCRIPT}</code> in the Supabase SQL Editor, then
          click Refresh. (One script covers Attachments Reader, Old Received and Old Releases.)
        </p>
      </div>
    </div>
  )
}

/** Small tag for the table: Unreadable, Verified or Unverified. */
export function ReviewTag({ row, reviewReady, onClick }: { row: ReviewFields; reviewReady: boolean; onClick?: () => void }) {
  let tag: React.ReactNode = null
  if (row.status === "unreadable") {
    tag = (
      <span className="inline-flex items-center gap-1 rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-800">
        <AlertTriangle className="h-3 w-3" />
        Unreadable
      </span>
    )
  } else if (reviewReady && row.status === "completed") {
    tag = row.is_verified ? (
      <span
        className="inline-flex items-center gap-1 rounded-full border border-emerald-300 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700"
        title={`Verified${row.verified_by_name ? ` by ${row.verified_by_name}` : ""}${row.verified_at ? ` · ${formatWhen(row.verified_at)}` : ""}`}
      >
        <BadgeCheck className="h-3 w-3" />
        Verified
      </span>
    ) : (
      <span className="inline-flex items-center gap-1 rounded-full border border-slate-300 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-600">
        <CircleDashed className="h-3 w-3" />
        Unverified
      </span>
    )
  }
  if (!tag) return null
  return onClick ? (
    <button type="button" onClick={onClick} className="mt-1 block" title="Open to check the file">
      {tag}
    </button>
  ) : (
    <div className="mt-1">{tag}</div>
  )
}

/** Status notes + the Verify / Unverify control for the view dialog. */
export function ReviewPanel({
  row,
  reviewReady,
  readingNow,
  interrupted,
  verifying,
  onVerify,
}: {
  row: ReviewFields
  reviewReady: boolean
  /** the AI is reading this file right now */
  readingNow: boolean
  /** left "processing" by an interrupted upload */
  interrupted: boolean
  verifying: boolean
  onVerify: (verified: boolean) => void
}) {
  if (readingNow) {
    return (
      <div className="rounded-md border border-indigo-200 bg-indigo-50 p-3 text-sm text-indigo-800 flex items-center gap-2">
        <Loader2 className="h-4 w-4 animate-spin shrink-0" />
        The AI is reading this file…
      </div>
    )
  }
  if (interrupted) {
    return (
      <div className="rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800 flex gap-2">
        <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
        Reading was interrupted before the AI finished. Click Re-read with AI.
      </div>
    )
  }
  if (row.status === "unreadable") {
    return (
      <div className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
        <div className="font-semibold flex items-center gap-1.5">
          <AlertTriangle className="h-4 w-4 text-amber-600" />
          Unreadable
        </div>
        <p className="mt-1">{row.unreadable_reason || "The AI could not read this file."}</p>
        <p className="mt-1 text-xs text-amber-800">
          The AI will not read this file again on its own (Re-read all skips it). Check the file yourself (rotate or zoom
          it), or click Re-read with AI to try once more.
        </p>
      </div>
    )
  }
  if (row.status === "failed") {
    return (
      <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700">
        AI reading failed: {row.ai_error || "unknown error"}
        {row.ai_attempts ? <span className="text-xs text-red-600"> · tried {row.ai_attempts}×</span> : null}
      </div>
    )
  }
  if (row.status !== "completed" || !reviewReady) return null

  if (row.is_verified) {
    return (
      <div className="rounded-md border border-emerald-300 bg-emerald-50 p-3 text-sm text-emerald-900 flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="font-semibold flex items-center gap-1.5">
            <ShieldCheck className="h-4 w-4 text-emerald-600" />
            Verified
          </div>
          <p className="text-xs text-emerald-800 mt-0.5">
            {row.verified_by_name ? `by ${row.verified_by_name}` : "Checked against the file"}
            {row.verified_at ? ` · ${formatWhen(row.verified_at)}` : ""}
          </p>
        </div>
        <Button
          size="sm"
          variant="ghost"
          className="h-8 text-emerald-800 hover:bg-emerald-100"
          onClick={() => onVerify(false)}
          disabled={verifying}
        >
          {verifying && <Loader2 className="h-4 w-4 mr-1.5 animate-spin" />}
          Mark as unverified
        </Button>
      </div>
    )
  }
  return (
    <div className="rounded-md border border-slate-300 bg-slate-50 p-3 text-sm text-slate-800 flex flex-wrap items-center justify-between gap-2">
      <div className="min-w-0 flex-1">
        <div className="font-semibold flex items-center gap-1.5">
          <ShieldQuestion className="h-4 w-4 text-slate-500" />
          Unverified
        </div>
        <p className="text-xs text-slate-600 mt-0.5">
          Compare the file with the details below. If they are correct, mark it as verified.
        </p>
      </div>
      <Button
        size="sm"
        className="h-8 bg-emerald-600 text-white hover:bg-emerald-700"
        onClick={() => onVerify(true)}
        disabled={verifying}
      >
        {verifying ? <Loader2 className="h-4 w-4 mr-1.5 animate-spin" /> : <ShieldCheck className="h-4 w-4 mr-1.5" />}
        Mark as verified
      </Button>
    </div>
  )
}

/** Whether `column` exists on `table` (e.g. source_folder from scripts/47). */
export function useColumnReady(table: string, column: string) {
  const [state, setState] = useState<"unknown" | "ready" | "missing">("unknown")
  const probe = useCallback(async () => {
    const { error } = await supabase.from(table).select(column).limit(1)
    if (!error) setState("ready")
    else if (error.code === "42703" || error.code === "PGRST204") setState("missing")
  }, [table, column])
  useEffect(() => {
    probe()
  }, [probe])
  return { state, probe }
}

/** Banner asking to run a setup script (shown until its column exists). */
export function SetupScriptBanner({ title, script, detail }: { title: string; script: string; detail: string }) {
  return (
    <div className="rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900 flex gap-3">
      <AlertCircle className="h-5 w-5 shrink-0 text-amber-600" />
      <div>
        <p className="font-semibold">{title}</p>
        <p className="mt-0.5">
          Run <code className="rounded bg-amber-100 px-1">{script}</code> in the Supabase SQL Editor, then click Refresh.{" "}
          {detail}
        </p>
      </div>
    </div>
  )
}
