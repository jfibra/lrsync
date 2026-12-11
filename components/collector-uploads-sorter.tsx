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
  FILE_SORT_OPTIONS,
  autoSortFiles,
  buildGroupDraft,
  checkGroupDraft,
  documentDateOf,
  explainGroup,
  fileKeyFacts,
  formatPeso,
  getCategoryInfo,
  invoiceNumberOf,
  isSortable,
  isStuckReading,
  matchHintsForSelection,
  suggestedCategory,
  parseMoney,
  primaryAmount,
  sortFiles,
  voucherNumberOf,
  type AutoGroupKind,
  type CollectorDocCategory,
  type CollectorUploadFile,
  type FileSortKey,
  type GroupCheck,
  type GroupDraft,
  type MatchConfidence,
  type MatchHint,
  type SortDirection,
} from "@/lib/collector-uploads"
import { groupFilesIntoRecord, readCollectorUpload } from "@/lib/collector-uploads-client"
import { MAX_AI_ATTEMPTS } from "@/lib/reader-review"
import {
  AttachmentPickerDialog,
  CategoryBadge,
  CollectorFileDetailDialog,
  FileThumb,
  GroupFilesDialog,
  ReadStatusChip,
  actorFromAuth,
  fileMatchesSearch,
  logUserFrom,
  manilaTime,
  saveFileCategory,
  type StaffRole,
} from "@/components/collector-upload-dialogs"
import { SetupScriptBanner } from "@/components/reader-review"
import { Card, CardContent } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Badge } from "@/components/ui/badge"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import {
  AlertTriangle,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  ArrowUpDown,
  Calendar,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Inbox,
  LayoutGrid,
  Layers,
  Link2,
  List as ListIcon,
  Loader2,
  Paperclip,
  RefreshCw,
  Search,
  Sparkles,
  Unlink,
  Wand2,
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

type ListMode = "auto" | "pending" | "day"
type Layout = "photos" | "list"
const VIEW_PREFS_KEY = "collector-uploads-view"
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

/** One Auto Sort group as the page keeps it (the user may change it before moving it). */
interface AutoGroupState {
  key: string
  fileIds: string[]
  kind: AutoGroupKind
  confidence: MatchConfidence
  reasons: string[]
  /** files were added / removed by hand */
  changed: boolean
}

interface AutoSortState {
  groups: AutoGroupState[]
  /** pending files when the sort ran (to tell about files that arrived later) */
  sortedIds: Set<string>
  /** the user changed the groups: keep them instead of re-sorting on every refresh */
  edited: boolean
}

/** A group as shown: its files and what they add up to. */
interface AutoGroupView extends AutoGroupState {
  index: number
  files: CollectorUploadFile[]
  developerName: string | null
  draft: GroupDraft
  warnings: GroupCheck[]
  /** can be moved without opening the review dialog */
  ready: boolean
}

function freshAutoSort(pending: CollectorUploadFile[]): AutoSortState {
  const result = autoSortFiles(pending)
  return {
    groups: result.groups.map((g) => ({
      key: g.key,
      fileIds: g.fileIds,
      kind: g.kind,
      confidence: g.confidence,
      reasons: g.reasons,
      changed: false,
    })),
    sortedIds: new Set(pending.map((f) => f.id)),
    edited: false,
  }
}

function kindOf(files: CollectorUploadFile[]): AutoGroupKind {
  const cats = new Set(files.map((f) => f.doc_category))
  const invoice = cats.has("invoice")
  const paid = cats.has("cheque") || cats.has("check_voucher") || cats.has("deposit_slip")
  return invoice && paid ? "matched" : invoice ? "no_payment" : "no_invoice"
}

function developerOf(f: CollectorUploadFile): string {
  return f.developer_tin_id || `name:${(f.developer_name || "").trim().toLowerCase()}`
}

interface CollectorUploadsSorterProps {
  role: StaffRole
  /** Changes when the page's Refresh button is clicked */
  refreshKey?: number
  /** Opens a Cheque Verification record in the page's Review screen */
  onOpenRecord: (record: CollectorTransaction) => void
  /** A record was created or changed (refresh the page's lists and counts) */
  onRecordsChanged: () => void
}

export function CollectorUploadsSorter({ role, refreshKey = 0, onOpenRecord, onRecordsChanged }: CollectorUploadsSorterProps) {
  const { profile, user } = useAuth()

  const [schema, setSchema] = useState<"unknown" | "ready" | "missing">("unknown")
  const [mode, setMode] = useState<ListMode>("auto")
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

  const [auto, setAuto] = useState<AutoSortState | null>(null)
  /** files picked into a group that the current filters do not list */
  const [extraFiles, setExtraFiles] = useState<Map<string, CollectorUploadFile>>(new Map())
  const [pickerFor, setPickerFor] = useState<string | null>(null)
  const [movingKey, setMovingKey] = useState<string | null>(null)
  const [confirmMove, setConfirmMove] = useState(false)
  const [bulkMove, setBulkMove] = useState<{ done: number; total: number } | null>(null)

  const [layout, setLayout] = useState<Layout>("photos")
  const [sortBy, setSortBy] = useState<FileSortKey>("type")
  const [sortDir, setSortDir] = useState<SortDirection>("asc")
  const [typeBusy, setTypeBusy] = useState<Set<string>>(new Set())

  // Photos / List and the sort are remembered on this computer
  useEffect(() => {
    try {
      const saved = JSON.parse(window.localStorage.getItem(VIEW_PREFS_KEY) || "{}")
      if (saved.layout === "photos" || saved.layout === "list") setLayout(saved.layout)
      if (FILE_SORT_OPTIONS.some((o) => o.key === saved.sortBy) && saved.sortBy !== "match") setSortBy(saved.sortBy)
      if (saved.sortDir === "asc" || saved.sortDir === "desc") setSortDir(saved.sortDir)
    } catch {
      // ignore
    }
  }, [])
  useEffect(() => {
    try {
      window.localStorage.setItem(VIEW_PREFS_KEY, JSON.stringify({ layout, sortBy, sortDir }))
    } catch {
      // ignore
    }
  }, [layout, sortBy, sortDir])

  /** Sort by a column; choosing the same column again flips the order. */
  const sortOn = (key: FileSortKey) => {
    if (key === sortBy) setSortDir((d) => (d === "asc" ? "desc" : "asc"))
    else {
      setSortBy(key)
      setSortDir(key === "amount" || key === "uploaded" || key === "date" ? "desc" : "asc")
    }
  }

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
        if (mode !== "day") q = q.is("group_id", null)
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
      if (!fileMatchesSearch(f, search)) return false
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

  const selectedFiles = useMemo(() => files.filter((f) => selected.has(f.id) && !f.group_id), [files, selected])


  const fileById = useMemo(() => {
    const map = new Map(extraFiles)
    for (const f of files) map.set(f.id, f)
    return map
  }, [files, extraFiles])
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

  // ---- Auto Sort ----------------------------------------------------------------

  const pendingFiles = useMemo(() => files.filter((f) => !f.group_id && !f.is_deleted), [files])

  // Sort again whenever the pending files change, unless the user changed the groups (then only drop
  // files that are no longer pending)
  useEffect(() => {
    if (mode !== "auto" || schema !== "ready") return
    setAuto((prev) => {
      if (!prev || !prev.edited) return freshAutoSort(pendingFiles)
      const alive = new Set([...pendingFiles.map((f) => f.id), ...extraFiles.keys()])
      const groups = prev.groups
        .map((g) => {
          const ids = g.fileIds.filter((id) => alive.has(id))
          return ids.length === g.fileIds.length ? g : { ...g, fileIds: ids, changed: true }
        })
        .filter((g) => g.fileIds.length > 0)
      return { ...prev, groups }
    })
    // extraFiles is only read for the ids still to keep
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingFiles, mode, schema])

  const autoViews = useMemo<AutoGroupView[]>(() => {
    if (!auto) return []
    return auto.groups
      .map((g) => {
        const groupFiles = g.fileIds.map((id) => fileById.get(id)).filter((f): f is CollectorUploadFile => Boolean(f && !f.group_id))
        const draft = buildGroupDraft(groupFiles)
        const warnings = checkGroupDraft(draft, groupFiles).filter((c) => c.level === "warn")
        const kind = g.changed ? kindOf(groupFiles) : g.kind
        const oneDeveloper = new Set(groupFiles.map(developerOf)).size === 1
        return {
          ...g,
          kind,
          reasons: g.changed ? explainGroup(groupFiles) : g.reasons,
          index: 0,
          files: groupFiles,
          developerName: groupFiles[0]?.developer_name || null,
          draft,
          warnings,
          ready:
            kind === "matched" &&
            (g.changed || g.confidence !== "low") &&
            oneDeveloper &&
            groupFiles.every(isSortable) &&
            warnings.length === 0,
        }
      })
      .filter((g) => g.files.length > 0)
      .map((g, i) => ({ ...g, index: i + 1 }))
  }, [auto, fileById])

  const autoPlaced = useMemo(() => {
    const map = new Map<string, number>()
    for (const g of autoViews) for (const f of g.files) map.set(f.id, g.index)
    return map
  }, [autoViews])

  // Files that could go with the ticked ones (in Auto Sort, only files not already in a group)
  const hints = useMemo(
    () => matchHintsForSelection(selectedFiles, mode === "auto" ? pendingFiles.filter((f) => !autoPlaced.has(f.id)) : files),
    [selectedFiles, files, mode, pendingFiles, autoPlaced]
  )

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
        for (const b of list) b.files = sortFiles(b.files, sortBy, sortDir, hints)
        const all = list.flatMap((b) => b.files)
        return { day: dayKey || null, batches: list, fileCount: all.length, pendingCount: all.filter((f) => !f.group_id).length }
      })
  }, [visible, sortBy, sortDir, hints])

  const leftovers = useMemo(() => {
    const rest = pendingFiles.filter((f) => !autoPlaced.has(f.id))
    return {
      unmatched: rest.filter(isSortable),
      attention: rest.filter((f) => !isSortable(f)),
    }
  }, [pendingFiles, autoPlaced])

  const visibleAutoViews = useMemo(
    () => (search ? autoViews.filter((g) => g.files.some((f) => fileMatchesSearch(f, search))) : autoViews),
    [autoViews, search]
  )
  const readyGroups = useMemo(() => autoViews.filter((g) => g.ready), [autoViews])
  const newSinceSort = auto?.edited ? pendingFiles.filter((f) => !auto.sortedIds.has(f.id)).length : 0
  // For the banner in Pending for Grouping
  const pendingAutoSummary = useMemo(() => {
    if (mode !== "pending") return null
    const result = autoSortFiles(files)
    return { groups: result.groups.length, matched: result.groups.filter((g) => g.kind === "matched").length }
  }, [mode, files])

  const noteForFile = useCallback(
    (fileId: string) => {
      const n = autoPlaced.get(fileId)
      return n ? `Now in group #${n}` : null
    },
    [autoPlaced]
  )

  const editGroups = (change: (groups: AutoGroupState[]) => AutoGroupState[]) => {
    setAuto((prev) => (prev ? { ...prev, groups: change(prev.groups), edited: true } : prev))
  }

  const removeFromGroup = (key: string, fileId: string) => {
    editGroups((groups) =>
      groups
        .map((g) => (g.key === key ? { ...g, fileIds: g.fileIds.filter((id) => id !== fileId), changed: true } : g))
        .filter((g) => g.fileIds.length > 0)
    )
  }

  const breakUpGroup = (key: string) => {
    editGroups((groups) => groups.filter((g) => g.key !== key))
  }

  const addToGroup = (key: string, picked: CollectorUploadFile[]) => {
    setPickerFor(null)
    if (picked.length === 0) return
    const ids = new Set(picked.map((f) => f.id))
    setExtraFiles((prev) => {
      const next = new Map(prev)
      for (const f of picked) if (!files.some((x) => x.id === f.id)) next.set(f.id, f)
      return next
    })
    editGroups((groups) =>
      groups
        .map((g) => {
          if (g.key === key) return { ...g, fileIds: [...g.fileIds.filter((id) => !ids.has(id)), ...picked.map((f) => f.id)], changed: true }
          const kept = g.fileIds.filter((id) => !ids.has(id))
          return kept.length === g.fileIds.length ? g : { ...g, fileIds: kept, changed: true }
        })
        .filter((g) => g.fileIds.length > 0)
    )
    toast.success(`Added ${picked.length} file${picked.length === 1 ? "" : "s"} to the group`)
  }

  const resort = () => {
    setExtraFiles(new Map())
    setAuto(freshAutoSort(pendingFiles))
  }

  const moveOne = async (group: AutoGroupView) => {
    const developer = group.files[0]
    const result = await groupFilesIntoRecord({
      files: group.files,
      draft: group.draft,
      actor: actorFromAuth(profile, user, role),
      developer: { developer_tin_id: developer.developer_tin_id, developer_name: developer.developer_name },
      mode: "new",
      logAs: logUserFrom(profile, user),
      auto: true,
    })
    if ("error" in result) return result
    setAuto((prev) => (prev ? { ...prev, groups: prev.groups.filter((g) => g.key !== group.key) } : prev))
    return result
  }

  const moveGroup = async (group: AutoGroupView) => {
    setMovingKey(group.key)
    try {
      const result = await moveOne(group)
      if ("error" in result) {
        toast.error(result.error)
        return
      }
      toast.success(`Moved group #${group.index} to Cheque Verification (${result.record.developer_name || "developer"})`, {
        action: { label: "Open record", onClick: () => onOpenRecord(result.record) },
        duration: 8000,
      })
      fetchFiles()
      onRecordsChanged()
    } finally {
      setMovingKey(null)
    }
  }

  const moveReadyGroups = async () => {
    const queue = [...readyGroups]
    if (queue.length === 0) return
    setBulkMove({ done: 0, total: queue.length })
    let moved = 0
    const failed: string[] = []
    for (const group of queue) {
      const result = await moveOne(group)
      if ("error" in result) failed.push(`#${group.index}: ${result.error}`)
      else moved++
      setBulkMove({ done: moved + failed.length, total: queue.length })
    }
    setBulkMove(null)
    setConfirmMove(false)
    if (moved > 0) toast.success(`Moved ${moved} group${moved === 1 ? "" : "s"} to Cheque Verification`)
    if (failed.length > 0) toast.error(`${failed.length} group${failed.length === 1 ? "" : "s"} not moved. ${failed.join(" · ")}`)
    fetchFiles()
    onRecordsChanged()
  }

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

  /** Changes what kind of document one or more files are (e.g. "Other" -> Check Voucher). */
  const setFileTypes = async (targets: CollectorUploadFile[], category: CollectorDocCategory) => {
    const todo = targets.filter((f) => !f.group_id && f.doc_category !== category)
    if (todo.length === 0) return
    setTypeBusy((prev) => new Set([...prev, ...todo.map((f) => f.id)]))
    let done = 0
    try {
      for (const f of todo) {
        const updated = await saveFileCategory(f.id, category)
        if (updated) {
          updateFile(updated)
          done++
        }
      }
    } finally {
      setTypeBusy((prev) => {
        const next = new Set(prev)
        for (const f of todo) next.delete(f.id)
        return next
      })
    }
    if (todo.length > 1 && done > 0) toast.success(`${done} file${done === 1 ? "" : "s"} set to ${getCategoryInfo(category)?.label}`)
  }

  const tickMatches = () => {
    setSelected((prev) => new Set([...prev, ...hints.keys()]))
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
                  variant={mode === "auto" ? "default" : "ghost"}
                  className={mode === "auto" ? "bg-[#001f3f] text-white" : "text-slate-700"}
                  onClick={() => setMode("auto")}
                >
                  <Wand2 className="h-4 w-4 mr-1.5" />
                  Auto Sort
                </Button>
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
              <div className="inline-flex rounded-lg border bg-white p-1 shadow-sm" role="group" aria-label="Show files as">
                <Button
                  type="button"
                  size="sm"
                  variant={layout === "photos" ? "default" : "ghost"}
                  className={layout === "photos" ? "bg-[#001f3f] text-white" : "text-slate-700"}
                  onClick={() => setLayout("photos")}
                  title="Show the files as photos"
                >
                  <LayoutGrid className="h-4 w-4 mr-1.5" /> Photos
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={layout === "list" ? "default" : "ghost"}
                  className={layout === "list" ? "bg-[#001f3f] text-white" : "text-slate-700"}
                  onClick={() => setLayout("list")}
                  title="Show the files as a list with their numbers and amounts side by side"
                >
                  <ListIcon className="h-4 w-4 mr-1.5" /> List
                </Button>
              </div>
              <div className="flex items-center gap-1">
                <Select value={sortBy} onValueChange={(v) => sortOn(v as FileSortKey)}>
                  <SelectTrigger className="h-8 w-[200px] bg-white text-xs" aria-label="Sort files by">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {FILE_SORT_OPTIONS.map((o) => (
                      <SelectItem key={o.key} value={o.key}>
                        Sort: {o.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-8 px-2 bg-white"
                  onClick={() => setSortDir((d) => (d === "asc" ? "desc" : "asc"))}
                  title={sortDir === "asc" ? "Lowest / first on top (click to flip)" : "Highest / last on top (click to flip)"}
                  aria-label="Flip the sort order"
                >
                  {sortDir === "asc" ? <ArrowUp className="h-4 w-4" /> : <ArrowDown className="h-4 w-4" />}
                </Button>
              </div>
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

          {mode !== "auto" && (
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
          )}
        </CardContent>
      </Card>

      {/* Pointer to Auto Sort */}
      {mode === "pending" && pendingAutoSummary && pendingAutoSummary.groups > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-indigo-200 bg-indigo-50/60 px-4 py-2.5">
          <div className="flex items-center gap-2 text-sm text-indigo-900">
            <Sparkles className="h-4 w-4 text-indigo-600" />
            Auto Sort found {pendingAutoSummary.groups} group{pendingAutoSummary.groups === 1 ? "" : "s"} in these files
            {pendingAutoSummary.matched > 0 ? ` (${pendingAutoSummary.matched} with an invoice and its check / deposit)` : ""}.
          </div>
          <Button size="sm" className="bg-indigo-600 hover:bg-indigo-700 text-white" onClick={() => setMode("auto")}>
            <Wand2 className="h-3.5 w-3.5 mr-1.5" /> Open Auto Sort
          </Button>
        </div>
      )}

      {mode === "auto" ? (
        <AutoSortView
          loading={loading && files.length === 0}
          truncated={truncated}
          pendingCount={pendingFiles.length}
          groups={visibleAutoViews}
          totalGroups={autoViews.length}
          readyCount={readyGroups.length}
          unmatched={sortFiles(leftovers.unmatched.filter((f) => fileMatchesSearch(f, search)), sortBy, sortDir, hints)}
          attention={sortFiles(leftovers.attention.filter((f) => fileMatchesSearch(f, search)), sortBy, sortDir, hints)}
          layout={layout}
          sortBy={sortBy}
          sortDir={sortDir}
          onSort={sortOn}
          hints={hints}
          typeBusy={typeBusy}
          onSetType={(f, c) => setFileTypes([f], c)}
          onSetTypes={(list, c) => setFileTypes(list, c)}
          edited={Boolean(auto?.edited)}
          newSinceSort={newSinceSort}
          movingKey={movingKey}
          bulkMoving={Boolean(bulkMove)}
          selected={selected}
          readingIds={readingIds}
          onResort={resort}
          onMoveReady={() => setConfirmMove(true)}
          onMove={moveGroup}
          onReview={(g) => setGroupFiles(g.files)}
          onBreakUp={(g) => breakUpGroup(g.key)}
          onRemoveFile={(g, fileId) => removeFromGroup(g.key, fileId)}
          onAddFiles={(g) => setPickerFor(g.key)}
          onOpenFile={(id) => setDetailId(id)}
          onToggle={toggleSelect}
        />
      ) : null}

      {/* Day by day list */}
      {mode === "auto" ? null : loading && files.length === 0 ? (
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
              {layout === "list" ? (
                <MatchTable
                  files={sortFiles(group.batches.flatMap((b) => b.files), sortBy, sortDir, hints)}
                  selected={selected}
                  hints={hints}
                  readingIds={readingIds}
                  typeBusy={typeBusy}
                  sortBy={sortBy}
                  sortDir={sortDir}
                  onSort={sortOn}
                  onToggle={toggleSelect}
                  onOpen={(id) => setDetailId(id)}
                  onSetType={(f, c) => setFileTypes([f], c)}
                />
              ) : (
                group.batches.map((batch) => (
                  <BatchCard
                    key={batch.batchId}
                    batch={batch}
                    note={batchNotes[batch.batchId]}
                    selected={selected}
                    hints={hints}
                    readingIds={readingIds}
                    onToggle={toggleSelect}
                    onToggleAll={() => selectBatchPending(batch)}
                    onOpen={(id) => setDetailId(id)}
                  />
                ))
              )}
            </section>
          ))}
        </div>
      )}

      {/* Selection bar */}
      {selectedFiles.length > 0 && (
        <div className="sticky bottom-4 z-20">
          <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-3 rounded-xl border border-indigo-300 bg-white px-4 py-3 shadow-lg">
            <div className="flex-1 min-w-[180px]">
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
            {hints.size > 0 ? (
              <div className="flex flex-wrap items-center gap-1.5 rounded-lg bg-emerald-50 px-2 py-1 text-xs text-emerald-900">
                <CheckCircle2 className="h-3.5 w-3.5" />
                {hints.size} file{hints.size === 1 ? "" : "s"} could go with {selectedFiles.length === 1 ? "it" : "them"} (highlighted)
                <Button size="sm" variant="outline" className="h-6 px-2 text-[11px] bg-white" onClick={() => setSortBy("match")} disabled={sortBy === "match"}>
                  Show first
                </Button>
                <Button size="sm" variant="outline" className="h-6 px-2 text-[11px] bg-white" onClick={tickMatches}>
                  Tick them too
                </Button>
              </div>
            ) : (
              <span className="text-[11px] text-slate-500">No other file matches by number or amount</span>
            )}
            <select
              aria-label="Set the type of the ticked files"
              className="h-8 rounded-md border bg-white px-2 text-xs text-slate-700"
              value=""
              disabled={typeBusy.size > 0}
              onChange={(e) => {
                const v = e.target.value as CollectorDocCategory
                if (v) setFileTypes(selectedFiles, v)
              }}
            >
              <option value="">Set type…</option>
              {COLLECTOR_DOC_CATEGORIES.map((c) => (
                <option key={c.key} value={c.key}>
                  {c.label}
                </option>
              ))}
            </select>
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
        noteFor={mode === "auto" ? noteForFile : undefined}
        onClose={() => setGroupFiles(null)}
        onFileChanged={updateFile}
        onGrouped={handleGrouped}
      />

      <AttachmentPickerDialog
        open={Boolean(pickerFor)}
        role={role}
        developer={(() => {
          const f = autoViews.find((g) => g.key === pickerFor)?.files[0]
          return f ? { developer_tin_id: f.developer_tin_id, developer_name: f.developer_name } : null
        })()}
        excludeIds={autoViews.find((g) => g.key === pickerFor)?.fileIds || []}
        noteFor={noteForFile}
        onClose={() => setPickerFor(null)}
        onPick={(picked) => pickerFor && addToGroup(pickerFor, picked)}
      />

      <Dialog open={confirmMove} onOpenChange={(o) => !o && !bulkMove && setConfirmMove(false)}>
        <DialogContent className="max-w-3xl max-h-[85vh] overflow-y-auto bg-white text-slate-900">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-[#001f3f]">
              <ArrowRight className="h-5 w-5 text-emerald-600" />
              Move {readyGroups.length} group{readyGroups.length === 1 ? "" : "s"} to Cheque Verification?
            </DialogTitle>
            <DialogDescription>
              Each group becomes one Cheque Verification record with its files attached, then follows the usual Review → Verify →
              Convert to Sale steps. Only groups whose amounts check out are moved; the rest stay here for you to review.
            </DialogDescription>
          </DialogHeader>
          <div className="divide-y rounded-lg border">
            {readyGroups.map((g) => (
              <div key={g.key} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-xs">
                <span className="font-semibold text-slate-400">#{g.index}</span>
                <span className="font-semibold text-slate-900">{g.developerName || "No developer"}</span>
                <span className="text-slate-600">{groupTotalsText(g.draft)}</span>
                <span className="ml-auto text-slate-400">
                  {g.files.length} file{g.files.length === 1 ? "" : "s"}
                </span>
              </div>
            ))}
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
            {bulkMove && (
              <span className="mr-auto flex items-center gap-1.5 text-xs text-slate-600">
                <Loader2 className="h-3.5 w-3.5 animate-spin" /> Moving {bulkMove.done + 1 > bulkMove.total ? bulkMove.total : bulkMove.done + 1} of {bulkMove.total}...
              </span>
            )}
            <Button variant="outline" onClick={() => setConfirmMove(false)} disabled={Boolean(bulkMove)}>
              Cancel
            </Button>
            <Button className="bg-emerald-600 hover:bg-emerald-700 text-white" onClick={moveReadyGroups} disabled={Boolean(bulkMove) || readyGroups.length === 0}>
              {bulkMove ? <Loader2 className="h-4 w-4 mr-1.5 animate-spin" /> : <ArrowRight className="h-4 w-4 mr-1.5" />}
              Move {readyGroups.length} group{readyGroups.length === 1 ? "" : "s"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}

function groupTotalsText(draft: GroupDraft): string {
  const parts: string[] = []
  if (draft.invoice_number) parts.push(`Invoice #${draft.invoice_number}`)
  const money = (label: string, v: string) => {
    const n = parseMoney(v)
    if (n !== null) parts.push(`${label} ${formatPeso(n)}`)
  }
  money("Invoice", draft.commission_amount)
  money("EWT", draft.withholding_tax)
  money("Check", draft.cheque_amount)
  money("Deposit", draft.deposit_amount)
  return parts.join(" · ")
}

// ---------------------------------------------------------------------------
// Auto Sort view
// ---------------------------------------------------------------------------

const CONFIDENCE_BADGE: Record<MatchConfidence, { label: string; className: string; title: string }> = {
  high: {
    label: "Strong match",
    className: "border-emerald-300 bg-emerald-50 text-emerald-800",
    title: "The documents share a number, or the amounts match exactly",
  },
  medium: {
    label: "Likely match",
    className: "border-sky-300 bg-sky-50 text-sky-800",
    title: "Matched by amounts (e.g. the invoice less a standard EWT rate equals the check)",
  },
  low: {
    label: "Check carefully",
    className: "border-amber-300 bg-amber-50 text-amber-900",
    title: "Another file has the same amount: make sure this is the right match",
  },
}

function AutoSortView({
  loading,
  truncated,
  pendingCount,
  groups,
  totalGroups,
  readyCount,
  unmatched,
  attention,
  edited,
  newSinceSort,
  movingKey,
  bulkMoving,
  selected,
  readingIds,
  layout,
  sortBy,
  sortDir,
  onSort,
  hints,
  typeBusy,
  onSetType,
  onSetTypes,
  onResort,
  onMoveReady,
  onMove,
  onReview,
  onBreakUp,
  onRemoveFile,
  onAddFiles,
  onOpenFile,
  onToggle,
}: {
  layout: Layout
  sortBy: FileSortKey
  sortDir: SortDirection
  onSort: (key: FileSortKey) => void
  hints: Map<string, MatchHint>
  typeBusy: Set<string>
  onSetType: (file: CollectorUploadFile, category: CollectorDocCategory) => void
  onSetTypes: (files: CollectorUploadFile[], category: CollectorDocCategory) => void
  loading: boolean
  truncated: boolean
  pendingCount: number
  groups: AutoGroupView[]
  totalGroups: number
  readyCount: number
  unmatched: CollectorUploadFile[]
  attention: CollectorUploadFile[]
  edited: boolean
  newSinceSort: number
  movingKey: string | null
  bulkMoving: boolean
  selected: Set<string>
  readingIds: Set<string>
  onResort: () => void
  onMoveReady: () => void
  onMove: (g: AutoGroupView) => void
  onReview: (g: AutoGroupView) => void
  onBreakUp: (g: AutoGroupView) => void
  onRemoveFile: (g: AutoGroupView, fileId: string) => void
  onAddFiles: (g: AutoGroupView) => void
  onOpenFile: (fileId: string) => void
  onToggle: (fileId: string, on?: boolean) => void
}) {
  // plain function call, not a hook: this component returns early while loading
  const voucherSuggestions = attention.filter((f) => suggestedCategory(f) === "check_voucher")
  if (loading) {
    return (
      <div className="flex items-center justify-center py-16 text-slate-500">
        <Loader2 className="h-6 w-6 animate-spin mr-2" /> Loading collector uploads...
      </div>
    )
  }
  if (pendingCount === 0) {
    return (
      <Card>
        <CardContent className="py-14 text-center text-slate-500">
          <Inbox className="h-10 w-10 mx-auto text-slate-300 mb-2" />
          <p className="font-medium text-slate-700">No files waiting to be grouped</p>
          <p className="text-xs mt-1">New uploads from the Collector app are sorted here as soon as the AI has read them.</p>
        </CardContent>
      </Card>
    )
  }

  return (
    <div className="space-y-4">
      <Card className="border-indigo-200">
        <CardContent className="p-4">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div className="space-y-0.5">
              <div className="flex items-center gap-1.5 font-semibold text-[#001f3f]">
                <Wand2 className="h-4 w-4 text-indigo-600" /> Auto Sort
              </div>
              <p className="text-xs text-slate-600">
                {pendingCount} pending file{pendingCount === 1 ? "" : "s"} → <strong>{totalGroups}</strong> group{totalGroups === 1 ? "" : "s"}
                {totalGroups > 0 && <> (<strong className="text-emerald-700">{readyCount} ready to move</strong>)</>} ·{" "}
                {unmatched.length} not matched yet · {attention.length} need a type or a reading
              </p>
              <p className="text-[11px] text-slate-500">
                Grouped by shared invoice / check / voucher numbers, and by amounts: the check equals the invoice, or the invoice less EWT;
                one check may pay several invoices. Review each group, add or remove files, then move it.
              </p>
              <p className="text-[11px] text-slate-500">
                <strong className="text-slate-700">To group the rest by hand:</strong> switch to <strong>List</strong> and sort by Amount or
                Check no.; tick a file and the files that could go with it light up green. Tick them and use Group selected.
              </p>
              {newSinceSort > 0 && (
                <p className="text-[11px] font-medium text-amber-800">
                  {newSinceSort} new file{newSinceSort === 1 ? "" : "s"} came in since you changed the groups. They are under Not matched yet;
                  Re-sort to match them.
                </p>
              )}
              {truncated && <p className="text-[11px] text-amber-700">Only the first {MAX_FILES.toLocaleString()} pending files were sorted. Use the filters to narrow the list.</p>}
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <Button type="button" size="sm" variant="outline" onClick={onResort} disabled={bulkMoving} title={edited ? "Sort again from scratch (undoes your changes to the groups)" : "Sort again"}>
                <RefreshCw className="h-3.5 w-3.5 mr-1.5" /> {edited ? "Re-sort (undo my changes)" : "Re-sort"}
              </Button>
              <Button
                type="button"
                size="sm"
                className="bg-emerald-600 hover:bg-emerald-700 text-white"
                disabled={readyCount === 0 || bulkMoving}
                onClick={onMoveReady}
              >
                <ArrowRight className="h-3.5 w-3.5 mr-1.5" /> Move {readyCount} ready group{readyCount === 1 ? "" : "s"} to Cheque Verification
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>

      {groups.length > 0 ? (
        <div className="space-y-3">
          {groups.map((g) => (
            <AutoGroupCard
              key={g.key}
              group={g}
              moving={movingKey === g.key}
              disabled={bulkMoving || (movingKey !== null && movingKey !== g.key)}
              readingIds={readingIds}
              onMove={() => onMove(g)}
              onReview={() => onReview(g)}
              onBreakUp={() => onBreakUp(g)}
              onRemoveFile={(id) => onRemoveFile(g, id)}
              onAddFiles={() => onAddFiles(g)}
              onOpenFile={onOpenFile}
            />
          ))}
        </div>
      ) : (
        totalGroups === 0 && (
          <p className="rounded-lg border border-dashed bg-white px-4 py-6 text-center text-sm text-slate-500">
            Nothing could be matched automatically yet. Select files below and use Group selected, or wait for the matching check / deposit.
          </p>
        )
      )}

      {unmatched.length > 0 && (
        <LeftoverSection
          title={`Not matched yet (${unmatched.length})`}
          hint="Read and sorted, but nothing matched them yet: e.g. an invoice whose check has not come in. Tick files to group them yourself, or use Add attachments on a group."
          files={unmatched}
          selected={selected}
          readingIds={readingIds}
          onToggle={onToggle}
          onOpen={onOpenFile}
          layout={layout}
          sortBy={sortBy}
          sortDir={sortDir}
          onSort={onSort}
          hints={hints}
          typeBusy={typeBusy}
          onSetType={onSetType}
        />
      )}
      {voucherSuggestions.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
          <Sparkles className="h-4 w-4 shrink-0" />
          <span className="flex-1 min-w-[16rem]">
            {voucherSuggestions.length} &quot;Other&quot; file{voucherSuggestions.length === 1 ? " shows" : "s show"} a check no. and amounts:{" "}
            {voucherSuggestions.length === 1 ? "it looks like a commission voucher" : "they look like commission vouchers"} (e.g. an
            &quot;Agent Commission&quot; sheet).
          </span>
          <Button
            size="sm"
            variant="outline"
            className="bg-white"
            disabled={voucherSuggestions.some((f) => typeBusy.has(f.id))}
            onClick={() => onSetTypes(voucherSuggestions, "check_voucher")}
          >
            Set {voucherSuggestions.length === 1 ? "it" : `all ${voucherSuggestions.length}`} to Check Voucher
          </Button>
        </div>
      )}
      {attention.length > 0 && (
        <LeftoverSection
          title={`Need a type or a reading (${attention.length})`}
          hint={`"Other", unreadable, or not read by the AI yet. Open a file to choose what it is or read it again; it is then sorted automatically.`}
          tone="amber"
          files={attention}
          selected={selected}
          readingIds={readingIds}
          onToggle={onToggle}
          onOpen={onOpenFile}
          layout={layout}
          sortBy={sortBy}
          sortDir={sortDir}
          onSort={onSort}
          hints={hints}
          typeBusy={typeBusy}
          onSetType={onSetType}
        />
      )}
    </div>
  )
}

function AutoGroupCard({
  group,
  moving,
  disabled,
  readingIds,
  onMove,
  onReview,
  onBreakUp,
  onRemoveFile,
  onAddFiles,
  onOpenFile,
}: {
  group: AutoGroupView
  moving: boolean
  disabled: boolean
  readingIds: Set<string>
  onMove: () => void
  onReview: () => void
  onBreakUp: () => void
  onRemoveFile: (fileId: string) => void
  onAddFiles: () => void
  onOpenFile: (fileId: string) => void
}) {
  const badge = CONFIDENCE_BADGE[group.confidence]
  const totals = groupTotalsText({ ...group.draft, invoice_number: "" })
  return (
    <Card className={group.ready ? "border-emerald-200" : group.kind === "matched" ? "border-sky-200" : "border-slate-200"}>
      <CardContent className="p-3 space-y-2">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="font-semibold text-slate-900">
              <span className="mr-1.5 text-slate-400">#{group.index}</span>
              {group.developerName || "No developer"}
              {group.draft.invoice_number && <span className="ml-2 text-xs font-medium text-slate-500">Invoice #{group.draft.invoice_number}</span>}
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-1.5">
              {group.changed ? (
                <Badge variant="outline" className="text-[10px] border-indigo-300 bg-indigo-50 text-indigo-800">
                  Changed by you
                </Badge>
              ) : (
                <Badge variant="outline" className={`text-[10px] ${badge.className}`} title={badge.title}>
                  {badge.label}
                </Badge>
              )}
              {group.kind !== "matched" && (
                <Badge variant="outline" className="text-[10px] border-amber-300 bg-amber-50 text-amber-900">
                  {group.kind === "no_payment" ? "No check / deposit yet" : "No invoice yet"}
                </Badge>
              )}
              {group.ready && (
                <Badge variant="outline" className="text-[10px] border-emerald-300 bg-emerald-50 text-emerald-800">
                  Ready to move
                </Badge>
              )}
              <span className="text-[11px] text-slate-500">
                {group.files.length} file{group.files.length === 1 ? "" : "s"}
              </span>
            </div>
          </div>
          {totals && <div className="text-xs font-medium text-slate-700">{totals}</div>}
        </div>

        {group.reasons.length > 0 && (
          <div className="flex items-start gap-1.5 text-[11px] text-indigo-800">
            <Link2 className="h-3.5 w-3.5 mt-0.5 shrink-0" />
            <span>{group.reasons.join(" · ")}</span>
          </div>
        )}
        {group.warnings.map((w) => (
          <div key={w.text} className="flex items-start gap-1.5 rounded-md bg-amber-50 px-2.5 py-1 text-[11px] text-amber-900">
            <AlertTriangle className="h-3.5 w-3.5 mt-0.5 shrink-0" />
            {w.text}
          </div>
        ))}

        <div className="flex gap-2 overflow-x-auto pb-1">
          {group.files.map((f) => (
            <div key={f.id} className="relative w-40 shrink-0 overflow-hidden rounded-lg border bg-white">
              <button type="button" onClick={() => onOpenFile(f.id)} className="block w-full" title="Open the file">
                <FileThumb file={f} />
              </button>
              <button
                type="button"
                onClick={() => onRemoveFile(f.id)}
                disabled={disabled || moving}
                className="absolute left-1.5 top-1.5 rounded-full bg-white/90 p-1 text-slate-500 shadow hover:text-rose-700"
                title="Take this file out of the group"
                aria-label={`Take ${f.file_name} out of the group`}
              >
                <X className="h-3.5 w-3.5" />
              </button>
              <div className="absolute right-1.5 top-1.5">
                <ReadStatusChip file={f} reading={readingIds.has(f.id)} />
              </div>
              <button type="button" onClick={() => onOpenFile(f.id)} className="block w-full p-2 text-left space-y-1">
                <CategoryBadge category={f.doc_category} />
                <div className="text-[11px] leading-snug text-slate-800 min-h-[2.2em]">
                  {fileKeyFacts(f)
                    .slice(0, 3)
                    .map((t) => (
                      <div key={t} className="truncate" title={t}>
                        {t}
                      </div>
                    ))}
                </div>
                <div className="truncate text-[10px] text-slate-400">
                  {f.batch_date || ""} · {f.collector_name || "Collector"}
                </div>
              </button>
            </div>
          ))}
          <button
            type="button"
            onClick={onAddFiles}
            disabled={disabled || moving}
            className="flex w-32 shrink-0 flex-col items-center justify-center gap-1 rounded-lg border-2 border-dashed border-indigo-200 text-xs font-medium text-indigo-700 hover:bg-indigo-50 disabled:opacity-50"
          >
            <Paperclip className="h-5 w-5" />
            Add attachments
          </button>
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button type="button" size="sm" variant="ghost" className="text-slate-500" onClick={onBreakUp} disabled={disabled || moving} title="Undo this group: its files go back to Not matched yet">
            <Unlink className="h-3.5 w-3.5 mr-1" /> Break up
          </Button>
          {group.ready ? (
            <>
              <Button type="button" size="sm" variant="outline" onClick={onReview} disabled={disabled || moving}>
                <Layers className="h-3.5 w-3.5 mr-1" /> Review &amp; edit
              </Button>
              <Button type="button" size="sm" className="bg-emerald-600 hover:bg-emerald-700 text-white" onClick={onMove} disabled={disabled || moving}>
                {moving ? <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" /> : <ArrowRight className="h-3.5 w-3.5 mr-1" />}
                Move to Cheque Verification
              </Button>
            </>
          ) : (
            <Button type="button" size="sm" className="bg-indigo-600 hover:bg-indigo-700 text-white" onClick={onReview} disabled={disabled || moving}>
              <Layers className="h-3.5 w-3.5 mr-1" /> Review &amp; move
            </Button>
          )}
        </div>
      </CardContent>
    </Card>
  )
}

function LeftoverSection({
  title,
  hint,
  tone = "slate",
  files,
  selected,
  readingIds,
  onToggle,
  onOpen,
  layout,
  sortBy,
  sortDir,
  onSort,
  hints,
  typeBusy,
  onSetType,
}: {
  title: string
  hint: string
  tone?: "slate" | "amber"
  files: CollectorUploadFile[]
  selected: Set<string>
  readingIds: Set<string>
  onToggle: (fileId: string, on?: boolean) => void
  onOpen: (fileId: string) => void
  layout: Layout
  sortBy: FileSortKey
  sortDir: SortDirection
  onSort: (key: FileSortKey) => void
  hints: Map<string, MatchHint>
  typeBusy: Set<string>
  onSetType: (file: CollectorUploadFile, category: CollectorDocCategory) => void
}) {
  const byDeveloper = new Map<string, { name: string | null; files: CollectorUploadFile[] }>()
  for (const f of files) {
    const key = developerOf(f)
    if (!byDeveloper.has(key)) byDeveloper.set(key, { name: f.developer_name, files: [] })
    byDeveloper.get(key)!.files.push(f)
  }
  return (
    <section className="space-y-2">
      <div className="border-b pb-1">
        <h3 className={`font-bold ${tone === "amber" ? "text-amber-900" : "text-[#001f3f]"}`}>{title}</h3>
        <p className="text-[11px] text-slate-500">{hint}</p>
      </div>
      {layout === "list" ? (
        <MatchTable
          files={files}
          selected={selected}
          hints={hints}
          readingIds={readingIds}
          typeBusy={typeBusy}
          sortBy={sortBy}
          sortDir={sortDir}
          onSort={onSort}
          onToggle={onToggle}
          onOpen={onOpen}
          onSetType={onSetType}
        />
      ) : (
      Array.from(byDeveloper.entries()).map(([key, dev]) => (
        <Card key={key}>
          <CardContent className="p-3 space-y-2">
            <div className="text-sm font-semibold text-slate-900">
              {dev.name || "No developer"} <span className="text-xs font-normal text-slate-500">· {dev.files.length} file{dev.files.length === 1 ? "" : "s"}</span>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-6 gap-2">
              {dev.files.map((f) => (
                <FileTile
                  key={f.id}
                  file={f}
                  selected={selected.has(f.id)}
                  hint={hints.get(f.id)}
                  reading={readingIds.has(f.id)}
                  onToggle={(on) => onToggle(f.id, on)}
                  onOpen={() => onOpen(f.id)}
                />
              ))}
            </div>
          </CardContent>
        </Card>
      ))
      )}
    </section>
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
  hints,
  readingIds,
  onToggle,
  onToggleAll,
  onOpen,
}: {
  batch: BatchGroup
  note?: string
  selected: Set<string>
  hints: Map<string, MatchHint>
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
              hint={hints.get(f.id)}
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
  hint,
  reading,
  onToggle,
  onOpen,
}: {
  file: CollectorUploadFile
  selected: boolean
  hint?: MatchHint
  reading: boolean
  onToggle: (on: boolean) => void
  onOpen: () => void
}) {
  const grouped = Boolean(file.group_id)
  const facts = fileKeyFacts(file)
  return (
    <div
      className={`relative overflow-hidden rounded-lg border bg-white transition ${
        selected
          ? "ring-2 ring-indigo-500 border-indigo-400"
          : hint
            ? "ring-2 ring-emerald-500 border-emerald-400"
            : grouped
              ? "opacity-75"
              : "hover:shadow-sm"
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
        {hint && (
          <div className={`flex items-start gap-1 text-[10px] font-medium ${hint.strong ? "text-emerald-700" : "text-emerald-800"}`}>
            <CheckCircle2 className="h-3 w-3 mt-px shrink-0" />
            <span>{hint.text}</span>
          </div>
        )}
      </button>
    </div>
  )
}

// ---------------------------------------------------------------------------
// List: numbers and amounts side by side, sortable by column
// ---------------------------------------------------------------------------

function MatchTable({
  files,
  selected,
  hints,
  readingIds,
  typeBusy,
  sortBy,
  sortDir,
  onSort,
  onToggle,
  onOpen,
  onSetType,
}: {
  files: CollectorUploadFile[]
  selected: Set<string>
  hints: Map<string, MatchHint>
  readingIds: Set<string>
  typeBusy: Set<string>
  sortBy: FileSortKey
  sortDir: SortDirection
  onSort: (key: FileSortKey) => void
  onToggle: (fileId: string, on?: boolean) => void
  onOpen: (fileId: string) => void
  onSetType: (file: CollectorUploadFile, category: CollectorDocCategory) => void
}) {
  const developers = new Set(files.map(developerOf))
  const showMatch = hints.size > 0
  const head = (key: FileSortKey | null, label: string, className = "") => (
    <th className={`px-2 py-2 font-semibold ${className}`}>
      {key ? (
        <button
          type="button"
          onClick={() => onSort(key)}
          className={`inline-flex items-center gap-1 hover:text-slate-900 ${sortBy === key ? "text-slate-900" : ""}`}
          title={`Sort by ${label}`}
        >
          {label}
          {sortBy === key ? sortDir === "asc" ? <ArrowUp className="h-3 w-3" /> : <ArrowDown className="h-3 w-3" /> : <ArrowUpDown className="h-3 w-3 opacity-40" />}
        </button>
      ) : (
        label
      )}
    </th>
  )
  const cell = (v: string | null | undefined) => (v ? v : <span className="text-slate-300">—</span>)

  return (
    <div className="overflow-x-auto rounded-lg border bg-white">
      <table className="w-full text-xs">
        <thead className="bg-slate-50 text-left text-[11px] uppercase tracking-wide text-slate-500">
          <tr>
            <th className="w-8 px-2 py-2" />
            <th className="px-2 py-2 font-semibold">File</th>
            {head("type", "Type")}
            {developers.size > 1 && head(null, "Developer")}
            {head("invoice_no", "Invoice no.")}
            {head("voucher_no", "Voucher no.")}
            {head("check_no", "Check no.")}
            {head(null, "Bank")}
            {head("amount", "Amount", "text-right")}
            {head("date", "Doc date")}
            {head("uploaded", "Uploaded")}
            {showMatch && head("match", "Goes with ticked?")}
          </tr>
        </thead>
        <tbody className="divide-y">
          {files.map((f) => {
            const grouped = Boolean(f.group_id)
            const on = selected.has(f.id)
            const hint = hints.get(f.id)
            const amount = primaryAmount(f)
            const sub =
              f.doc_category === "check_voucher" && (f.gross_amount !== null || f.withholding_tax !== null)
                ? [f.gross_amount !== null ? `Gross ${formatPeso(f.gross_amount)}` : null, f.withholding_tax !== null ? `EWT ${formatPeso(f.withholding_tax)}` : null]
                    .filter(Boolean)
                    .join(" · ")
                : null
            const sortable = Boolean(getCategoryInfo(f.doc_category)?.txColumn)
            return (
              <tr
                key={f.id}
                onClick={(e) => {
                  if (grouped || (e.target as HTMLElement).closest("button,select,input,a,label")) return
                  onToggle(f.id)
                }}
                className={`${grouped ? "opacity-60" : "cursor-pointer"} ${
                  on ? "bg-indigo-50" : hint ? (hint.strong ? "bg-emerald-50" : "bg-emerald-50/60") : "hover:bg-slate-50"
                }`}
              >
                <td className="px-2 py-1.5">
                  {grouped ? (
                    <Link2 className="h-3.5 w-3.5 text-teal-600" aria-label="Grouped" />
                  ) : (
                    <Checkbox checked={on} onCheckedChange={(v) => onToggle(f.id, Boolean(v))} aria-label={`Select ${f.file_name}`} />
                  )}
                </td>
                <td className="px-2 py-1.5">
                  <button type="button" onClick={() => onOpen(f.id)} className="block h-10 w-12 overflow-hidden rounded border" title={`Open ${f.file_name}`}>
                    <FileThumb file={f} size="sm" />
                  </button>
                </td>
                <td className="px-2 py-1.5">
                  <div className="flex items-center gap-1.5">
                    {grouped ? (
                      <CategoryBadge category={f.doc_category} />
                    ) : (
                      <select
                        aria-label={`Type of ${f.file_name}`}
                        value={f.doc_category || ""}
                        disabled={typeBusy.has(f.id)}
                        onChange={(e) => e.target.value && onSetType(f, e.target.value as CollectorDocCategory)}
                        className={`h-7 rounded-md border px-1.5 text-xs ${sortable ? "bg-white" : "border-rose-300 bg-rose-50 text-rose-900"}`}
                      >
                        {!f.doc_category && <option value="">What is this?</option>}
                        {COLLECTOR_DOC_CATEGORIES.map((c) => (
                          <option key={c.key} value={c.key}>
                            {c.label}
                          </option>
                        ))}
                      </select>
                    )}
                    <ReadStatusChip file={f} reading={readingIds.has(f.id)} />
                  </div>
                </td>
                {developers.size > 1 && <td className="px-2 py-1.5 max-w-[160px] truncate">{f.developer_name || "—"}</td>}
                <td className="px-2 py-1.5 font-mono">{cell(invoiceNumberOf(f))}</td>
                <td className="px-2 py-1.5 font-mono">{cell(voucherNumberOf(f))}</td>
                <td className="px-2 py-1.5 font-mono">{cell(f.check_number)}</td>
                <td className="px-2 py-1.5">{cell(f.check_bank || f.deposit_bank)}</td>
                <td className="px-2 py-1.5 text-right">
                  <div className="font-semibold tabular-nums text-slate-900">{amount !== null ? formatPeso(amount) : <span className="text-slate-300">—</span>}</div>
                  {sub && <div className="text-[10px] text-slate-500">{sub}</div>}
                </td>
                <td className="px-2 py-1.5 whitespace-nowrap">{cell(documentDateOf(f))}</td>
                <td className="px-2 py-1.5 whitespace-nowrap text-slate-500">
                  {f.batch_date ? `${f.batch_date.slice(5)} ` : ""}
                  {manilaTime(f.created_at)}
                  <div className="text-[10px] truncate max-w-[110px]">{f.collector_name || ""}</div>
                </td>
                {showMatch && (
                  <td className="px-2 py-1.5">
                    {hint ? (
                      <span className="inline-flex items-start gap-1 font-medium text-emerald-800">
                        <CheckCircle2 className="h-3.5 w-3.5 mt-px shrink-0" />
                        {hint.text}
                      </span>
                    ) : null}
                  </td>
                )}
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
