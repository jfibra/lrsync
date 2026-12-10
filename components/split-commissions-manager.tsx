"use client"

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Eye,
  FileText,
  History,
  Loader2,
  RefreshCw,
  Search,
  Split,
  X,
} from "lucide-react"
import { supabase } from "@/lib/supabase/client"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"

// Split commission records come from LR App's Admin API through /api/lrapp/split-commissions.

export interface SplitCommissionRecord {
  id: number
  status: string | null
  file_url: string | null
  history: { previous_status?: string | null; updated_at?: string | null }[]
  created_at: string | null
  updated_at: string | null
  sale: {
    id: number | null
    buyer: string | null
    agent: { agentid: number | string | null; name: string | null } | null
    project: string | null
    developer: string | null
    reservation_date: string | null
    total_contract_price: number | null
    status: string | null
  } | null
  handler: { user_id: number | null; name: string | null; email: string | null } | null
}

interface Pagination {
  current_page: number
  per_page: number
  total: number
  last_page: number
}

const STATUSES = ["Forwarded", "Filed", "Not updated"] as const

type SearchField = "buyer" | "agentid" | "sale_id" | "id" | "user_id"
const SEARCH_FIELDS: { value: SearchField; label: string; placeholder: string; numeric: boolean }[] = [
  { value: "buyer", label: "Buyer", placeholder: "Search buyer name…", numeric: false },
  { value: "agentid", label: "Agent ID", placeholder: "Agent ID, e.g. 705195033", numeric: true },
  { value: "sale_id", label: "Sale ID", placeholder: "LR sale ID, e.g. 187658", numeric: true },
  { value: "id", label: "Record #", placeholder: "Split record number, e.g. 21172", numeric: true },
  { value: "user_id", label: "Handler ID", placeholder: "Handler's LR App user ID", numeric: true },
]

const peso = (n: number | null | undefined) =>
  n === null || n === undefined
    ? "—"
    : new Intl.NumberFormat("en-PH", { style: "currency", currency: "PHP" }).format(Number(n) || 0)

/** LR App sends "YYYY-MM-DD HH:mm:ss" in UTC; show it in Philippine time. */
export function formatLrTimestamp(value?: string | null, withTime = true): string {
  if (!value) return "—"
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(value) ? `${value.replace(" ", "T")}Z` : value
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return value
  return d.toLocaleString("en-US", {
    timeZone: "Asia/Manila",
    year: "numeric",
    month: "short",
    day: "numeric",
    ...(withTime ? { hour: "numeric", minute: "2-digit" } : {}),
  })
}

/** A calendar date ("YYYY-MM-DD"), shown as-is with no timezone shift. */
function formatPlainDate(value?: string | null): string {
  const m = value ? /^(\d{4})-(\d{2})-(\d{2})/.exec(value) : null
  if (!m) return value || "—"
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).toLocaleDateString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
  })
}

function fileHref(url: string): string {
  return /%[0-9a-f]{2}/i.test(url) ? url : encodeURI(url)
}

const isImage = (url: string) => /\.(jpe?g|png|gif|webp|bmp)(\?|$)/i.test(url)

function StatusBadge({ status }: { status?: string | null }) {
  const s = status || "—"
  const cls =
    s === "Filed"
      ? "border-emerald-300 bg-emerald-50 text-emerald-800"
      : s === "Forwarded"
      ? "border-sky-300 bg-sky-50 text-sky-800"
      : s === "Not updated"
      ? "border-amber-300 bg-amber-50 text-amber-800"
      : "border-slate-300 bg-slate-50 text-slate-700"
  return (
    <span className={`inline-flex items-center rounded-md border px-1.5 py-0.5 text-[11px] font-semibold ${cls}`}>{s}</span>
  )
}

/**
 * Each status the record has had, oldest first, with when it was set. A history entry is an
 * earlier status and the time it was set; the current status was set at the record's updated_at.
 */
function statusSteps(rec: SplitCommissionRecord) {
  const hist = [...(rec.history || [])].sort((a, b) => String(a.updated_at || "").localeCompare(String(b.updated_at || "")))
  return [
    ...hist.map((h) => ({ status: h.previous_status || "—", at: h.updated_at || null, current: false })),
    { status: rec.status || "—", at: hist.length ? rec.updated_at : rec.created_at, current: true },
  ]
}

async function authHeaders(): Promise<Record<string, string>> {
  const {
    data: { session },
  } = await supabase.auth.getSession()
  return session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {}
}

export function SplitCommissionsManager() {
  const [records, setRecords] = useState<SplitCommissionRecord[]>([])
  const [pagination, setPagination] = useState<Pagination>({ current_page: 1, per_page: 25, total: 0, last_page: 1 })
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [counts, setCounts] = useState<{ total: number; counts: Record<string, number | null> } | null>(null)

  const [searchField, setSearchField] = useState<SearchField>("buyer")
  const [searchText, setSearchText] = useState("")
  const [appliedSearch, setAppliedSearch] = useState<{ field: SearchField; text: string }>({ field: "buyer", text: "" })
  const [status, setStatus] = useState("all")
  const [dateField, setDateField] = useState<"created_at" | "updated_at">("created_at")
  const [dateFrom, setDateFrom] = useState("")
  const [dateTo, setDateTo] = useState("")
  const [page, setPage] = useState(1)
  const [perPage, setPerPage] = useState(25)
  const [viewRecord, setViewRecord] = useState<SplitCommissionRecord | null>(null)
  const seqRef = useRef(0)

  const fieldSpec = SEARCH_FIELDS.find((f) => f.value === searchField)!

  // Apply the search box after a short pause (numbers only for ID fields)
  useEffect(() => {
    const text = searchText.trim()
    if (fieldSpec.numeric && text && !/^\d+$/.test(text)) return
    if (!fieldSpec.numeric && text.length === 1) return
    const t = setTimeout(() => setAppliedSearch({ field: searchField, text }), 450)
    return () => clearTimeout(t)
  }, [searchText, searchField, fieldSpec.numeric])

  useEffect(() => {
    setPage(1)
  }, [appliedSearch, status, dateField, dateFrom, dateTo, perPage])

  const query = useMemo(() => {
    const p = new URLSearchParams({ page: String(page), per_page: String(perPage) })
    if (appliedSearch.text) p.set(appliedSearch.field, appliedSearch.text)
    if (status !== "all") p.set("status", status)
    if (dateFrom) p.set("date_from", dateFrom)
    if (dateTo) p.set("date_to", dateTo)
    if (dateFrom || dateTo) p.set("date_field", dateField)
    return p.toString()
  }, [appliedSearch, status, dateField, dateFrom, dateTo, page, perPage])

  const load = useCallback(async () => {
    const seq = ++seqRef.current
    setLoading(true)
    setError(null)
    try {
      const res = await fetch(`/api/lrapp/split-commissions?${query}`, { headers: await authHeaders(), cache: "no-store" })
      const data = await res.json().catch(() => ({}))
      if (seq !== seqRef.current) return
      if (!res.ok || !data.success) throw new Error(data?.message || `Failed to load split commissions (${res.status})`)
      setRecords(Array.isArray(data.records) ? data.records : [])
      setPagination(data.pagination)
    } catch (err: any) {
      if (seq !== seqRef.current) return
      setRecords([])
      setError(err?.message || "Failed to load split commissions")
    } finally {
      if (seq === seqRef.current) setLoading(false)
    }
  }, [query])

  const loadCounts = useCallback(async () => {
    try {
      const res = await fetch(`/api/lrapp/split-commissions?mode=counts`, { headers: await authHeaders(), cache: "no-store" })
      const data = await res.json().catch(() => ({}))
      if (res.ok && data.success) setCounts({ total: data.total, counts: data.counts })
    } catch {
      // totals are optional
    }
  }, [])

  useEffect(() => {
    load()
  }, [load])

  useEffect(() => {
    loadCounts()
  }, [loadCounts])

  const hasFilters = Boolean(appliedSearch.text || searchText || status !== "all" || dateFrom || dateTo)
  const clearFilters = () => {
    setSearchText("")
    setAppliedSearch({ field: searchField, text: "" })
    setStatus("all")
    setDateFrom("")
    setDateTo("")
  }

  const showFor = (field: SearchField, value: string | number | null | undefined) => {
    if (value === null || value === undefined || value === "") return
    setViewRecord(null)
    setStatus("all")
    setDateFrom("")
    setDateTo("")
    setSearchField(field)
    setSearchText(String(value))
    setAppliedSearch({ field, text: String(value) })
  }

  const from = pagination.total === 0 ? 0 : (pagination.current_page - 1) * pagination.per_page + 1
  const to = Math.min(pagination.total, pagination.current_page * pagination.per_page)

  const statCards: { key: string; label: string; value: number | null | undefined; cls: string }[] = [
    { key: "all", label: "All records", value: counts?.total, cls: "text-[#001f3f]" },
    { key: "Forwarded", label: "Forwarded", value: counts?.counts?.Forwarded, cls: "text-sky-700" },
    { key: "Filed", label: "Filed", value: counts?.counts?.Filed, cls: "text-emerald-700" },
    { key: "Not updated", label: "Not updated", value: counts?.counts?.["Not updated"], cls: "text-amber-700" },
  ]

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="flex items-start gap-3">
          <div className="rounded-xl bg-[#001f3f] p-2.5 text-white shadow-sm">
            <Split className="h-6 w-6" />
          </div>
          <div>
            <h1 className="text-2xl font-bold text-[#001f3f]">Split Commissions</h1>
            <p className="text-sm text-slate-500">
              Split commission records from LR App, newest first, with the linked sale, agent and handler.
            </p>
          </div>
        </div>
        <Button
          variant="outline"
          className="bg-white"
          onClick={() => {
            load()
            loadCounts()
          }}
          disabled={loading}
        >
          <RefreshCw className={`mr-1.5 h-4 w-4 ${loading ? "animate-spin" : ""}`} />
          Refresh
        </Button>
      </div>

      {/* Totals (click to filter) */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {statCards.map((c) => (
          <button
            key={c.key}
            type="button"
            onClick={() => setStatus(c.key)}
            className={`rounded-xl border bg-white p-4 text-left shadow-sm transition-colors hover:bg-slate-50 ${
              status === c.key ? "border-[#001f3f] ring-1 ring-[#001f3f]" : "border-slate-200"
            }`}
          >
            <div className="text-xs font-semibold uppercase tracking-wide text-slate-500">{c.label}</div>
            <div className={`mt-1 text-2xl font-extrabold ${c.cls}`}>
              {c.value === undefined || c.value === null ? (
                <span className="text-slate-300">…</span>
              ) : (
                c.value.toLocaleString()
              )}
            </div>
          </button>
        ))}
      </div>

      {/* Filters */}
      <div className="rounded-xl border bg-white p-4 shadow-sm">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center">
          <div className="flex flex-1 min-w-[16rem] gap-2">
            <Select
              value={searchField}
              onValueChange={(v) => {
                setSearchField(v as SearchField)
                setSearchText("")
                setAppliedSearch({ field: v as SearchField, text: "" })
              }}
            >
              <SelectTrigger className="w-[9.5rem] bg-white">
                <SelectValue placeholder="Search by" />
              </SelectTrigger>
              <SelectContent className="bg-white">
                {SEARCH_FIELDS.map((f) => (
                  <SelectItem key={f.value} value={f.value}>
                    {f.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <div className="relative flex-1">
              <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <Input
                value={searchText}
                onChange={(e) => setSearchText(fieldSpec.numeric ? e.target.value.replace(/\D/g, "") : e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") setAppliedSearch({ field: searchField, text: searchText.trim() })
                }}
                inputMode={fieldSpec.numeric ? "numeric" : "text"}
                placeholder={fieldSpec.placeholder}
                className="bg-white pl-9"
              />
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Select value={status} onValueChange={setStatus}>
              <SelectTrigger className="w-[10rem] bg-white">
                <SelectValue placeholder="Status" />
              </SelectTrigger>
              <SelectContent className="bg-white">
                <SelectItem value="all">All statuses</SelectItem>
                {STATUSES.map((s) => (
                  <SelectItem key={s} value={s}>
                    {s}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={dateField} onValueChange={(v) => setDateField(v as "created_at" | "updated_at")}>
              <SelectTrigger className="w-[8.5rem] bg-white">
                <SelectValue placeholder="Date" />
              </SelectTrigger>
              <SelectContent className="bg-white">
                <SelectItem value="created_at">Created</SelectItem>
                <SelectItem value="updated_at">Last updated</SelectItem>
              </SelectContent>
            </Select>
            <Input
              type="date"
              value={dateFrom}
              max={dateTo || undefined}
              onChange={(e) => setDateFrom(e.target.value)}
              className="w-[9.5rem] bg-white"
              aria-label="From date"
              title="From date"
            />
            <span className="text-xs text-slate-400">to</span>
            <Input
              type="date"
              value={dateTo}
              min={dateFrom || undefined}
              onChange={(e) => setDateTo(e.target.value)}
              className="w-[9.5rem] bg-white"
              aria-label="To date"
              title="To date"
            />
            {hasFilters && (
              <Button variant="ghost" size="sm" onClick={clearFilters}>
                <X className="mr-1 h-4 w-4" />
                Clear
              </Button>
            )}
          </div>
        </div>
      </div>

      {/* Records */}
      <div className="overflow-hidden rounded-xl border bg-white shadow-sm">
        {error && (
          <div className="flex items-start gap-2 border-b border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="flex-1">{error}</div>
            <Button size="sm" variant="outline" className="h-7 bg-white" onClick={load}>
              Try again
            </Button>
          </div>
        )}
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-[#001f3f] text-white">
                <th className="px-3 py-2.5 text-left font-semibold">Record</th>
                <th className="px-3 py-2.5 text-left font-semibold">Buyer &amp; Sale</th>
                <th className="px-3 py-2.5 text-left font-semibold">Project</th>
                <th className="px-3 py-2.5 text-left font-semibold">Agent</th>
                <th className="px-3 py-2.5 text-right font-semibold">TCP</th>
                <th className="px-3 py-2.5 text-left font-semibold">Reserved</th>
                <th className="px-3 py-2.5 text-left font-semibold">Handler</th>
                <th className="px-3 py-2.5 text-left font-semibold">Created / Updated</th>
                <th className="px-3 py-2.5 text-right font-semibold">File</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading && records.length === 0 ? (
                <tr>
                  <td colSpan={9} className="px-4 py-14 text-center text-slate-500">
                    <Loader2 className="mx-auto mb-2 h-6 w-6 animate-spin text-[#001f3f]" />
                    Loading split commissions from LR App…
                  </td>
                </tr>
              ) : records.length === 0 ? (
                <tr>
                  <td colSpan={9} className="px-4 py-14 text-center text-slate-500">
                    {error ? "Nothing to show." : hasFilters ? "No split commissions match these filters." : "No split commissions yet."}
                  </td>
                </tr>
              ) : (
                records.map((rec) => {
                  const updated = rec.updated_at && rec.updated_at !== rec.created_at
                  return (
                    <tr
                      key={rec.id}
                      className={`cursor-pointer hover:bg-slate-50 ${loading ? "opacity-60" : ""}`}
                      onClick={() => setViewRecord(rec)}
                    >
                      <td className="px-3 py-3 align-top whitespace-nowrap">
                        <div className="font-bold text-[#001f3f]">#{rec.id}</div>
                        <div className="mt-1">
                          <StatusBadge status={rec.status} />
                        </div>
                        {rec.history?.length > 0 && (
                          <div className="mt-1 flex items-center gap-1 text-[10px] text-slate-500">
                            <History className="h-3 w-3" />
                            {rec.history.length} change{rec.history.length === 1 ? "" : "s"}
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-3 align-top">
                        <div className="font-semibold text-slate-900">{rec.sale?.buyer || "—"}</div>
                        <div className="text-xs text-slate-500">
                          Sale #{rec.sale?.id ?? "—"}
                          {rec.sale?.status ? ` · ${rec.sale.status}` : ""}
                        </div>
                      </td>
                      <td className="px-3 py-3 align-top">
                        <div className="text-slate-800">{rec.sale?.project || "—"}</div>
                        <div className="text-xs text-slate-500">{rec.sale?.developer || ""}</div>
                      </td>
                      <td className="px-3 py-3 align-top">
                        <div className="text-slate-800">{rec.sale?.agent?.name || "—"}</div>
                        {rec.sale?.agent?.agentid != null && (
                          <div className="text-xs text-slate-500">ID {rec.sale.agent.agentid}</div>
                        )}
                      </td>
                      <td className="px-3 py-3 align-top text-right font-semibold text-[#001f3f] whitespace-nowrap">
                        {peso(rec.sale?.total_contract_price)}
                      </td>
                      <td className="px-3 py-3 align-top text-xs text-slate-700 whitespace-nowrap">
                        {formatPlainDate(rec.sale?.reservation_date)}
                      </td>
                      <td className="px-3 py-3 align-top">
                        <div className="text-xs font-medium text-slate-800">{rec.handler?.name || "—"}</div>
                        {rec.handler?.email && <div className="text-[11px] text-slate-500">{rec.handler.email}</div>}
                      </td>
                      <td className="px-3 py-3 align-top text-xs text-slate-700 whitespace-nowrap">
                        <div>{formatLrTimestamp(rec.created_at)}</div>
                        {updated && <div className="text-slate-500">Updated {formatLrTimestamp(rec.updated_at)}</div>}
                      </td>
                      <td className="px-3 py-3 align-top text-right whitespace-nowrap">
                        <div className="flex items-center justify-end gap-1">
                          {rec.file_url ? (
                            <a
                              href={fileHref(rec.file_url)}
                              target="_blank"
                              rel="noopener noreferrer"
                              onClick={(e) => e.stopPropagation()}
                              className="inline-flex items-center gap-1 rounded-md border border-indigo-300 bg-white px-2 py-1 text-xs font-medium text-indigo-700 hover:bg-indigo-50"
                              title="Open the uploaded document"
                            >
                              <FileText className="h-3.5 w-3.5" />
                              File
                            </a>
                          ) : (
                            <span className="text-xs text-slate-400">No file</span>
                          )}
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-7 px-2"
                            onClick={(e) => {
                              e.stopPropagation()
                              setViewRecord(rec)
                            }}
                            title="Details"
                          >
                            <Eye className="h-4 w-4" />
                          </Button>
                        </div>
                      </td>
                    </tr>
                  )
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination */}
        <div className="flex flex-col gap-2 border-t px-4 py-3 text-sm text-slate-600 sm:flex-row sm:items-center sm:justify-between">
          <div>
            {pagination.total > 0
              ? `Showing ${from.toLocaleString()}–${to.toLocaleString()} of ${pagination.total.toLocaleString()}`
              : "No records"}
          </div>
          <div className="flex items-center gap-2">
            <Select value={String(perPage)} onValueChange={(v) => setPerPage(Number(v))}>
              <SelectTrigger className="h-8 w-[7.5rem] bg-white">
                <SelectValue placeholder="Per page" />
              </SelectTrigger>
              <SelectContent className="bg-white">
                <SelectItem value="25">25 per page</SelectItem>
                <SelectItem value="50">50 per page</SelectItem>
              </SelectContent>
            </Select>
            <Button
              size="sm"
              variant="outline"
              className="h-8 px-2"
              disabled={loading || pagination.current_page <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              title="Previous page"
            >
              <ChevronLeft className="h-4 w-4" />
            </Button>
            <span className="whitespace-nowrap">
              Page {pagination.current_page.toLocaleString()} of {Math.max(1, pagination.last_page).toLocaleString()}
            </span>
            <Button
              size="sm"
              variant="outline"
              className="h-8 px-2"
              disabled={loading || pagination.current_page >= pagination.last_page}
              onClick={() => setPage((p) => p + 1)}
              title="Next page"
            >
              <ChevronRight className="h-4 w-4" />
            </Button>
          </div>
        </div>
      </div>

      {/* Details */}
      <Dialog open={Boolean(viewRecord)} onOpenChange={(open) => !open && setViewRecord(null)}>
        <DialogContent className="max-w-2xl grid-cols-1 max-h-[90vh] overflow-y-auto">
          {viewRecord && (
            <>
              <DialogHeader>
                <DialogTitle className="flex flex-wrap items-center gap-2 text-[#001f3f]">
                  Split Commission #{viewRecord.id}
                  <StatusBadge status={viewRecord.status} />
                </DialogTitle>
              </DialogHeader>
              <div className="min-w-0 space-y-4 text-sm">
                <div className="grid grid-cols-1 gap-x-6 gap-y-2 rounded-lg border bg-slate-50 p-3 sm:grid-cols-2">
                  <Detail label="Buyer" value={viewRecord.sale?.buyer} />
                  <Detail label="LR Sale" value={viewRecord.sale?.id != null ? `#${viewRecord.sale.id}` : null} />
                  <Detail label="Agent" value={viewRecord.sale?.agent?.name} />
                  <Detail label="Agent ID" value={viewRecord.sale?.agent?.agentid} />
                  <Detail label="Project" value={viewRecord.sale?.project} />
                  <Detail label="Developer" value={viewRecord.sale?.developer} />
                  <Detail label="Total contract price" value={peso(viewRecord.sale?.total_contract_price)} />
                  <Detail label="Reservation date" value={formatPlainDate(viewRecord.sale?.reservation_date)} />
                  <Detail label="Sale status" value={viewRecord.sale?.status} />
                  <Detail
                    label="Handler"
                    value={
                      viewRecord.handler?.name
                        ? `${viewRecord.handler.name}${viewRecord.handler.email ? ` (${viewRecord.handler.email})` : ""}`
                        : null
                    }
                  />
                  <Detail label="Created" value={formatLrTimestamp(viewRecord.created_at)} />
                  <Detail label="Last updated" value={formatLrTimestamp(viewRecord.updated_at)} />
                </div>

                <div>
                  <div className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-slate-500">
                    <History className="h-3.5 w-3.5" />
                    Status history
                  </div>
                  <ol className="space-y-1.5 border-l-2 border-slate-200 pl-3">
                    {statusSteps(viewRecord).map((step, i) => (
                      <li key={i} className="text-xs text-slate-700">
                        <StatusBadge status={step.status} />{" "}
                        <span className="text-slate-500">
                          set {formatLrTimestamp(step.at)}
                          {step.current ? " (current)" : ""}
                        </span>
                      </li>
                    ))}
                  </ol>
                  {!viewRecord.history?.length && (
                    <p className="mt-1 text-xs text-slate-500">No status changes since it was created.</p>
                  )}
                </div>

                <div>
                  <div className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-slate-500">Document</div>
                  {viewRecord.file_url ? (
                    <div className="space-y-2">
                      {isImage(viewRecord.file_url) && (
                        <a href={fileHref(viewRecord.file_url)} target="_blank" rel="noopener noreferrer">
                          <img
                            src={fileHref(viewRecord.file_url)}
                            alt={`Split commission #${viewRecord.id} document`}
                            className="max-h-72 w-auto rounded-md border bg-white object-contain"
                          />
                        </a>
                      )}
                      <a
                        href={fileHref(viewRecord.file_url)}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-xs font-medium text-indigo-700 hover:underline break-all"
                      >
                        <ExternalLink className="h-3.5 w-3.5 shrink-0" />
                        Open document
                      </a>
                    </div>
                  ) : (
                    <p className="text-xs text-slate-500">No document uploaded.</p>
                  )}
                </div>

                <div className="flex flex-wrap gap-2 border-t pt-3">
                  {viewRecord.sale?.agent?.agentid != null && (
                    <Button size="sm" variant="outline" onClick={() => showFor("agentid", viewRecord.sale?.agent?.agentid)}>
                      All records for this agent
                    </Button>
                  )}
                  {viewRecord.sale?.buyer && (
                    <Button size="sm" variant="outline" onClick={() => showFor("buyer", viewRecord.sale?.buyer)}>
                      All records for this buyer
                    </Button>
                  )}
                  {viewRecord.sale?.id != null && (
                    <Button size="sm" variant="outline" onClick={() => showFor("sale_id", viewRecord.sale?.id)}>
                      All records for this sale
                    </Button>
                  )}
                </div>
              </div>
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}

function Detail({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <div className="text-[11px] font-medium uppercase tracking-wide text-slate-500">{label}</div>
      <div className="break-words text-slate-900">{value === null || value === undefined || value === "" ? "—" : value}</div>
    </div>
  )
}
