"use client"

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { supabase } from "@/lib/supabase/client"
import { useAuth } from "@/contexts/auth-context"
import type { CollectorTransaction } from "@/types/collector"
import {
  COLLECTOR_DOC_CATEGORIES,
  COLLECTOR_UPLOAD_FILES_TABLE,
  COLLECTOR_UPLOAD_FILE_COLUMNS,
  COLLECTOR_UPLOADS_SQL_SCRIPT,
  fileKeyFacts,
  formatPeso,
  getCategoryInfo,
  isStuckReading,
  suggestGroups,
  type CollectorUploadFile,
  type GroupSuggestion,
} from "@/lib/collector-uploads"
import { readCollectorUpload } from "@/lib/collector-uploads-client"
import { MAX_AI_ATTEMPTS } from "@/lib/reader-review"
import {
  CategoryBadge,
  CollectorFileDetailDialog,
  FileThumb,
  GroupFilesDialog,
  ReadStatusChip,
  manilaTime,
  type StaffRole,
} from "@/components/collector-upload-dialogs"
import { SetupScriptBanner } from "@/components/reader-review"
import { Card, CardContent } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Badge } from "@/components/ui/badge"
import { Checkbox } from "@/components/ui/checkbox"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import {
  Calendar,
  ChevronLeft,
  ChevronRight,
  Inbox,
  Layers,
  Link2,
  Loader2,
  RefreshCw,
  Search,
  Sparkles,
  X,
} from "lucide-react"
import { toast } from "sonner"

// ---------------------------------------------------------------------------
// Dates (Philippine calendar days)
// ---------------------------------------------------------------------------

export function manilaTodayIso(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Manila", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date())
}

function shiftIsoDay(iso: string, delta: number): string {
  const [y, m, d] = iso.split("-").map(Number)
  const date = new Date(Date.UTC(y, (m || 1) - 1, (d || 1) + delta))
  return date.toISOString().slice(0, 10)
}

function dayLabel(iso: string | null): string {
  if (!iso) return "No date"
  const [y, m, d] = iso.split("-").map(Number)
  const date = new Date(Date.UTC(y, (m || 1) - 1, d || 1, 12))
  const label = date.toLocaleDateString("en-PH", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric", year: "numeric" })
  const today = manilaTodayIso()
  if (iso === today) return `Today · ${label}`
  if (iso === shiftIsoDay(today, -1)) return `Yesterday · ${label}`
  return label
}

// ---------------------------------------------------------------------------
// Pending count for the Cheque Verification toggle
// ---------------------------------------------------------------------------

function isMissingTableError(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false
  return (
    error.code === "42P01" ||
    error.code === "PGRST205" ||
    (/collector_upload_files/.test(error.message || "") && /exist|schema cache/i.test(error.message || ""))
  )
}

/** Files waiting to be grouped (null while loading; `ready` false until scripts/49 is run). */
export function useCollectorUploadsPendingCount(role: StaffRole, assignedArea: string | null | undefined) {
  const [count, setCount] = useState<number | null>(null)
  const [ready, setReady] = useState<boolean | null>(null)

  const load = useCallback(async () => {
    let q = supabase
      .from(COLLECTOR_UPLOAD_FILES_TABLE)
      .select("id", { count: "exact", head: true })
      .eq("is_deleted", false)
      .is("group_id", null)
    if (role !== "super_admin" && assignedArea) q = q.eq("assigned_area", assignedArea)
    const { count: c, error } = await q
    if (error) {
      if (isMissingTableError(error)) setReady(false)
      return
    }
    setReady(true)
    setCount(c || 0)
  }, [role, assignedArea])

  useEffect(() => {
    load()
    let timer: ReturnType<typeof setTimeout> | null = null
    const channel = supabase
      .channel("cheque-verification-collector-uploads-count")
      .on("postgres_changes", { event: "*", schema: "public", table: COLLECTOR_UPLOAD_FILES_TABLE }, () => {
        if (timer) clearTimeout(timer)
        timer = setTimeout(load, 800)
      })
      .subscribe()
    return () => {
      if (timer) clearTimeout(timer)
      supabase.removeChannel(channel)
    }
  }, [load])

  return { count, ready, reload: load }
}

// ---------------------------------------------------------------------------
// Sorter
// ---------------------------------------------------------------------------

type ListMode = "pending" | "day"
type ShowFilter = "pending" | "grouped" | "all"
type CategoryFilter = "all" | "unsorted" | "problems" | string

interface CollectorOption {
  auth_user_id: string
  full_name: string
  assigned_area: string | null
}

interface BatchGroup {
  batchId: string
  developerName: string | null
  collectorName: string | null
  area: string | null
  files: CollectorUploadFile[]
}

interface DayGroup {
  day: string | null
  batches: BatchGroup[]
  fileCount: number
  pendingCount: number
}

const FETCH_CHUNK = 1000
const MAX_FILES = 5000
const SUGGESTIONS_SHOWN = 6

interface CollectorUploadsSorterProps {
  role: StaffRole
  /** Changes when the page's Refresh button is clicked */
  refreshKey?: number
  /** Opens a Cheque Verification record in the page's Review screen */
  onOpenRecord: (record: CollectorTransaction) => void
  /** A record was created or changed (refresh the page's lists and counts) */
  onRecordsChanged: () => void
}

function matchesSearch(file: CollectorUploadFile, q: string): boolean {
  if (!q) return true
  const hay = [
    file.developer_name,
    file.collector_name,
    file.file_name,
    file.reference_number,
    file.invoice_number,
    file.voucher_number,
    file.check_number,
    file.check_bank,
    file.deposit_bank,
    file.deposit_reference,
    file.payor_name,
    file.buyer_name,
    file.project_name,
    file.ai_summary,
    ...(file.related_numbers || []).map((r) => r.value),
    file.amount !== null ? String(file.amount) : null,
    file.check_amount !== null ? String(file.check_amount) : null,
    file.deposit_amount !== null ? String(file.deposit_amount) : null,
    file.gross_amount !== null ? String(file.gross_amount) : null,
    file.net_amount !== null ? String(file.net_amount) : null,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase()
  return q
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((term) => hay.includes(term.replace(/,/g, "")))
}

export function CollectorUploadsSorter({ role, refreshKey = 0, onOpenRecord, onRecordsChanged }: CollectorUploadsSorterProps) {
  const { profile } = useAuth()

  const [schema, setSchema] = useState<"unknown" | "ready" | "missing">("unknown")
  const [mode, setMode] = useState<ListMode>("pending")
  const [day, setDay] = useState(manilaTodayIso())
  const [show, setShow] = useState<ShowFilter>("all")
  const [searchInput, setSearchInput] = useState("")
  const [search, setSearch] = useState("")
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>("all")
  const [collectorFilter, setCollectorFilter] = useState("all")
  const [areaFilter, setAreaFilter] = useState("all")
  const [collectors, setCollectors] = useState<CollectorOption[]>([])

  const [files, setFiles] = useState<CollectorUploadFile[]>([])
  const [truncated, setTruncated] = useState(false)
  const [loading, setLoading] = useState(true)
  const [batchNotes, setBatchNotes] = useState<Record<string, string>>({})

  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [detailId, setDetailId] = useState<string | null>(null)
  const [groupFiles, setGroupFiles] = useState<CollectorUploadFile[] | null>(null)
  const [readingIds, setReadingIds] = useState<Set<string>>(new Set())
  const [bulkReading, setBulkReading] = useState<{ done: number; total: number } | null>(null)
  const [showAllSuggestions, setShowAllSuggestions] = useState(false)
  const [dismissed, setDismissed] = useState<Set<string>>(new Set())

  const scopedArea = role !== "super_admin" ? profile?.assigned_area || null : null

  useEffect(() => {
    const t = setTimeout(() => setSearch(searchInput.trim()), 250)
    return () => clearTimeout(t)
  }, [searchInput])

  // Collectors for the filter
  useEffect(() => {
    const load = async () => {
      let q = supabase
        .from("user_profiles")
        .select("auth_user_id, full_name, email, assigned_area")
        .eq("role", "collector")
        .order("full_name", { ascending: true })
      if (scopedArea) q = q.eq("assigned_area", scopedArea)
      const { data } = await q
      setCollectors(
        ((data || []) as any[])
          .filter((u) => u.auth_user_id)
          .map((u) => ({ auth_user_id: u.auth_user_id, full_name: u.full_name || u.email || "Collector", assigned_area: u.assigned_area || null }))
      )
    }
    load().catch(() => {})
  }, [scopedArea])

  const areas = useMemo(
    () => Array.from(new Set(collectors.map((c) => c.assigned_area).filter(Boolean) as string[])).sort(),
    [collectors]
  )

  const fetchSeq = useRef(0)
  const fetchFiles = useCallback(async () => {
    const seq = ++fetchSeq.current
    setLoading(true)
    try {
      const build = () => {
        let q = supabase.from(COLLECTOR_UPLOAD_FILES_TABLE).select(COLLECTOR_UPLOAD_FILE_COLUMNS).eq("is_deleted", false)
        if (scopedArea) q = q.eq("assigned_area", scopedArea)
        else if (areaFilter !== "all") q = q.eq("assigned_area", areaFilter)
        if (mode === "pending") q = q.is("group_id", null)
        else {
          q = q.eq("batch_date", day)
          if (show === "pending") q = q.is("group_id", null)
          else if (show === "grouped") q = q.not("group_id", "is", null)
        }
        if (collectorFilter !== "all") q = q.eq("collector_uuid", collectorFilter)
        return q.order("batch_date", { ascending: false }).order("created_at", { ascending: true }).order("id", { ascending: true })
      }
      const all: CollectorUploadFile[] = []
      let more = false
      for (let from = 0; from < MAX_FILES; from += FETCH_CHUNK) {
        const { data, error } = await build().range(from, from + FETCH_CHUNK - 1)
        if (seq !== fetchSeq.current) return
        if (error) {
          if (isMissingTableError(error)) {
            setSchema("missing")
            setFiles([])
            return
          }
          throw error
        }
        const rows = (data || []) as unknown as CollectorUploadFile[]
        all.push(...rows)
        if (rows.length < FETCH_CHUNK) break
        if (from + FETCH_CHUNK >= MAX_FILES) more = true
      }
      setSchema("ready")
      setFiles(all)
      setTruncated(more)
      // Drop selections that are no longer pending / listed
      setSelected((prev) => {
        const pendingIds = new Set(all.filter((f) => !f.group_id).map((f) => f.id))
        const next = new Set(Array.from(prev).filter((id) => pendingIds.has(id)))
        return next.size === prev.size ? prev : next
      })

      const batchIds = Array.from(new Set(all.map((f) => f.batch_id))).slice(0, 300)
      if (batchIds.length > 0) {
        const { data: batches } = await supabase.from("collector_upload_batches").select("id, note").in("id", batchIds)
        if (seq !== fetchSeq.current) return
        const notes: Record<string, string> = {}
        for (const b of (batches || []) as Array<{ id: string; note: string | null }>) if (b.note?.trim()) notes[b.id] = b.note.trim()
        setBatchNotes(notes)
      }
    } catch (err: any) {
      if (seq !== fetchSeq.current) return
      console.error("Failed to load collector uploads:", err)
      toast.error(err?.message || "Failed to load collector uploads")
    } finally {
      if (seq === fetchSeq.current) setLoading(false)
    }
  }, [scopedArea, areaFilter, mode, day, show, collectorFilter])

  useEffect(() => {
    fetchFiles()
  }, [fetchFiles, refreshKey])

  // Live: new uploads, AI readings and groupings by others
  useEffect(() => {
    if (schema !== "ready") return
    let timer: ReturnType<typeof setTimeout> | null = null
    const channel = supabase
      .channel("cheque-verification-collector-uploads-live")
      .on("postgres_changes", { event: "*", schema: "public", table: COLLECTOR_UPLOAD_FILES_TABLE }, () => {
        if (timer) clearTimeout(timer)
        timer = setTimeout(() => fetchFiles(), 700)
      })
      .subscribe()
    return () => {
      if (timer) clearTimeout(timer)
      supabase.removeChannel(channel)
    }
  }, [schema, fetchFiles])

  const updateFile = useCallback((file: CollectorUploadFile) => {
    setFiles((prev) => prev.map((f) => (f.id === file.id ? { ...f, ...file } : f)))
  }, [])

  // ---- filtering and grouping -------------------------------------------------

  const visible = useMemo(() => {
    return files.filter((f) => {
      if (!matchesSearch(f, search)) return false
      if (categoryFilter === "all") return true
      if (categoryFilter === "unsorted") return !getCategoryInfo(f.doc_category)?.txColumn
      if (categoryFilter === "problems") return f.status === "unreadable" || f.status === "failed"
      return f.doc_category === categoryFilter
    })
  }, [files, search, categoryFilter])

  const categoryCounts = useMemo(() => {
    const counts: Record<string, number> = { unsorted: 0, problems: 0 }
    for (const f of files) {
      if (f.doc_category) counts[f.doc_category] = (counts[f.doc_category] || 0) + 1
      if (!getCategoryInfo(f.doc_category)?.txColumn) counts.unsorted++
      if (f.status === "unreadable" || f.status === "failed") counts.problems++
    }
    return counts
  }, [files])

  const dayGroups = useMemo<DayGroup[]>(() => {
    const byDay = new Map<string, Map<string, BatchGroup>>()
    for (const f of visible) {
      const dayKey = f.batch_date || ""
      if (!byDay.has(dayKey)) byDay.set(dayKey, new Map())
      const batches = byDay.get(dayKey)!
      if (!batches.has(f.batch_id)) {
        batches.set(f.batch_id, {
          batchId: f.batch_id,
          developerName: f.developer_name,
          collectorName: f.collector_name,
          area: f.assigned_area,
          files: [],
        })
      }
      batches.get(f.batch_id)!.files.push(f)
    }
    return Array.from(byDay.entries())
      .sort(([a], [b]) => b.localeCompare(a))
      .map(([dayKey, batches]) => {
        const list = Array.from(batches.values()).sort(
          (a, b) => (a.developerName || "").localeCompare(b.developerName || "") || (a.collectorName || "").localeCompare(b.collectorName || "")
        )
        for (const b of list) {
          b.files.sort(
            (x, y) =>
              (getCategoryInfo(x.doc_category)?.order ?? 9) - (getCategoryInfo(y.doc_category)?.order ?? 9) ||
              x.created_at.localeCompare(y.created_at)
          )
        }
        const all = list.flatMap((b) => b.files)
        return { day: dayKey || null, batches: list, fileCount: all.length, pendingCount: all.filter((f) => !f.group_id).length }
      })
  }, [visible])

  const suggestions = useMemo(() => suggestGroups(files).filter((s) => !dismissed.has(s.id)), [files, dismissed])
  const fileById = useMemo(() => new Map(files.map((f) => [f.id, f])), [files])
  const selectedFiles = useMemo(() => files.filter((f) => selected.has(f.id)), [files, selected])
  const detailFile = detailId ? fileById.get(detailId) || null : null

  const waiting = useMemo(() => {
    const now = Date.now()
    return files.filter(
      (f) =>
        !readingIds.has(f.id) &&
        (isStuckReading(f, now) ||
          (f.status === "failed" && (f.ai_attempts || 0) < MAX_AI_ATTEMPTS))
    )
  }, [files, readingIds])

  // ---- actions ----------------------------------------------------------------

  const toggleSelect = (fileId: string, on?: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev)
      const want = on ?? !next.has(fileId)
      if (want) next.add(fileId)
      else next.delete(fileId)
      return next
    })
  }

  const selectBatchPending = (batch: BatchGroup) => {
    const pending = batch.files.filter((f) => !f.group_id).map((f) => f.id)
    const allOn = pending.every((id) => selected.has(id))
    setSelected((prev) => {
      const next = new Set(prev)
      for (const id of pending) {
        if (allOn) next.delete(id)
        else next.add(id)
      }
      return next
    })
  }

  const readOne = useCallback(
    async (file: CollectorUploadFile, quiet = false) => {
      setReadingIds((prev) => new Set(prev).add(file.id))
      try {
        const res = await readCollectorUpload(file, true)
        if (!quiet) {
          if (res.ok && res.status === "unreadable") toast.warning(`${file.file_name}: the AI could not read it clearly`)
          else if (res.ok) toast.success(`${file.file_name} read${res.category ? ` as ${getCategoryInfo(res.category)?.label}` : ""}`)
          else toast.error(res.error || "AI reading failed")
        }
        return res.ok
      } finally {
        setReadingIds((prev) => {
          const next = new Set(prev)
          next.delete(file.id)
          return next
        })
      }
    },
    []
  )

  const readWaiting = async () => {
    const queue = [...waiting]
    if (queue.length === 0) return
    setBulkReading({ done: 0, total: queue.length })
    let ok = 0
    let done = 0
    const worker = async () => {
      while (queue.length > 0) {
        const file = queue.shift()!
        if (await readOne(file, true)) ok++
        done++
        setBulkReading({ done, total: done + queue.length })
      }
    }
    await Promise.all([worker(), worker()])
    setBulkReading(null)
    toast.success(`Read ${ok} of ${done} file${done === 1 ? "" : "s"}`)
    fetchFiles()
  }

  const openGroup = (fileIds: string[]) => {
    const list = fileIds.map((id) => fileById.get(id)).filter((f): f is CollectorUploadFile => Boolean(f && !f.group_id))
    if (list.length === 0) {
      toast.error("Those files are no longer pending.")
      return
    }
    setGroupFiles(list)
  }

  const handleGrouped = (record: CollectorTransaction, fileIds: string[], groupMode: "new" | "existing") => {
    setGroupFiles(null)
    setSelected((prev) => {
      const next = new Set(prev)
      for (const id of fileIds) next.delete(id)
      return next
    })
    toast.success(
      groupMode === "new"
        ? `Grouped ${fileIds.length} file${fileIds.length === 1 ? "" : "s"} into a new record (${record.developer_name || "developer"})`
        : `Added ${fileIds.length} file${fileIds.length === 1 ? "" : "s"} to the record`,
      { action: { label: "Open record", onClick: () => onOpenRecord(record) }, duration: 8000 }
    )
    fetchFiles()
    onRecordsChanged()
  }

  const openRecordById = async (recordId: string) => {
    const { data, error } = await supabase.from("collector_transactions").select("*").eq("id", recordId).maybeSingle()
    if (error || !data) {
      toast.error("That record was not found (it may have been deleted).")
      return
    }
    setDetailId(null)
    onOpenRecord(data as CollectorTransaction)
  }

  // ---- render -------------------------------------------------------------------

  if (schema === "missing") {
    return (
      <SetupScriptBanner
        title="Collector Uploads needs a one-time database setup"
        script={COLLECTOR_UPLOADS_SQL_SCRIPT}
        detail="It creates the tables the Collector app uploads into."
      />
    )
  }

  const selectedCategories = Array.from(new Set(selectedFiles.map((f) => f.doc_category)))
  const selectedDevelopers = new Set(selectedFiles.map((f) => f.developer_tin_id || f.developer_name))

  return (
    <div className="space-y-4">
      {/* Controls */}
      <Card className="border-indigo-200 bg-indigo-50/30">
        <CardContent className="p-4 space-y-3">
          <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex rounded-lg border bg-white p-1 shadow-sm">
                <Button
                  type="button"
                  size="sm"
                  variant={mode === "pending" ? "default" : "ghost"}
                  className={mode === "pending" ? "bg-[#001f3f] text-white" : "text-slate-700"}
                  onClick={() => setMode("pending")}
                >
                  <Inbox className="h-4 w-4 mr-1.5" />
                  Pending for Grouping
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={mode === "day" ? "default" : "ghost"}
                  className={mode === "day" ? "bg-[#001f3f] text-white" : "text-slate-700"}
                  onClick={() => setMode("day")}
                >
                  <Calendar className="h-4 w-4 mr-1.5" />
                  Day by Day
                </Button>
              </div>

              {mode === "day" && (
                <>
                  <Button type="button" size="sm" variant="outline" className="bg-white" onClick={() => setDay((d) => shiftIsoDay(d, -1))}>
                    <ChevronLeft className="h-4 w-4 mr-1" /> Prev Day
                  </Button>
                  <div className="flex items-center gap-1.5 bg-white border rounded-md px-2.5 py-1">
                    <Calendar className="h-4 w-4 text-indigo-700" />
                    <input
                      type="date"
                      value={day}
                      onChange={(e) => e.target.value && setDay(e.target.value)}
                      className="text-xs font-semibold text-[#001f3f] outline-none bg-transparent"
                    />
                  </div>
                  <Button type="button" size="sm" variant="outline" className="bg-white" onClick={() => setDay((d) => shiftIsoDay(d, 1))}>
                    Next Day <ChevronRight className="h-4 w-4 ml-1" />
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={day === manilaTodayIso() ? "default" : "outline"}
                    className={day === manilaTodayIso() ? "bg-[#001f3f] text-white" : "bg-white"}
                    onClick={() => setDay(manilaTodayIso())}
                  >
                    Today
                  </Button>
                  <Select value={show} onValueChange={(v) => setShow(v as ShowFilter)}>
                    <SelectTrigger className="h-8 w-[130px] bg-white text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">All files</SelectItem>
                      <SelectItem value="pending">Pending only</SelectItem>
                      <SelectItem value="grouped">Grouped only</SelectItem>
                    </SelectContent>
                  </Select>
                </>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {(waiting.length > 0 || bulkReading) && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="bg-white border-sky-300 text-sky-800 hover:bg-sky-50"
                  disabled={Boolean(bulkReading)}
                  onClick={readWaiting}
                  title="Files the AI has not finished reading (stuck or failed)"
                >
                  {bulkReading ? <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5 mr-1.5" />}
                  {bulkReading ? `Reading ${bulkReading.done}/${bulkReading.total}` : `Read ${waiting.length} waiting file${waiting.length === 1 ? "" : "s"}`}
                </Button>
              )}
              <Button type="button" size="sm" variant="outline" className="bg-white" onClick={() => fetchFiles()} disabled={loading}>
                <RefreshCw className={`h-3.5 w-3.5 mr-1.5 ${loading ? "animate-spin" : ""}`} /> Refresh
              </Button>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
            <div className="relative lg:col-span-2">
              <Search className="h-4 w-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <Input
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder="Search developer, collector, invoice / voucher / check no., bank, amount..."
                className="pl-9 bg-white"
              />
            </div>
            <Select value={collectorFilter} onValueChange={setCollectorFilter}>
              <SelectTrigger className="bg-white">
                <SelectValue placeholder="All Collectors" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Collectors</SelectItem>
                {collectors.map((c) => (
                  <SelectItem key={c.auth_user_id} value={c.auth_user_id}>
                    {c.full_name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {role === "super_admin" ? (
              <Select value={areaFilter} onValueChange={setAreaFilter}>
                <SelectTrigger className="bg-white">
                  <SelectValue placeholder="All Areas" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All Areas</SelectItem>
                  {areas.map((a) => (
                    <SelectItem key={a} value={a}>
                      {a}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : (
              <div className="flex items-center px-3 rounded-md border bg-slate-50 text-xs text-slate-600">
                Area: <strong className="ml-1">{profile?.assigned_area || "All"}</strong>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <FilterChip active={categoryFilter === "all"} onClick={() => setCategoryFilter("all")} label={`All (${files.length})`} />
            {COLLECTOR_DOC_CATEGORIES.filter((c) => c.key !== "other").map((c) => (
              <FilterChip
                key={c.key}
                active={categoryFilter === c.key}
                onClick={() => setCategoryFilter(c.key)}
                label={`${c.label} (${categoryCounts[c.key] || 0})`}
              />
            ))}
            <FilterChip
              active={categoryFilter === "unsorted"}
              onClick={() => setCategoryFilter("unsorted")}
              label={`Other / not sorted (${categoryCounts.unsorted})`}
              tone="rose"
            />
            <FilterChip
              active={categoryFilter === "problems"}
              onClick={() => setCategoryFilter("problems")}
              label={`Unreadable / not read (${categoryCounts.problems})`}
              tone="amber"
            />
          </div>
        </CardContent>
      </Card>

      {/* Suggested groups */}
      {suggestions.length > 0 && (
        <Card className="border-indigo-200">
          <CardContent className="p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div>
                <div className="flex items-center gap-1.5 font-semibold text-[#001f3f]">
                  <Sparkles className="h-4 w-4 text-indigo-600" /> Looks connected ({suggestions.length})
                </div>
                <p className="text-xs text-slate-500">
                  Pending files of the same developer that share a check / invoice / voucher number or the same amount. Review before grouping.
                </p>
              </div>
            </div>
            <div className="space-y-2">
              {(showAllSuggestions ? suggestions : suggestions.slice(0, SUGGESTIONS_SHOWN)).map((s) => (
                <SuggestionRow
                  key={s.id}
                  suggestion={s}
                  fileById={fileById}
                  onReview={() => openGroup(s.fileIds)}
                  onSelect={() => setSelected(new Set(s.fileIds))}
                  onDismiss={() => setDismissed((prev) => new Set(prev).add(s.id))}
                  onOpenFile={(id) => setDetailId(id)}
                />
              ))}
            </div>
            {suggestions.length > SUGGESTIONS_SHOWN && (
              <Button size="sm" variant="ghost" onClick={() => setShowAllSuggestions((v) => !v)}>
                {showAllSuggestions ? "Show fewer" : `Show all ${suggestions.length}`}
              </Button>
            )}
          </CardContent>
        </Card>
      )}

      {/* Day by day list */}
      {loading && files.length === 0 ? (
        <div className="flex items-center justify-center py-16 text-slate-500">
          <Loader2 className="h-6 w-6 animate-spin mr-2" /> Loading collector uploads...
        </div>
      ) : dayGroups.length === 0 ? (
        <Card>
          <CardContent className="py-14 text-center text-slate-500">
            <Inbox className="h-10 w-10 mx-auto text-slate-300 mb-2" />
            <p className="font-medium text-slate-700">
              {mode === "pending" ? "No files waiting to be grouped" : `No collector uploads on ${dayLabel(day)}`}
            </p>
            <p className="text-xs mt-1">
              {files.length > 0
                ? "Nothing matches your search or filter."
                : mode === "pending"
                  ? "New uploads from the Collector app appear here as soon as they are added."
                  : "Try another day, or switch to Pending for Grouping."}
            </p>
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-5">
          {truncated && (
            <p className="text-xs text-amber-700">Showing the first {MAX_FILES.toLocaleString()} files. Use the filters to narrow the list.</p>
          )}
          {dayGroups.map((group) => (
            <section key={group.day || "none"} className="space-y-2">
              <div className="flex flex-wrap items-baseline justify-between gap-2 border-b pb-1">
                <h3 className="font-bold text-[#001f3f]">{dayLabel(group.day)}</h3>
                <span className="text-xs text-slate-500">
                  {group.batches.length} developer bulk{group.batches.length === 1 ? "" : "s"} · {group.fileCount} file
                  {group.fileCount === 1 ? "" : "s"}
                  {group.pendingCount !== group.fileCount ? ` · ${group.pendingCount} pending` : ""}
                </span>
              </div>
              {group.batches.map((batch) => (
                <BatchCard
                  key={batch.batchId}
                  batch={batch}
                  note={batchNotes[batch.batchId]}
                  selected={selected}
                  readingIds={readingIds}
                  onToggle={toggleSelect}
                  onToggleAll={() => selectBatchPending(batch)}
                  onOpen={(id) => setDetailId(id)}
                />
              ))}
            </section>
          ))}
        </div>
      )}

      {/* Selection bar */}
      {selectedFiles.length > 0 && (
        <div className="sticky bottom-4 z-20">
          <div className="mx-auto flex max-w-4xl flex-wrap items-center gap-3 rounded-xl border border-indigo-300 bg-white px-4 py-3 shadow-lg">
            <div className="flex-1 min-w-[200px]">
              <div className="text-sm font-semibold text-[#001f3f]">
                {selectedFiles.length} file{selectedFiles.length === 1 ? "" : "s"} selected
              </div>
              <div className="flex flex-wrap gap-1 mt-1">
                {selectedCategories.map((c) => (
                  <CategoryBadge key={c || "none"} category={c} />
                ))}
                {selectedDevelopers.size > 1 && (
                  <Badge variant="outline" className="text-[10px] border-amber-300 bg-amber-50 text-amber-800">
                    {selectedDevelopers.size} different developers
                  </Badge>
                )}
              </div>
            </div>
            <Button variant="ghost" size="sm" onClick={() => setSelected(new Set())}>
              <X className="h-4 w-4 mr-1" /> Clear
            </Button>
            <Button className="bg-indigo-600 hover:bg-indigo-700 text-white" onClick={() => openGroup(selectedFiles.map((f) => f.id))}>
              <Layers className="h-4 w-4 mr-1.5" /> Group selected
            </Button>
          </div>
        </div>
      )}

      <CollectorFileDetailDialog
        file={detailFile}
        role={role}
        reading={Boolean(detailFile && readingIds.has(detailFile.id))}
        onClose={() => setDetailId(null)}
        onReadAgain={(f) => {
          readOne(f).then(() => fetchFiles())
        }}
        onFileChanged={updateFile}
        onRemoved={(id) => {
          setDetailId(null)
          setFiles((prev) => prev.filter((f) => f.id !== id))
          toggleSelect(id, false)
        }}
        onUngrouped={() => {
          setDetailId(null)
          fetchFiles()
          onRecordsChanged()
        }}
        onOpenRecord={openRecordById}
      />

      <GroupFilesDialog
        files={groupFiles}
        role={role}
        onClose={() => setGroupFiles(null)}
        onFileChanged={updateFile}
        onGrouped={handleGrouped}
      />
    </div>
  )
}

// ---------------------------------------------------------------------------
// Pieces
// ---------------------------------------------------------------------------

function FilterChip({
  active,
  onClick,
  label,
  tone = "slate",
}: {
  active: boolean
  onClick: () => void
  label: string
  tone?: "slate" | "rose" | "amber"
}) {
  const idle =
    tone === "rose"
      ? "border-rose-200 text-rose-800 hover:bg-rose-50"
      : tone === "amber"
        ? "border-amber-200 text-amber-800 hover:bg-amber-50"
        : "border-slate-200 text-slate-700 hover:bg-slate-50"
  return (
    <button
      type="button"
      onClick={onClick}
      className={`rounded-full border px-2.5 py-1 text-xs font-medium transition ${
        active ? "border-[#001f3f] bg-[#001f3f] text-white" : `bg-white ${idle}`
      }`}
    >
      {label}
    </button>
  )
}

function BatchCard({
  batch,
  note,
  selected,
  readingIds,
  onToggle,
  onToggleAll,
  onOpen,
}: {
  batch: BatchGroup
  note?: string
  selected: Set<string>
  readingIds: Set<string>
  onToggle: (fileId: string, on?: boolean) => void
  onToggleAll: () => void
  onOpen: (fileId: string) => void
}) {
  const pending = batch.files.filter((f) => !f.group_id)
  const allSelected = pending.length > 0 && pending.every((f) => selected.has(f.id))
  const times = batch.files.map((f) => f.created_at).sort()
  const first = manilaTime(times[0])
  const last = manilaTime(times[times.length - 1])
  const counts = new Map<string | null, number>()
  for (const f of batch.files) counts.set(f.doc_category, (counts.get(f.doc_category) || 0) + 1)

  return (
    <Card>
      <CardContent className="p-3 space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="font-semibold text-slate-900">{batch.developerName || "No developer"}</div>
            <div className="text-xs text-slate-500">
              {batch.collectorName || "Collector"}
              {batch.area ? ` · ${batch.area}` : ""} · {batch.files.length} file{batch.files.length === 1 ? "" : "s"}
              {first ? ` · ${first === last ? first : `${first} – ${last}`}` : ""}
              {pending.length !== batch.files.length ? ` · ${batch.files.length - pending.length} grouped` : ""}
            </div>
            {note && <div className="mt-1 text-xs italic text-slate-600">Note: {note}</div>}
          </div>
          <div className="flex flex-wrap items-center gap-1">
            {Array.from(counts.entries()).map(([cat, n]) => (
              <span key={cat || "none"} className="inline-flex items-center gap-1">
                <CategoryBadge category={cat} />
                <span className="text-[10px] text-slate-500 mr-1">×{n}</span>
              </span>
            ))}
            {pending.length > 0 && (
              <Button size="sm" variant="outline" className="h-7 text-xs ml-1" onClick={onToggleAll}>
                {allSelected ? "Unselect all" : `Select all ${pending.length}`}
              </Button>
            )}
          </div>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-6 gap-2">
          {batch.files.map((f) => (
            <FileTile
              key={f.id}
              file={f}
              selected={selected.has(f.id)}
              reading={readingIds.has(f.id)}
              onToggle={(on) => onToggle(f.id, on)}
              onOpen={() => onOpen(f.id)}
            />
          ))}
        </div>
      </CardContent>
    </Card>
  )
}

function FileTile({
  file,
  selected,
  reading,
  onToggle,
  onOpen,
}: {
  file: CollectorUploadFile
  selected: boolean
  reading: boolean
  onToggle: (on: boolean) => void
  onOpen: () => void
}) {
  const grouped = Boolean(file.group_id)
  const facts = fileKeyFacts(file)
  return (
    <div
      className={`relative overflow-hidden rounded-lg border bg-white transition ${
        selected ? "ring-2 ring-indigo-500 border-indigo-400" : grouped ? "opacity-75" : "hover:shadow-sm"
      }`}
    >
      <button type="button" onClick={onOpen} className="block w-full" title="Open the file">
        <FileThumb file={file} />
      </button>
      <div className="absolute left-1.5 top-1.5">
        {grouped ? (
          <span className="inline-flex items-center gap-1 rounded-full bg-teal-600 px-1.5 py-0.5 text-[10px] font-medium text-white shadow">
            <Link2 className="h-3 w-3" /> Grouped
          </span>
        ) : (
          <span className="flex h-6 w-6 items-center justify-center rounded bg-white/90 shadow">
            <Checkbox checked={selected} onCheckedChange={(v) => onToggle(Boolean(v))} aria-label={`Select ${file.file_name}`} />
          </span>
        )}
      </div>
      <div className="absolute right-1.5 top-1.5">
        <ReadStatusChip file={file} reading={reading} />
      </div>
      <button type="button" onClick={() => (grouped ? onOpen() : onToggle(!selected))} className="block w-full p-2 text-left space-y-1">
        <CategoryBadge category={file.doc_category} />
        <div className="text-[11px] leading-snug text-slate-800 min-h-[2.2em]">
          {facts.length > 0 ? facts.slice(0, 3).map((t) => <div key={t} className="truncate" title={t}>{t}</div>) : <span className="italic text-slate-400">
              {isStuckReading(file) ? "Waiting to be read" : file.status === "processing" || reading ? "Reading..." : "No details read"}
            </span>}
        </div>
        <div className="text-[10px] text-slate-400">
          {manilaTime(file.created_at)}
          {file.document_date ? ` · Doc ${file.document_date}` : ""}
        </div>
      </button>
    </div>
  )
}

function SuggestionRow({
  suggestion,
  fileById,
  onReview,
  onSelect,
  onDismiss,
  onOpenFile,
}: {
  suggestion: GroupSuggestion
  fileById: Map<string, CollectorUploadFile>
  onReview: () => void
  onSelect: () => void
  onDismiss: () => void
  onOpenFile: (id: string) => void
}) {
  const files = suggestion.fileIds.map((id) => fileById.get(id)).filter(Boolean) as CollectorUploadFile[]
  const total = files.find((f) => f.doc_category === "deposit_slip")?.deposit_amount ?? files.find((f) => f.doc_category === "cheque")?.check_amount ?? null
  return (
    <div className="flex flex-col lg:flex-row lg:items-center gap-2 rounded-lg border bg-white p-2.5">
      <div className="min-w-0 flex-1 space-y-1">
        <div className="text-sm font-semibold text-slate-900">
          {suggestion.developerName || "No developer"}
          {total !== null && <span className="ml-2 text-xs font-medium text-slate-500">{formatPeso(total)}</span>}
        </div>
        <div className="flex flex-wrap gap-1.5">
          {files.map((f) => (
            <button
              key={f.id}
              type="button"
              onClick={() => onOpenFile(f.id)}
              className="inline-flex items-center gap-1 rounded-md border bg-slate-50 px-1.5 py-0.5 text-[11px] hover:bg-slate-100"
              title="Open the file"
            >
              <CategoryBadge category={f.doc_category} />
              <span className="text-slate-700">{fileKeyFacts(f)[0] || f.file_name}</span>
            </button>
          ))}
        </div>
        <div className="text-[11px] text-indigo-800">{suggestion.reasons.join(" · ")}</div>
      </div>
      <div className="flex items-center gap-1.5 shrink-0">
        <Button size="sm" className="bg-indigo-600 hover:bg-indigo-700 text-white" onClick={onReview}>
          <Layers className="h-3.5 w-3.5 mr-1" /> Review &amp; group
        </Button>
        <Button size="sm" variant="outline" onClick={onSelect}>
          Select
        </Button>
        <Button size="sm" variant="ghost" className="px-2 text-slate-400" onClick={onDismiss} title="Hide this suggestion">
          <X className="h-4 w-4" />
        </Button>
      </div>
    </div>
  )
}
