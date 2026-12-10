"use client"

import React, { useEffect, useMemo, useState } from "react"
import { supabase } from "@/lib/supabase/client"
import { formatS3Url } from "@/utils/s3-url"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { AlertTriangle, Loader2, Plus, Search, Undo2, X } from "lucide-react"

/** The voucher fields a release needs: totals, the combined PDF and a readable label. */
export interface ReleaseVoucher {
  id: string
  voucher_number: string | null
  agent_name: string | null
  client_name: string | null
  developer_name: string | null
  project_name: string | null
  unit_number: string | null
  amount_released: number | null
  total_amount: number | null
  withholding_tax: number | null
  generated_pdf_url: string | null
  attachments: string[] | null
  is_deleted: boolean | null
  created_at: string | null
}

const VOUCHER_FIELDS =
  "id, voucher_number, agent_name, client_name, developer_name, project_name, unit_number, amount_released, total_amount, withholding_tax, generated_pdf_url, attachments, is_deleted, created_at"

/** What the editor hands back to the Edit Release dialog on every change. */
export interface ReleaseVoucherSelection {
  /** Vouchers the release will contain, in order (kept ones first, then added ones). */
  vouchers: ReleaseVoucher[]
  added: ReleaseVoucher[]
  removed: ReleaseVoucher[]
  /** Voucher ids in the release that no longer exist; dropped when the vouchers are saved. */
  missingIds: string[]
  /** True when vouchers were added or removed. */
  changed: boolean
  loading: boolean
}

export interface ReleaseVoucherTotals {
  gross: number
  net: number
  tax: number
}

const toCentavos = (n: number) => Math.round(n * 100) / 100

/** Same totals as "Merge into Release": gross = amount released, net = total amount (to the centavo). */
export function releaseVoucherTotals(vouchers: ReleaseVoucher[]): ReleaseVoucherTotals {
  const t = vouchers.reduce(
    (acc, v) => ({
      gross: acc.gross + (Number(v.amount_released) || 0),
      net: acc.net + (Number(v.total_amount) || 0),
      tax: acc.tax + (Number(v.withholding_tax) || 0),
    }),
    { gross: 0, net: 0, tax: 0 }
  )
  return { gross: toCentavos(t.gross), net: toCentavos(t.net), tax: toCentavos(t.tax) }
}

/**
 * Builds the release's combined PDF the same way "Merge into Release" does: each voucher's slip
 * PDF followed by its attachments, combined by /api/merge-release-pdfs and stored in S3.
 * Returns null when no voucher has a PDF or attachment.
 */
export async function buildCombinedReleasePdf(
  vouchers: ReleaseVoucher[],
  opts: { title: string; area: string; userName: string }
): Promise<string | null> {
  const pdfUrls: string[] = []
  for (const v of vouchers) {
    if (v.generated_pdf_url) pdfUrls.push(formatS3Url(v.generated_pdf_url))
    for (const att of v.attachments || []) if (att) pdfUrls.push(formatS3Url(att))
  }
  if (pdfUrls.length === 0) return null

  const mergeRes = await fetch("/api/merge-release-pdfs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pdfUrls }),
  })
  if (!mergeRes.ok) {
    const errJson = await mergeRes.json().catch(() => ({}))
    throw new Error(errJson?.error || "Failed to combine voucher PDFs and attachments.")
  }
  const mergedBlob = await mergeRes.blob()

  const presignedRes = await fetch("/api/get-s3-upload-url", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      fileName: `${opts.title.replace(/[^\w\-]+/g, "_")}.pdf`,
      fileType: "application/pdf",
      category: "release",
      reportNumber: opts.title,
      tinName: opts.userName,
      assignedArea: opts.area,
      userFullName: opts.userName,
    }),
  })
  if (!presignedRes.ok) throw new Error("Failed to get S3 upload authorization for the combined PDF.")
  const { uploadUrl, publicUrl } = await presignedRes.json()
  const putRes = await fetch(uploadUrl, {
    method: "PUT",
    headers: { "Content-Type": "application/pdf" },
    body: mergedBlob,
  })
  if (!putRes.ok) throw new Error(`Combined PDF upload failed (${putRes.status})`)
  return formatS3Url(publicUrl)
}

const formatCurrency = (val: number | null | undefined) =>
  new Intl.NumberFormat("en-PH", { style: "currency", currency: "PHP" }).format(Number(val) || 0)

/** Characters that would break the PostgREST or() filter or act as wildcards. */
function cleanSearch(value: string): string {
  return value.replace(/^#+/, "").replace(/[,()%*\\]/g, " ").trim()
}

/** True when a voucher matches the "find in this release" text (voucher #, agent, client, developer, project, unit). */
function matchesFind(v: ReleaseVoucher, find: string): boolean {
  if (!find) return true
  return [v.voucher_number, v.agent_name, v.client_name, v.developer_name, v.project_name, v.unit_number].some((f) =>
    String(f || "").toLowerCase().includes(find)
  )
}

/** Show the "find in this release" box once the list is longer than this. */
const FIND_BOX_MIN_ROWS = 5

function voucherLabel(v: ReleaseVoucher): string {
  return [v.agent_name, v.client_name, [v.project_name, v.unit_number].filter(Boolean).join(" ")]
    .filter((x) => x && String(x).trim())
    .join(" · ")
}

interface ReleaseVouchersEditorProps {
  releaseId: string
  voucherIds: string[]
  voucherNumbers: string[]
  /** Voucher id → the other releases it is already in (for the "already in a release" tags). */
  otherReleasesByVoucher: Record<string, { id: string; title: string }[]>
  disabled?: boolean
  onChange: (selection: ReleaseVoucherSelection) => void
}

export function ReleaseVouchersEditor({
  releaseId,
  voucherIds,
  voucherNumbers,
  otherReleasesByVoucher,
  disabled,
  onChange,
}: ReleaseVouchersEditorProps) {
  const [current, setCurrent] = useState<ReleaseVoucher[]>([])
  const [missingIds, setMissingIds] = useState<string[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [removedIds, setRemovedIds] = useState<Set<string>>(new Set())
  const [added, setAdded] = useState<ReleaseVoucher[]>([])

  const [search, setSearch] = useState("")
  const [find, setFind] = useState("")
  const [onlyFree, setOnlyFree] = useState(true)
  const [results, setResults] = useState<ReleaseVoucher[]>([])
  const [searching, setSearching] = useState(true)

  // Load the release's vouchers (deleted ones too, so they can be seen and removed)
  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setLoadError(null)
    setRemovedIds(new Set())
    setAdded([])
    setFind("")
    ;(async () => {
      const ids = Array.from(new Set(voucherIds.filter(Boolean)))
      const byId = new Map<string, ReleaseVoucher>()
      try {
        for (let i = 0; i < ids.length; i += 150) {
          const { data, error } = await supabase
            .from("commission_vouchers")
            .select(VOUCHER_FIELDS)
            .in("id", ids.slice(i, i + 150))
          if (error) throw error
          for (const v of (data || []) as ReleaseVoucher[]) byId.set(v.id, v)
        }
        if (cancelled) return
        setCurrent(ids.map((id) => byId.get(id)).filter((v): v is ReleaseVoucher => Boolean(v)))
        setMissingIds(ids.filter((id) => !byId.has(id)))
      } catch (err: any) {
        console.error("Failed to load release vouchers:", err)
        if (!cancelled) setLoadError(err?.message || "Could not load the vouchers in this release")
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [releaseId, voucherIds])

  const kept = useMemo(() => current.filter((v) => !removedIds.has(v.id)), [current, removedIds])
  const removed = useMemo(() => current.filter((v) => removedIds.has(v.id)), [current, removedIds])
  const finalVouchers = useMemo(() => [...kept, ...added], [kept, added])
  const totals = useMemo(() => releaseVoucherTotals(finalVouchers), [finalVouchers])
  const changed = added.length > 0 || removed.length > 0

  // "Find in this release" filter
  const findTerm = cleanSearch(find).toLowerCase()
  const missingNumber = (id: string) => {
    const idx = voucherIds.indexOf(id)
    return voucherIds.length === voucherNumbers.length && idx >= 0 ? voucherNumbers[idx] : null
  }
  const shownCurrent = current.filter((v) => matchesFind(v, findTerm))
  const shownAdded = added.filter((v) => matchesFind(v, findTerm))
  const shownMissing = missingIds.filter(
    (id) => !findTerm || String(missingNumber(id) || "").toLowerCase().includes(findTerm)
  )
  const totalRows = current.length + added.length + missingIds.length
  const shownRows = shownCurrent.length + shownAdded.length + shownMissing.length

  useEffect(() => {
    onChange({ vouchers: finalVouchers, added, removed, missingIds, changed, loading: loading || Boolean(loadError) })
    // onChange is a state setter wrapper from the parent; re-run only when the selection changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [finalVouchers, added, removed, missingIds, changed, loading, loadError])

  // Search vouchers to add (debounced)
  useEffect(() => {
    let cancelled = false
    const term = cleanSearch(search)
    setSearching(true)
    const timer = window.setTimeout(async () => {
      try {
        let q = supabase
          .from("commission_vouchers")
          .select(VOUCHER_FIELDS)
          .eq("is_deleted", false)
          .order("created_at", { ascending: false })
          .limit(onlyFree ? 150 : 50)
        if (term) {
          q = q.or(
            ["voucher_number", "agent_name", "client_name", "developer_name", "project_name"]
              .map((c) => `${c}.ilike.%${term}%`)
              .join(",")
          )
        }
        const { data, error } = await q
        if (error) throw error
        if (!cancelled) setResults((data || []) as ReleaseVoucher[])
      } catch (err) {
        console.error("Voucher search failed:", err)
        if (!cancelled) setResults([])
      } finally {
        if (!cancelled) setSearching(false)
      }
    }, 300)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [search, onlyFree])

  const inReleaseIds = useMemo(() => new Set(current.map((v) => v.id).concat(added.map((v) => v.id))), [current, added])
  const shownResults = useMemo(
    () =>
      results
        .filter((v) => !inReleaseIds.has(v.id))
        .filter((v) => !onlyFree || !(otherReleasesByVoucher[v.id] || []).some((r) => r.id !== releaseId))
        .slice(0, 40),
    [results, inReleaseIds, onlyFree, otherReleasesByVoucher, releaseId]
  )

  const otherReleases = (id: string) => (otherReleasesByVoucher[id] || []).filter((r) => r.id !== releaseId)

  const toggleRemoved = (id: string) =>
    setRemovedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  return (
    <div className="min-w-0 rounded-lg border border-slate-200 bg-slate-50/70 p-3 space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="text-xs font-semibold text-[#001f3f]">
          Vouchers in this release {loading ? "" : `(${finalVouchers.length})`}
        </span>
        {!loading && (
          <span className="text-[11px] text-slate-600">
            Gross <b className="text-[#001f3f]">{formatCurrency(totals.gross)}</b> · W/tax{" "}
            <b className="text-rose-700">{formatCurrency(totals.tax)}</b> · Net{" "}
            <b className="text-emerald-700">{formatCurrency(totals.net)}</b>
          </span>
        )}
      </div>

      {loading ? (
        <div className="flex items-center gap-2 py-4 text-xs text-slate-500">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading vouchers…
        </div>
      ) : loadError ? (
        <p className="text-xs text-red-600">{loadError}. Voucher changes are not available right now.</p>
      ) : (
        <div className="space-y-2">
          {totalRows > FIND_BOX_MIN_ROWS && (
            <div className="flex items-center gap-2">
              <div className="relative flex-1 min-w-0">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                <Input
                  value={find}
                  onChange={(e) => setFind(e.target.value)}
                  placeholder="Find in this release: voucher #, agent, client, developer or project…"
                  className="h-8 pl-8 pr-8 text-xs bg-white text-[#001f3f] border-slate-300"
                />
                {find && (
                  <button
                    type="button"
                    onClick={() => setFind("")}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                    aria-label="Clear"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
              {findTerm && (
                <span className="shrink-0 text-[11px] text-slate-500">
                  {shownRows} of {totalRows}
                </span>
              )}
            </div>
          )}
          <div className="max-h-64 overflow-y-auto rounded-md border border-slate-200 bg-white divide-y">
            {shownCurrent.map((v) => {
              const isRemoved = removedIds.has(v.id)
              return (
                <div key={v.id} className={`flex items-center gap-3 px-3 py-2 text-xs ${isRemoved ? "bg-red-50/60" : ""}`}>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className={`font-semibold ${isRemoved ? "text-red-700 line-through" : "text-sky-800"}`}>
                        #{v.voucher_number || "—"}
                      </span>
                      {isRemoved && <span className="rounded bg-red-100 px-1.5 text-[10px] font-semibold text-red-700">Removing</span>}
                      {v.is_deleted && (
                        <span className="rounded bg-slate-200 px-1.5 text-[10px] font-semibold text-slate-700">Deleted voucher</span>
                      )}
                    </div>
                    <div className={`truncate text-slate-500 ${isRemoved ? "line-through" : ""}`} title={voucherLabel(v)}>
                      {voucherLabel(v) || "—"}
                    </div>
                  </div>
                  <div className={`shrink-0 text-right ${isRemoved ? "text-slate-400 line-through" : "text-slate-700"}`}>
                    <div className="font-semibold">{formatCurrency(v.amount_released)}</div>
                    <div className="text-[10px] text-slate-500">Net {formatCurrency(v.total_amount)}</div>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={disabled}
                    onClick={() => toggleRemoved(v.id)}
                    className={`h-7 shrink-0 px-2 text-[11px] bg-white ${isRemoved ? "border-slate-300" : "border-red-200 text-red-700 hover:bg-red-50"}`}
                  >
                    {isRemoved ? (
                      <>
                        <Undo2 className="h-3.5 w-3.5 mr-1" />
                        Undo
                      </>
                    ) : (
                      <>
                        <X className="h-3.5 w-3.5 mr-1" />
                        Remove
                      </>
                    )}
                  </Button>
                </div>
              )
            })}
            {shownAdded.map((v) => (
              <div key={v.id} className="flex items-center gap-3 bg-emerald-50/60 px-3 py-2 text-xs">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-semibold text-sky-800">#{v.voucher_number || "—"}</span>
                    <span className="rounded bg-emerald-100 px-1.5 text-[10px] font-semibold text-emerald-700">Adding</span>
                    {otherReleases(v.id).length > 0 && (
                      <span className="rounded bg-amber-100 px-1.5 text-[10px] font-semibold text-amber-800">
                        Also in {otherReleases(v.id).map((r) => r.title).join(", ")}
                      </span>
                    )}
                  </div>
                  <div className="truncate text-slate-500" title={voucherLabel(v)}>
                  {voucherLabel(v) || "—"}
                </div>
                </div>
                <div className="shrink-0 text-right text-slate-700">
                  <div className="font-semibold">{formatCurrency(v.amount_released)}</div>
                  <div className="text-[10px] text-slate-500">Net {formatCurrency(v.total_amount)}</div>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={disabled}
                  onClick={() => setAdded((prev) => prev.filter((x) => x.id !== v.id))}
                  className="h-7 shrink-0 px-2 text-[11px] bg-white border-slate-300"
                >
                  <X className="h-3.5 w-3.5 mr-1" />
                  Cancel
                </Button>
              </div>
            ))}
            {missingIds.map((id) => {
              const number = missingNumber(id)
              if (findTerm && !String(number || "").toLowerCase().includes(findTerm)) return null
              return (
                <div key={id} className="px-3 py-2 text-xs text-amber-800 bg-amber-50/60">
                  #{number || "?"}: this voucher no longer exists. It is dropped if you add or remove vouchers.
                </div>
              )
            })}
            {totalRows === 0 && <p className="px-3 py-4 text-center text-xs text-slate-500">No vouchers.</p>}
            {totalRows > 0 && shownRows === 0 && (
              <p className="px-3 py-4 text-center text-xs text-slate-500">
                No voucher in this release matches &ldquo;{find.trim()}&rdquo;.
              </p>
            )}
          </div>
        </div>
      )}

      {!loading && !loadError && (
        <div className="space-y-2">
          <div className="flex flex-col sm:flex-row sm:items-center gap-2">
            <div className="relative flex-1">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                disabled={disabled}
                placeholder="Add vouchers: search voucher #, agent, client, developer or project…"
                className="h-8 pl-8 text-xs bg-white text-[#001f3f] border-slate-300"
              />
            </div>
            <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-600 whitespace-nowrap">
              <input
                type="checkbox"
                checked={onlyFree}
                onChange={(e) => setOnlyFree(e.target.checked)}
                className="h-3.5 w-3.5 accent-[#001f3f]"
              />
              Only vouchers not in a release
            </label>
          </div>
          <div className="max-h-48 overflow-y-auto rounded-md border border-slate-200 bg-white divide-y">
            {searching ? (
              <div className="flex items-center gap-2 px-3 py-3 text-xs text-slate-500">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                Searching…
              </div>
            ) : shownResults.length === 0 ? (
              <p className="px-3 py-3 text-center text-xs text-slate-500">
                {cleanSearch(search)
                  ? `No vouchers found for “${cleanSearch(search)}”${onlyFree ? " that are not already in a release" : ""}.`
                  : onlyFree
                    ? "No recent vouchers outside a release. Search, or untick the box to see all."
                    : "No vouchers found."}
              </p>
            ) : (
              shownResults.map((v) => {
                const others = otherReleases(v.id)
                return (
                  <div key={v.id} className="flex items-center gap-3 px-3 py-1.5 text-xs">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-semibold text-sky-800">#{v.voucher_number || "—"}</span>
                        {others.length > 0 && (
                          <span className="rounded bg-amber-100 px-1.5 text-[10px] font-semibold text-amber-800">
                            In {others.map((r) => r.title).join(", ")}
                          </span>
                        )}
                      </div>
                      <div className="truncate text-slate-500" title={voucherLabel(v)}>
                  {voucherLabel(v) || "—"}
                </div>
                    </div>
                    <div className="shrink-0 text-right font-semibold text-slate-700">{formatCurrency(v.amount_released)}</div>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={disabled}
                      onClick={() => setAdded((prev) => (prev.some((x) => x.id === v.id) ? prev : [...prev, v]))}
                      className="h-7 shrink-0 px-2 text-[11px] bg-white border-emerald-300 text-emerald-700 hover:bg-emerald-50"
                    >
                      <Plus className="h-3.5 w-3.5 mr-1" />
                      Add
                    </Button>
                  </div>
                )
              })
            )}
          </div>
        </div>
      )}

      {changed && (
        <p className="flex items-start gap-1.5 text-[11px] text-sky-800">
          <AlertTriangle className="h-3.5 w-3.5 mt-px shrink-0" />
          {added.length > 0 ? `${added.length} to add` : ""}
          {added.length > 0 && removed.length > 0 ? ", " : ""}
          {removed.length > 0 ? `${removed.length} to remove` : ""}. Saving recalculates the totals from the
          vouchers and rebuilds the combined PDF.
        </p>
      )}
    </div>
  )
}
