"use client"

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { supabase } from "@/lib/supabase/client"
import { useAuth } from "@/contexts/auth-context"
import { logNotification } from "@/utils/logNotification"
import { formatS3Url } from "@/utils/s3-url"
import { AttachmentViewer } from "@/components/attachment-viewer"
import { ReaderFolderProgress } from "@/components/reader-folder-progress"
import {
  buildAiInputFromStoredFile,
  expandReaderSelection,
  formatBytes,
  prepareReaderFile,
  uploadReaderFile,
  type ReaderFileKind,
  type ReaderSourceFile,
  collectDroppedFiles,
  dropQueuedDuplicates,
  readerSourceKey,
  shortFolderLabel,
  type ReaderPick,
} from "@/lib/attachment-reader"
import {
  getOldRecordConfig,
  oldReadingToColumns,
  type OldFieldGroup,
  type OldFieldSpec,
  type OldKeyField,
  type OldLineItem,
  type OldRecordKind,
  type OldRecordReading,
  type OldTableLine,
} from "@/lib/old-records"
import { OldRecordReadError, readOldRecordWithAi } from "@/lib/old-records-client"
import {
  failedTryUpdate,
  giveUpColumns,
  isReviewSchemaMissing,
  MAX_AI_ATTEMPTS,
  readingSaveStatuses,
  writeReaderColumns,
  insertReaderRow,
} from "@/lib/reader-review"
import {
  applyVerifyFilter,
  ReviewPanel,
  ReviewSchemaBanner,
  ReviewTag,
  saveVerification,
  useReviewColumns,
  useColumnReady,
  SetupScriptBanner,
  type ReviewFields,
  type VerifyFilter,
} from "@/components/reader-review"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Badge } from "@/components/ui/badge"
import {
  applyAreaFilter,
  AreaBadge,
  AreaFilterSelect,
  UploaderAreaNote,
  useReaderAreas,
} from "@/components/reader-area"
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Copy,
  ExternalLink,
  Eye,
  FileArchive,
  FileText,
  FolderOpen,
  Image as ImageIcon,
  Inbox,
  Loader2,
  RefreshCw,
  RotateCw,
  Search,
  Send,
  Sparkles,
  Trash2,
  UploadCloud,
  X,
} from "lucide-react"
import { toast } from "sonner"

type StaffRole = "super_admin" | "admin" | "secretary"

interface OldRecordsManagerProps {
  kind: OldRecordKind
  role: StaffRole
}

type QueueStatus = "queued" | "reducing" | "uploading" | "reading" | "done" | "error"

interface QueueItem {
  key: string
  batchId: string
  source: ReaderSourceFile
  status: QueueStatus
  originalSize: number
  storedSize?: number
  error?: string
  savedWithoutReading?: boolean
  reading?: OldRecordReading
}

/** One row of old_received_records / old_release_records (kind-specific columns are in the index signature). */
interface OldRecordRow extends ReviewFields {
  id: string
  batch_id: string | null
  file_name: string
  source_zip_name: string | null
  // scripts/47; undefined until that script is run
  source_folder?: string | null
  file_url: string
  mime_type: string | null
  file_kind: ReaderFileKind
  original_size_bytes: number | null
  stored_size_bytes: number | null
  page_count: number | null
  document_type: string | null
  documents_found: string[] | null
  line_items: OldLineItem[] | null
  key_fields: OldKeyField[] | null
  raw_text: string | null
  ai_summary: string | null
  ai_model: string | null
  ai_error: string | null
  analyzed_at: string | null
  uploaded_by: string | null
  uploaded_by_name: string | null
  assigned_area?: string | null
  created_at: string
  updated_at: string
  [column: string]: unknown
}

type SortKey = "newest" | "oldest" | "document_date" | "amount"

const CONCURRENCY = 3
// Per pick / drop. Several folders can be added one after another, each up to this many files.
const MAX_FILES_PER_UPLOAD = 1000
const PAGE_SIZE_OPTIONS = [10, 25, 50, 100]
// A row still "processing" this long after its last update was interrupted (tab closed before the
// AI result was saved). The AI call itself is capped at ~60s on the server.
const STALE_PROCESSING_MS = 2 * 60 * 1000

const STATUS_LABEL: Record<QueueStatus, string> = {
  queued: "Waiting",
  reducing: "Reducing size",
  uploading: "Uploading",
  reading: "AI reading",
  done: "Done",
  error: "Failed",
}

const GROUP_LABEL: Record<OldFieldGroup, string> = {
  document: "Document",
  sale: "Sale",
  commission: "Commission",
  tax: "BIR 2307 / Receipt",
  deposit: "Deposit",
}

function formatPHP(amount: unknown): string {
  if (amount === null || amount === undefined || amount === "" || Number.isNaN(Number(amount))) return "—"
  return new Intl.NumberFormat("en-PH", { style: "currency", currency: "PHP", minimumFractionDigits: 2 }).format(
    Number(amount)
  )
}

function formatDate(iso: unknown): string {
  if (!iso || typeof iso !== "string") return "—"
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(iso) ? `${iso}T00:00:00` : iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleDateString("en-PH", { year: "numeric", month: "short", day: "numeric" })
}

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "—"
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleString("en-PH", { year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
}

function isMissingTableError(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false
  return (
    error.code === "42P01" ||
    error.code === "PGRST205" ||
    /does not exist|could not find the table/i.test(error.message || "")
  )
}

function sanitizeSearch(value: string): string {
  return value.replace(/[,()%*\\]/g, " ").replace(/\s+/g, " ").trim()
}

function newBatchId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID()
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16)
  })
}

function isEmptyValue(value: unknown): boolean {
  return value === null || value === undefined || value === ""
}

function formatFieldValue(spec: OldFieldSpec | undefined, value: unknown): string {
  if (isEmptyValue(value)) return "—"
  if (!spec) return String(value)
  if (spec.type === "number") return formatPHP(value)
  if (spec.type === "rate") return `${Number(value)}%`
  if (spec.type === "date") return formatDate(value)
  return String(value)
}

export function OldRecordsManager({ kind, role }: OldRecordsManagerProps) {
  const cfg = getOldRecordConfig(kind)
  const TABLE = cfg.table
  const { profile, user } = useAuth()
  const profileRef = useRef(profile)
  profileRef.current = profile
  const userRef = useRef(user)
  userRef.current = user

  const canDeleteAny = role === "super_admin" || role === "admin"
  const HeaderIcon = kind === "received" ? Inbox : Send

  const fieldByKey = useMemo(() => {
    const map = new Map<string, OldFieldSpec>()
    cfg.fields.forEach((f) => map.set(f.key, f))
    return map
  }, [cfg])

  const searchColumns = useMemo(
    () => [
      "file_name",
      "source_zip_name",
      "document_type",
      "ai_summary",
      "uploaded_by_name",
      "assigned_area",
      "raw_text",
      ...cfg.fields.filter((f) => f.type === "text").map((f) => f.key),
      ...cfg.extraSearchColumns,
    ],
    [cfg]
  )

  // ----- Records table state -----
  const [records, setRecords] = useState<OldRecordRow[]>([])
  const [totalCount, setTotalCount] = useState(0)
  const [loading, setLoading] = useState(true)
  const [tableMissing, setTableMissing] = useState(false)
  const [search, setSearch] = useState("")
  const [debouncedSearch, setDebouncedSearch] = useState("")
  const [docTypeFilter, setDocTypeFilter] = useState("all")
  const [areaFilter, setAreaFilter] = useState("all")
  const { areas: areaOptions, hasNoArea, reload: reloadAreas } = useReaderAreas(TABLE)
  const [statusFilter, setStatusFilter] = useState("all")
  const [sortKey, setSortKey] = useState<SortKey>("newest")
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(25)
  const [docTypes, setDocTypes] = useState<string[]>([])
  // Whether scripts/46 (Unreadable status + Verified tag) has been run
  const { reviewColumns, probeReviewColumns } = useReviewColumns(TABLE)
  const reviewReady = reviewColumns === "ready"
  // Whether scripts/47 (folder each file was uploaded from) has been run
  const { state: folderColumn, probe: probeFolderColumn } = useColumnReady(TABLE, "source_folder")
  const folderReady = folderColumn === "ready"
  const [verifyFilter, setVerifyFilter] = useState<VerifyFilter>("all")
  const [verifyingId, setVerifyingId] = useState<string | null>(null)
  const fetchSeqRef = useRef(0)

  // ----- Upload queue state -----
  const [queue, setQueue] = useState<QueueItem[]>([])
  const [expanding, setExpanding] = useState(false)
  const [dragActive, setDragActive] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const folderInputRef = useRef<HTMLInputElement>(null)
  // Several picks / drops can be opening at once (folders added one after another)
  const expandingCountRef = useRef(0)
  // Files already in the upload list, so adding the same folder twice does not upload it twice
  const queuedKeysRef = useRef<Set<string>>(new Set())
  const pendingRef = useRef<QueueItem[]>([])
  const activeWorkersRef = useRef(0)
  const batchStatsRef = useRef<
    Record<string, { total: number; done: number; failed: number; unreadable: number; folders: string[] }>
  >({})
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // ----- Row actions -----
  const [viewRow, setViewRow] = useState<OldRecordRow | null>(null)
  const [rereadingIds, setRereadingIds] = useState<Set<string>>(new Set())
  const [deleteRow, setDeleteRow] = useState<OldRecordRow | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [bulkProgress, setBulkProgress] = useState<{ label: string; done: number; failed: number; total: number } | null>(
    null
  )
  const bulkCancelRef = useRef(false)

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(sanitizeSearch(search)), 300)
    return () => clearTimeout(t)
  }, [search])

  useEffect(() => {
    setPage(1)
  }, [debouncedSearch, docTypeFilter, areaFilter, statusFilter, verifyFilter, sortKey, pageSize])

  const buildFilteredQuery = useCallback(
    (columns: string, withCount: boolean) => {
      let q: any = supabase
        .from(TABLE)
        .select(columns, withCount ? { count: "exact" } : undefined)
        .eq("is_deleted", false)
      if (debouncedSearch) {
        const s = `%${debouncedSearch}%`
        const columns = folderReady ? [...searchColumns, "source_folder"] : searchColumns
        q = q.or(columns.map((col) => `${col}.ilike.${s}`).join(","))
      }
      if (docTypeFilter !== "all") q = q.eq("document_type", docTypeFilter)
      q = applyAreaFilter(q, areaFilter)
      if (statusFilter !== "all") q = q.eq("status", statusFilter)
      if (reviewReady) q = applyVerifyFilter(q, verifyFilter)
      return q
    },
    [TABLE, debouncedSearch, docTypeFilter, areaFilter, statusFilter, searchColumns, reviewReady, verifyFilter, folderReady]
  )

  const fetchRecords = useCallback(async () => {
    const seq = ++fetchSeqRef.current
    setLoading(true)
    try {
      let q = buildFilteredQuery("*", true)
      if (sortKey === "oldest") q = q.order("created_at", { ascending: true })
      else if (sortKey === "document_date") q = q.order("document_date", { ascending: false, nullsFirst: false })
      else if (sortKey === "amount") q = q.order("amount", { ascending: false, nullsFirst: false })
      if (sortKey !== "oldest") q = q.order("created_at", { ascending: false })
      q = q.order("id", { ascending: true })

      const from = (page - 1) * pageSize
      const { data, error, count } = await q.range(from, from + pageSize - 1)
      if (seq !== fetchSeqRef.current) return
      if (error) {
        if (isMissingTableError(error)) {
          setTableMissing(true)
          setRecords([])
          setTotalCount(0)
          return
        }
        throw error
      }
      setTableMissing(false)
      setRecords((data || []) as OldRecordRow[])
      setTotalCount(count || 0)
    } catch (err: any) {
      if (seq !== fetchSeqRef.current) return
      console.error(`Failed to load ${cfg.title}:`, err)
      toast.error(err?.message || `Failed to load ${cfg.title}`)
    } finally {
      if (seq === fetchSeqRef.current) setLoading(false)
    }
  }, [buildFilteredQuery, sortKey, page, pageSize, cfg.title])

  const fetchDocTypes = useCallback(async () => {
    const { data, error } = await supabase
      .from(TABLE)
      .select("document_type")
      .eq("is_deleted", false)
      .not("document_type", "is", null)
      .limit(5000)
    if (error) return
    const unique = Array.from(new Set((data || []).map((r: any) => String(r.document_type)))).sort((a, b) =>
      a.localeCompare(b)
    )
    setDocTypes(unique)
  }, [TABLE])

  useEffect(() => {
    fetchRecords()
  }, [fetchRecords])

  useEffect(() => {
    fetchDocTypes()
  }, [fetchDocTypes])

  // Always refresh with the *current* filters, even from long-running upload workers
  const fetchRecordsRef = useRef(fetchRecords)
  fetchRecordsRef.current = fetchRecords
  const fetchDocTypesRef = useRef(fetchDocTypes)
  fetchDocTypesRef.current = fetchDocTypes
  const reloadAreasRef = useRef(reloadAreas)
  reloadAreasRef.current = reloadAreas

  const scheduleRefresh = useCallback(() => {
    if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current)
    refreshTimerRef.current = setTimeout(() => {
      fetchRecordsRef.current()
      fetchDocTypesRef.current()
      reloadAreasRef.current()
    }, 800)
  }, [])

  useEffect(
    () => () => {
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current)
    },
    []
  )

  const logAction = useCallback(
    (action: string, description: string, meta: Record<string, unknown>) => {
      const p = profileRef.current
      if (!p?.id) return
      logNotification(supabase, {
        action: `${cfg.logPrefix}_${action}`,
        user_uuid: p.id,
        user_name: p.full_name || p.first_name || p.email || p.id,
        user_email: p.email || userRef.current?.email || "",
        description,
        meta: JSON.stringify(meta),
      })
    },
    [cfg.logPrefix]
  )

  // ----- Upload pipeline -----
  const updateItem = useCallback((key: string, patch: Partial<QueueItem>) => {
    setQueue((prev) => prev.map((item) => (item.key === key ? { ...item, ...patch } : item)))
  }, [])

  const finishBatchIfComplete = useCallback(
    (batchId: string) => {
      const stats = batchStatsRef.current[batchId]
      if (!stats || stats.done + stats.failed < stats.total) return
      delete batchStatsRef.current[batchId]
      const read = stats.done - stats.unreadable
      if (stats.failed === 0 && stats.unreadable === 0)
        toast.success(`All ${read} file${read === 1 ? "" : "s"} uploaded and read.`)
      else
        toast.warning(
          `${read} of ${stats.total} file(s) read.${stats.unreadable ? ` ${stats.unreadable} unreadable.` : ""}${
            stats.failed ? ` ${stats.failed} need attention.` : ""
          } See the upload list.`
        )
      logAction(
        "uploaded",
        `${cfg.title}: uploaded ${stats.total} file(s) (${read} read by AI, ${stats.unreadable} unreadable, ${stats.failed} failed).`,
        { batch_id: batchId, ...stats }
      )
    },
    [cfg.title, logAction]
  )

  const processJob = useCallback(
    async (job: QueueItem) => {
      const { file, sourceZip } = job.source
      let recordId: string | null = null
      let ok = false
      let unreadable = false
      try {
        updateItem(job.key, { status: "reducing" })
        const prepared = await prepareReaderFile(file)

        updateItem(job.key, { status: "uploading", storedSize: prepared.storedSize })
        const fileUrl = await uploadReaderFile(prepared, cfg.storageCategory)

        const p = profileRef.current
        const { id: insertedId, error: insertError } = await insertReaderRow(supabase, TABLE, {
          batch_id: job.batchId,
          file_name: file.name,
          source_zip_name: sourceZip,
          source_folder: job.source.sourceFolder,
          file_url: fileUrl,
          mime_type: prepared.uploadMime,
          file_kind: prepared.fileKind,
          original_size_bytes: prepared.originalSize,
          stored_size_bytes: prepared.storedSize,
          page_count: prepared.pageCount,
          status: "processing",
          uploaded_by: p?.id || null,
          uploaded_by_name: p?.full_name || [p?.first_name, p?.last_name].filter(Boolean).join(" ") || p?.email || null,
          uploaded_by_role: p?.role || role,
          assigned_area: p?.assigned_area || null,
        })
        if (insertError || !insertedId) throw insertError || new Error("Could not save the file record")
        recordId = insertedId
        scheduleRefresh()

        updateItem(job.key, { status: "reading" })
        try {
          const { reading, model, saved } = await readOldRecordWithAi(kind, {
            recordId,
            fileName: file.name,
            fileKind: prepared.fileKind,
            pageCount: prepared.pageCount,
            images: prepared.aiImages,
            pdfText: prepared.pdfText,
          })
          unreadable = Boolean(reading.unreadable_reason)
          if (!saved) {
            // Server could not store it: save from the browser instead
            const res = await writeReaderColumns(
              supabase,
              TABLE,
              recordId,
              oldReadingToColumns(kind, reading, model),
              readingSaveStatuses(unreadable)
            )
            if (!res.ok) throw new Error(res.error || "Could not save the reading")
          }
          updateItem(job.key, { status: "done", reading })
          ok = true
        } catch (aiErr: any) {
          const message = aiErr?.message || "AI reading failed"
          if (!(aiErr instanceof OldRecordReadError && aiErr.savedByServer)) {
            const failure = failedTryUpdate(message, null, false)
            await writeReaderColumns(supabase, TABLE, recordId, failure.columns, failure.onlyStatuses)
          }
          updateItem(job.key, { status: "error", error: message, savedWithoutReading: true })
        }
      } catch (err: any) {
        console.error(`${cfg.title} job failed:`, file.name, err)
        if (isMissingTableError(err)) setTableMissing(true)
        updateItem(job.key, { status: "error", error: err?.message || "Upload failed" })
      } finally {
        const stats = batchStatsRef.current[job.batchId]
        if (stats) {
          if (ok) stats.done++
          else stats.failed++
          if (ok && unreadable) stats.unreadable++
        }
      }
    },
    [TABLE, cfg.storageCategory, cfg.title, kind, role, scheduleRefresh, updateItem]
  )

  const pump = useCallback(() => {
    while (activeWorkersRef.current < CONCURRENCY && pendingRef.current.length > 0) {
      const job = pendingRef.current.shift()!
      activeWorkersRef.current++
      processJob(job).finally(() => {
        activeWorkersRef.current--
        finishBatchIfComplete(job.batchId)
        scheduleRefresh()
        pump()
      })
    }
  }, [processJob, finishBatchIfComplete, scheduleRefresh])

  const beginExpanding = useCallback(() => {
    expandingCountRef.current++
    setExpanding(true)
  }, [])

  const endExpanding = useCallback(() => {
    expandingCountRef.current = Math.max(0, expandingCountRef.current - 1)
    setExpanding(expandingCountRef.current > 0)
  }, [])

  /**
   * Adds picked / dropped files to the upload list as one batch. Can run while earlier folders are
   * still opening or uploading, so several folders can be added one after another.
   * `alreadyCounted`: the caller already called beginExpanding (the drop handler does).
   */
  const handleFiles = useCallback(
    async (list: FileList | (File | ReaderPick)[] | null, alreadyCounted = false) => {
      // Copy now: the input is cleared below, which empties its live FileList
      const picks = list ? Array.from(list as ArrayLike<File | ReaderPick>) : []
      if (!alreadyCounted) beginExpanding()
      if (fileInputRef.current) fileInputRef.current.value = ""
      if (folderInputRef.current) folderInputRef.current.value = ""
      try {
        if (picks.length === 0) return
        if (tableMissing) {
          toast.error(`The ${cfg.title} table is not set up yet. Run the database script first.`)
          return
        }
        const { files, skipped } = await expandReaderSelection(picks)
        if (skipped.length > 0) {
          const preview = skipped.slice(0, 3).join("; ")
          toast.warning(`Skipped ${skipped.length} file(s): ${preview}${skipped.length > 3 ? "; …" : ""}`)
        }
        const { fresh, duplicates } = dropQueuedDuplicates(files, queuedKeysRef.current)
        if (duplicates > 0) {
          toast.info(
            `Skipped ${duplicates} file${duplicates === 1 ? "" : "s"} already in the upload list${
              fresh.length === 0 ? ": this was already added. To upload it again, use Clear list once it finishes" : ""
            }.`
          )
        }
        if (fresh.length === 0) {
          if (files.length === 0 && skipped.length === 0) toast.error("No images or PDFs found.")
          return
        }
        let accepted = fresh
        if (fresh.length > MAX_FILES_PER_UPLOAD) {
          accepted = fresh.slice(0, MAX_FILES_PER_UPLOAD)
          toast.warning(
            `Only the first ${MAX_FILES_PER_UPLOAD} of ${fresh.length} files were added. Add the rest (or each sub-folder) separately.`
          )
        }

        const batchId = newBatchId()
        const jobs: QueueItem[] = accepted.map((source, idx) => ({
          key: `${batchId}_${idx}`,
          batchId,
          source,
          status: "queued",
          originalSize: source.file.size,
        }))
        const folders = Array.from(
          new Set(accepted.map((f) => f.sourceFolder).filter((f): f is string => Boolean(f)))
        ).slice(0, 50)
        batchStatsRef.current[batchId] = { total: jobs.length, done: 0, failed: 0, unreadable: 0, folders }
        for (const source of accepted) queuedKeysRef.current.add(readerSourceKey(source))
        setQueue((prev) => [...prev, ...jobs])
        pendingRef.current.push(...jobs)
        const topFolders = Array.from(new Set(folders.map((f) => f.split("/")[0])))
        toast.info(
          `Added ${jobs.length} file${jobs.length === 1 ? "" : "s"}${
            topFolders.length === 1
              ? ` from ${shortFolderLabel(topFolders[0], 40)}`
              : topFolders.length > 1
                ? ` from ${topFolders.length} folders`
                : ""
          } to the upload list.`
        )
        pump()
      } catch (err: any) {
        console.error("Failed to read selection:", err)
        toast.error(err?.message || "Could not read the selected files")
      } finally {
        endExpanding()
      }
    },
    [beginExpanding, endExpanding, pump, tableMissing, cfg.title]
  )

  const retryQueueItem = (item: QueueItem) => {
    if (item.savedWithoutReading) return
    const stats = batchStatsRef.current[item.batchId]
    if (stats) stats.failed = Math.max(0, stats.failed - 1)
    else batchStatsRef.current[item.batchId] = {
        total: 1,
        done: 0,
        failed: 0,
        unreadable: 0,
        folders: item.source.sourceFolder ? [item.source.sourceFolder] : [],
      }
    const retry: QueueItem = { ...item, status: "queued", error: undefined }
    updateItem(item.key, { status: "queued", error: undefined })
    pendingRef.current.push(retry)
    pump()
  }

  const activeCount = queue.filter((q) => q.status !== "done" && q.status !== "error").length
  const doneCount = queue.filter((q) => q.status === "done").length
  const hasFolderUploads = queue.some((q) => Boolean(q.source.sourceFolder))
  const errorCount = queue.filter((q) => q.status === "error").length
  const unreadableCount = queue.filter((q) => q.status === "done" && q.reading?.unreadable_reason).length
  const isProcessing = activeCount > 0
  const queueProgress = queue.length > 0 ? Math.round(((doneCount + errorCount) / queue.length) * 100) : 0
  const savedBytes = queue.reduce(
    (sum, q) => sum + (q.storedSize !== undefined ? Math.max(0, q.originalSize - q.storedSize) : 0),
    0
  )

  const isBusy = isProcessing || Boolean(bulkProgress)
  useEffect(() => {
    if (!isBusy) return
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault()
      e.returnValue = ""
    }
    window.addEventListener("beforeunload", handler)
    return () => window.removeEventListener("beforeunload", handler)
  }, [isBusy])

  const clearFinished = () =>
    setQueue((prev) => {
      const left = prev.filter((q) => q.status !== "done" && q.status !== "error")
      // Cleared files can be added again later
      queuedKeysRef.current = new Set(left.map((q) => readerSourceKey(q.source)))
      return left
    })

  // ----- Re-read -----
  type RereadTarget = Pick<OldRecordRow, "id" | "file_url" | "file_kind" | "file_name">

  const markRereading = (id: string, on: boolean) =>
    setRereadingIds((prev) => {
      const next = new Set(prev)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })

  const refreshViewRow = async (id: string) => {
    const { data } = await supabase.from(TABLE).select("*").eq("id", id).maybeSingle()
    if (data) setViewRow((current) => (current?.id === id ? (data as OldRecordRow) : current))
  }

  /**
   * Re-reads one stored file with AI and saves the result. Returns the unreadable reason when the AI
   * could not read it. Throws (after marking the row failed) on error.
   */
  const rereadCore = async (row: RereadTarget): Promise<{ unreadable: string | null }> => {
    try {
      const input = await buildAiInputFromStoredFile(row.file_url, row.file_kind, row.file_name)
      const { reading, model, saved } = await readOldRecordWithAi(kind, {
        recordId: row.id,
        fileName: row.file_name,
        fileKind: row.file_kind,
        pageCount: input.pageCount,
        images: input.images,
        pdfText: input.text,
      })
      const unreadable = reading.unreadable_reason
      if (!saved) {
        const res = await writeReaderColumns(
          supabase,
          TABLE,
          row.id,
          oldReadingToColumns(kind, reading, model),
          readingSaveStatuses(Boolean(unreadable))
        )
        if (!res.ok) throw new Error(res.error || "Could not save the reading")
      }
      await refreshViewRow(row.id)
      return { unreadable }
    } catch (err: any) {
      const message = err?.message || "Re-read failed"
      if (!(err instanceof OldRecordReadError && err.savedByServer)) {
        // A failed re-read keeps an existing good reading; only unread rows become "failed"
        const failure = failedTryUpdate(message, null, false)
        await writeReaderColumns(supabase, TABLE, row.id, failure.columns, failure.onlyStatuses)
      }
      throw new Error(message)
    }
  }

  /** Finishes rows left "processing" by an interrupted upload; each is claimed atomically so it's read once. */
  const recoveringRef = useRef(false)
  const [recoveringCount, setRecoveringCount] = useState(0)
  const recoverStuckRows = async () => {
    if (recoveringRef.current) return
    recoveringRef.current = true
    try {
      const cutoff = new Date(Date.now() - STALE_PROCESSING_MS).toISOString()
      const loadStuck = (columns: string) =>
        supabase
          .from(TABLE)
          .select(columns)
          .eq("is_deleted", false)
          .eq("status", "processing")
          .lt("updated_at", cutoff)
          .order("created_at", { ascending: true })
          .limit(100)
      let { data, error } = await loadStuck("id, file_url, file_kind, file_name, ai_attempts")
      if (error && isReviewSchemaMissing(error)) ({ data, error } = await loadStuck("id, file_url, file_kind, file_name"))
      if (error || !data || data.length === 0) return
      const stuck = data as unknown as (RereadTarget & { ai_attempts?: number | null })[]
      setRecoveringCount(stuck.length)
      let next = 0
      const worker = async () => {
        while (next < stuck.length) {
          const row = stuck[next++]
          const attempts = Number(row.ai_attempts) || 0
          // Tried enough already: tag it unreadable instead of asking the AI again
          const giveUp = attempts >= MAX_AI_ATTEMPTS
          const { data: claimed } = await supabase
            .from(TABLE)
            .update(giveUp ? giveUpColumns(attempts) : { ai_error: null })
            .eq("id", row.id)
            .eq("status", "processing")
            .lt("updated_at", cutoff)
            .select("id")
          if (!giveUp && claimed && claimed.length > 0) {
            markRereading(row.id, true)
            try {
              await rereadCore(row)
            } catch {
              // stored as "failed" with the reason; user can Re-read
            } finally {
              markRereading(row.id, false)
            }
          }
          setRecoveringCount((n) => Math.max(0, n - 1))
          scheduleRefresh()
        }
      }
      await Promise.all([worker(), worker()])
    } finally {
      recoveringRef.current = false
      setRecoveringCount(0)
    }
  }
  const recoverStuckRowsRef = useRef(recoverStuckRows)
  recoverStuckRowsRef.current = recoverStuckRows

  useEffect(() => {
    recoverStuckRowsRef.current()
  }, [])

  const rereadRow = async (row: OldRecordRow) => {
    if (row.is_verified) {
      if (
        !window.confirm(
          `${row.file_name} is verified.\n\nRe-reading replaces the details the AI read and removes the Verified tag. Continue?`
        )
      ) {
        return
      }
      const res = await saveVerification(TABLE, row.id, false, { id: null, name: null })
      if (!res.ok) {
        toast.error(res.error || "Could not save")
        return
      }
      setViewRow((current) => (current?.id === row.id ? { ...current, ...res.columns } : current))
    }
    markRereading(row.id, true)
    try {
      const { unreadable } = await rereadCore(row)
      if (unreadable) toast.warning(`The AI could not read ${row.file_name}: ${unreadable}`)
      else toast.success(`Re-read ${row.file_name}`)
    } catch (err: any) {
      toast.error(err?.message || "Re-read failed")
    } finally {
      markRereading(row.id, false)
      fetchRecords()
      fetchDocTypes()
    }
  }

  const hasFilters =
    Boolean(debouncedSearch) ||
    docTypeFilter !== "all" ||
    areaFilter !== "all" ||
    statusFilter !== "all" ||
    (reviewReady && verifyFilter !== "all")

  /** Marks a file verified / unverified after a person checked it against the AI reading. */
  const toggleVerified = async (row: OldRecordRow, verified: boolean) => {
    const p = profileRef.current
    setVerifyingId(row.id)
    try {
      const res = await saveVerification(TABLE, row.id, verified, {
        id: p?.id,
        name: p?.full_name || [p?.first_name, p?.last_name].filter(Boolean).join(" ") || p?.email || null,
      })
      if (!res.ok) {
        toast.error(res.error || "Could not save")
        return
      }
      setViewRow((current) => (current?.id === row.id ? { ...current, ...res.columns } : current))
      setRecords((prev) => prev.map((r) => (r.id === row.id ? { ...r, ...res.columns } : r)))
      toast.success(verified ? "Marked as verified" : "Marked as unverified")
      logAction(verified ? "verified" : "unverified", `${cfg.title}: ${verified ? "verified" : "unverified"} ${row.file_name}`, {
        id: row.id,
        file_url: row.file_url,
      })
      scheduleRefresh()
    } finally {
      setVerifyingId(null)
    }
  }

  /** Re-reads every file matching the current search / filters (all pages, up to 5,000). */
  const rereadAllFiltered = async () => {
    if (bulkProgress || totalCount === 0) return
    // Verified files are never re-read in bulk; unreadable ones only when that status is picked
    const targets: RereadTarget[] = []
    for (let from = 0; targets.length < 5000; from += 1000) {
      let q = buildFilteredQuery("id, file_url, file_kind, file_name", false)
      if (statusFilter !== "unreadable") q = q.neq("status", "unreadable")
      if (reviewReady) q = q.eq("is_verified", false)
      const { data, error } = await q
        .order("created_at", { ascending: false })
        .order("id", { ascending: true })
        .range(from, from + 999)
      if (error) {
        toast.error(error.message || "Could not load the files")
        return
      }
      targets.push(...((data || []) as RereadTarget[]))
      if (!data || data.length < 1000) break
    }
    if (targets.length === 0) {
      toast.info("Nothing to re-read: verified and unreadable files are skipped.")
      return
    }
    const skipped = Math.max(0, totalCount - targets.length)
    const skippedNote = skipped
      ? `\n\n${skipped} verified or unreadable file${skipped === 1 ? " is" : "s are"} skipped.`
      : ""
    const scope = hasFilters ? " matching the current filters" : ""
    if (
      !window.confirm(
        `Re-read ${targets.length} file${targets.length === 1 ? "" : "s"}${scope} with AI?${skippedNote}\n\nTheir current readings will be replaced. Keep this tab open until it finishes.`
      )
    ) {
      return
    }

    bulkCancelRef.current = false
    let next = 0
    let done = 0
    let failed = 0
    setBulkProgress({ label: "Re-reading", done, failed, total: targets.length })
    const worker = async () => {
      while (!bulkCancelRef.current && next < targets.length) {
        const row = targets[next++]
        markRereading(row.id, true)
        try {
          await rereadCore(row)
          done++
        } catch {
          failed++
        } finally {
          markRereading(row.id, false)
          setBulkProgress({ label: "Re-reading", done, failed, total: targets.length })
          scheduleRefresh()
        }
      }
    }
    await Promise.all(Array.from({ length: CONCURRENCY }, worker))
    const stopped = bulkCancelRef.current
    setBulkProgress(null)
    fetchRecords()
    fetchDocTypes()
    if (failed === 0 && !stopped) toast.success(`Re-read all ${done} file(s).`)
    else
      toast.warning(
        `${stopped ? "Stopped. " : ""}Re-read ${done} of ${targets.length}${failed ? `, ${failed} failed` : ""}${
          stopped ? `, ${targets.length - done - failed} not started` : ""
        }.`
      )
    logAction("bulk_reread", `${cfg.title}: re-read ${done} of ${targets.length} file(s) with AI${failed ? ` (${failed} failed)` : ""}.`, {
      total: targets.length,
      done,
      failed,
      stopped,
    })
  }

  // ----- Delete -----
  const confirmDelete = async () => {
    if (!deleteRow) return
    setDeleting(true)
    try {
      const { error } = await supabase
        .from(TABLE)
        .update({ is_deleted: true, deleted_at: new Date().toISOString() })
        .eq("id", deleteRow.id)
      if (error) throw error
      logAction("deleted", `${cfg.title}: deleted ${deleteRow.file_name}`, { id: deleteRow.id, file_url: deleteRow.file_url })
      toast.success("File deleted")
      if (viewRow?.id === deleteRow.id) setViewRow(null)
      setDeleteRow(null)
      fetchRecords()
    } catch (err: any) {
      toast.error(err?.message || "Delete failed")
    } finally {
      setDeleting(false)
    }
  }

  const canDeleteRow = (row: OldRecordRow) => canDeleteAny || (Boolean(profile?.id) && row.uploaded_by === profile?.id)

  // ----- Pagination -----
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize))
  const currentPage = Math.min(page, totalPages)
  const rangeStart = totalCount === 0 ? 0 : (currentPage - 1) * pageSize + 1
  const rangeEnd = Math.min(totalCount, currentPage * pageSize)
  const pageNumbers = useMemo(() => {
    const pages: (number | "gap")[] = []
    const add = (n: number) => {
      if (n >= 1 && n <= totalPages && !pages.includes(n)) pages.push(n)
    }
    add(1)
    if (currentPage - 2 > 2) pages.push("gap")
    for (let n = currentPage - 1; n <= currentPage + 1; n++) add(n)
    if (currentPage + 2 < totalPages - 1) pages.push("gap")
    add(totalPages)
    return pages
  }, [currentPage, totalPages])

  // ----- Rendering helpers -----
  const renderLine = (row: OldRecordRow, line: OldTableLine, idx: number) => {
    const value = row[line.key]
    if (isEmptyValue(value)) return null
    const text = `${line.prefix || ""}${formatFieldValue(fieldByKey.get(line.key), value)}`
    const cls =
      line.emphasis === "strong"
        ? "text-slate-900 font-medium"
        : line.emphasis === "money"
          ? "text-emerald-700 font-semibold whitespace-nowrap"
          : line.emphasis === "muted"
            ? "text-xs text-slate-500"
            : "text-xs text-slate-700"
    return (
      <div key={`${line.key}-${idx}`} className={cls}>
        {text}
      </div>
    )
  }

  const queueSummary = (reading: OldRecordReading) => {
    const parts = [reading.document_type]
    for (const key of cfg.queueSummaryKeys) {
      const value = reading.fields[key]
      if (isEmptyValue(value)) continue
      parts.push(formatFieldValue(fieldByKey.get(key), value))
      if (parts.length >= 4) break
    }
    return parts.filter(Boolean).join(" · ") || reading.summary
  }

  const copyRawText = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      toast.success("Text copied")
    } catch {
      toast.error("Could not copy to the clipboard")
    }
  }

  const groupedFields = useMemo(() => {
    const groups: { group: OldFieldGroup; fields: OldFieldSpec[] }[] = []
    for (const f of cfg.fields) {
      let g = groups.find((x) => x.group === f.group)
      if (!g) {
        g = { group: f.group, fields: [] }
        groups.push(g)
      }
      g.fields.push(f)
    }
    return groups
  }, [cfg])

  const colCount = cfg.tableColumns.length + 5

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
        <div>
          <h1 className="text-2xl sm:text-3xl font-bold text-slate-900 flex items-center gap-2.5">
            <HeaderIcon className="h-7 w-7 text-indigo-600" />
            {cfg.title}
          </h1>
          <p className="text-sm text-slate-600 mt-1 max-w-3xl">{cfg.description}</p>
        </div>
        <Button
          onClick={() => {
            fetchRecords()
            fetchDocTypes()
            recoverStuckRows()
            probeReviewColumns()
            probeFolderColumn()
          }}
          variant="outline"
          disabled={loading}
        >
          <RefreshCw className={`h-4 w-4 mr-2 ${loading ? "animate-spin" : ""}`} />
          Refresh
        </Button>
      </div>

      {!tableMissing && reviewColumns === "missing" && <ReviewSchemaBanner />}

      {!tableMissing && folderColumn === "missing" && (
        <SetupScriptBanner
          title="Upload folders are not recorded yet"
          script="scripts/47-add-source-folder-to-readers.sql"
          detail="Each file will then show the folder it was uploaded from. (One script covers all three reader pages.)"
        />
      )}

      {tableMissing && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900 flex gap-3">
          <AlertCircle className="h-5 w-5 shrink-0 text-amber-600" />
          <div>
            <p className="font-semibold">Database table not set up yet</p>
            <p className="mt-0.5">
              Run <code className="rounded bg-amber-100 px-1">{cfg.sqlScript}</code> in the Supabase SQL Editor, then
              click Refresh. (One script creates the tables for both Old Received and Old Releases.)
            </p>
          </div>
        </div>
      )}

      {/* Uploader */}
      <div className="rounded-xl border bg-white shadow-sm p-4 sm:p-5 space-y-4">
        <div
          onDragOver={(e) => {
            e.preventDefault()
            setDragActive(true)
          }}
          onDragLeave={(e) => {
            e.preventDefault()
            setDragActive(false)
          }}
          onDrop={(e) => {
            e.preventDefault()
            setDragActive(false)
            // Opens dropped folders too (several at once), keeping each file's folder path.
            // Must start inside this handler: the drop data is cleared once it returns.
            const pending = collectDroppedFiles(e.dataTransfer)
            beginExpanding()
            pending
              .then((picks) => {
                if (picks.length === 0) {
                  endExpanding()
                  toast.error("No files found in what was dropped.")
                  return
                }
                return handleFiles(picks, true)
              })
              .catch((err) => {
                console.error("Could not open the dropped files:", err)
                endExpanding()
                toast.error("Could not open what was dropped. Try Add a folder instead.")
              })
          }}
          onClick={() => fileInputRef.current?.click()}
          className={`cursor-pointer rounded-xl border-2 border-dashed p-8 text-center transition-colors ${
            dragActive ? "border-indigo-500 bg-indigo-50" : "border-slate-300 bg-slate-50 hover:bg-slate-100"
          } ${tableMissing ? "opacity-60" : ""}`}
        >
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept="image/*,application/pdf,.pdf,.zip,application/zip,application/x-zip-compressed,.heic,.heif"
            className="hidden"
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => handleFiles(e.target.files)}
          />
          <input
            ref={folderInputRef}
            type="file"
            multiple
            className="hidden"
            {...({ webkitdirectory: "", directory: "" } as Record<string, string>)}
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => handleFiles(e.target.files)}
          />
          <div className="flex flex-col items-center gap-2">
            {expanding ? (
              <Loader2 className="h-10 w-10 animate-spin text-indigo-600" />
            ) : (
              <UploadCloud className="h-10 w-10 text-indigo-600" />
            )}
            <p className="text-base font-semibold text-slate-800">
              Drop images, PDFs, ZIPs or whole folders here, or click to browse
            </p>
            {expanding && (
              <p className="text-sm font-medium text-indigo-700">
                Opening files / unzipping… You can add more folders meanwhile.
              </p>
            )}
            <p className="text-xs text-slate-500">
              {kind === "received"
                ? "Developer vouchers, deposit slips, BIR 2307, ORs"
                : "Commission vouchers / slips, deposit slips"}{" "}
              · Multiple files · ZIPs are unzipped · Files are compressed before upload · Each file is read by AI
            </p>
            <UploaderAreaNote area={profile?.assigned_area} />
            <div className="flex flex-wrap justify-center gap-2 pt-1">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="bg-white"
                onClick={(e) => {
                  e.stopPropagation()
                  fileInputRef.current?.click()
                }}
              >
                <FileText className="h-4 w-4 mr-1.5" />
                Choose files
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="bg-white"
                onClick={(e) => {
                  e.stopPropagation()
                  folderInputRef.current?.click()
                }}
              >
                <FolderOpen className="h-4 w-4 mr-1.5" />
                {hasFolderUploads ? "Add another folder" : "Add a folder"}
              </Button>
            </div>
            <p className="text-xs text-slate-500 max-w-2xl">
              Several folders: add them one after another (each joins the upload list), pick a parent folder to include
              every folder inside it, or select several folders and drag them in together. The folder each file came
              from is recorded; files picked one by one have no folder (the browser does not share it).
            </p>
          </div>
        </div>

        {queue.length > 0 && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-sm text-slate-700">
                {isProcessing ? (
                  <span className="inline-flex items-center gap-1.5 font-medium text-indigo-700">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    Processing {doneCount + errorCount} of {queue.length}
                  </span>
                ) : (
                  <span className="font-medium text-slate-800">Finished {queue.length} file(s)</span>
                )}
                <span className="ml-2 text-slate-500">
                  · {doneCount - unreadableCount} read
                  {unreadableCount > 0 ? ` · ${unreadableCount} unreadable` : ""}
                  {errorCount > 0 ? ` · ${errorCount} failed` : ""}
                  {savedBytes > 0 ? ` · saved ${formatBytes(savedBytes)}` : ""}
                </span>
              </div>
              {!isProcessing && (
                <Button size="sm" variant="ghost" onClick={clearFinished}>
                  <X className="h-4 w-4 mr-1" />
                  Clear list
                </Button>
              )}
            </div>
            <div className="h-2 w-full rounded-full bg-slate-100 overflow-hidden">
              <div className="h-full bg-indigo-600 transition-all" style={{ width: `${queueProgress}%` }} />
            </div>
            <ReaderFolderProgress items={queue} />
            <div className="max-h-80 overflow-y-auto rounded-lg border divide-y">
              {queue.map((item) => {
                const kindIsPdf = item.source.file.name.toLowerCase().endsWith(".pdf")
                const busy = item.status !== "done" && item.status !== "error"
                return (
                  <div key={item.key} className="flex items-start gap-3 px-3 py-2 text-sm">
                    <div className="mt-0.5 shrink-0">
                      {kindIsPdf ? <FileText className="h-5 w-5 text-red-500" /> : <ImageIcon className="h-5 w-5 text-sky-600" />}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-x-2">
                        <span className="font-medium text-slate-800 truncate max-w-[22rem]" title={item.source.file.name}>
                          {item.source.file.name}
                        </span>
                        {item.source.sourceFolder ? (
                          <span
                            className="inline-flex items-center gap-1 text-xs text-slate-500"
                            title={item.source.sourceFolder}
                          >
                            <FolderOpen className="h-3 w-3" />
                            {shortFolderLabel(item.source.sourceFolder, 60)}
                          </span>
                        ) : (
                          item.source.sourceZip && (
                            <span className="inline-flex items-center gap-1 text-xs text-slate-500">
                              <FileArchive className="h-3 w-3" />
                              {item.source.sourceZip}
                            </span>
                          )
                        )}
                      </div>
                      <div className="text-xs text-slate-500">
                        {formatBytes(item.originalSize)}
                        {item.storedSize !== undefined && (
                          <>
                            {" → "}
                            {formatBytes(item.storedSize)}
                            {item.storedSize < item.originalSize &&
                              ` (−${Math.round((1 - item.storedSize / item.originalSize) * 100)}%)`}
                          </>
                        )}
                      </div>
                      {item.status === "done" && item.reading?.unreadable_reason && (
                        <div className="text-xs text-amber-700 mt-0.5">
                          Unreadable: {item.reading.unreadable_reason} (the AI will not read it again on its own)
                        </div>
                      )}
                      {item.status === "done" && item.reading && !item.reading.unreadable_reason && (
                        <div className="text-xs text-slate-700 mt-0.5">{queueSummary(item.reading)}</div>
                      )}
                      {item.status === "error" && (
                        <div className="text-xs text-red-600 mt-0.5">
                          {item.savedWithoutReading ? "Saved, but AI reading failed: " : ""}
                          {item.error}
                          {item.savedWithoutReading ? " (use Re-read in the table)" : ""}
                        </div>
                      )}
                    </div>
                    <div className="shrink-0 flex items-center gap-2">
                      {item.status === "error" && !item.savedWithoutReading && (
                        <Button size="sm" variant="outline" className="h-7 px-2" onClick={() => retryQueueItem(item)}>
                          <RotateCw className="h-3.5 w-3.5 mr-1" />
                          Retry
                        </Button>
                      )}
                      {item.status === "done" && item.reading?.unreadable_reason ? (
                        <Badge variant="outline" className="border-amber-300 bg-amber-50 text-amber-800">
                          <AlertTriangle className="h-3 w-3 mr-1" />
                          Unreadable
                        </Badge>
                      ) : (
                        <Badge
                          variant="outline"
                          className={
                            item.status === "done"
                              ? "border-emerald-300 bg-emerald-50 text-emerald-700"
                              : item.status === "error"
                                ? "border-red-300 bg-red-50 text-red-700"
                                : "border-indigo-200 bg-indigo-50 text-indigo-700"
                          }
                        >
                          {busy && item.status !== "queued" && <Loader2 className="h-3 w-3 mr-1 animate-spin" />}
                          {item.status === "done" && <CheckCircle2 className="h-3 w-3 mr-1" />}
                          {STATUS_LABEL[item.status]}
                        </Badge>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        )}
      </div>

      {/* Records */}
      <div className="rounded-xl border bg-white shadow-sm">
        <div className="p-4 sm:p-5 border-b flex flex-col lg:flex-row lg:items-center gap-3">
          <div className="relative flex-1 min-w-[14rem]">
            <Search className="h-4 w-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={
                kind === "received"
                  ? "Search developer, buyer, agent, voucher / OR no., bank, account, any text on the document…"
                  : "Search voucher no., agent, client, developer, bank, account, any text on the document…"
              }
              className="pl-9 bg-white"
            />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Select value={docTypeFilter} onValueChange={setDocTypeFilter}>
              <SelectTrigger className="w-[14rem] bg-white">
                <SelectValue placeholder="Document type" />
              </SelectTrigger>
              <SelectContent className="bg-white max-h-72">
                <SelectItem value="all">All document types</SelectItem>
                {docTypes.map((t) => (
                  <SelectItem key={t} value={t}>
                    {t}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <AreaFilterSelect value={areaFilter} onChange={setAreaFilter} areas={areaOptions} hasNoArea={hasNoArea} />
            <Select value={statusFilter} onValueChange={setStatusFilter}>
              <SelectTrigger className="w-[10rem] bg-white">
                <SelectValue placeholder="Status" />
              </SelectTrigger>
              <SelectContent className="bg-white">
                <SelectItem value="all">All statuses</SelectItem>
                <SelectItem value="completed">Read</SelectItem>
                <SelectItem value="processing">Reading</SelectItem>
                <SelectItem value="unreadable">Unreadable</SelectItem>
                <SelectItem value="failed">Failed</SelectItem>
              </SelectContent>
            </Select>
            {reviewReady && (
              <Select value={verifyFilter} onValueChange={(v) => setVerifyFilter(v as VerifyFilter)}>
                <SelectTrigger className="w-[11rem] bg-white">
                  <SelectValue placeholder="Verified" />
                </SelectTrigger>
                <SelectContent className="bg-white">
                  <SelectItem value="all">Verified & unverified</SelectItem>
                  <SelectItem value="verified">Verified</SelectItem>
                  <SelectItem value="unverified">Unverified</SelectItem>
                </SelectContent>
              </Select>
            )}
            <Select value={sortKey} onValueChange={(v) => setSortKey(v as SortKey)}>
              <SelectTrigger className="w-[12rem] bg-white">
                <SelectValue placeholder="Sort" />
              </SelectTrigger>
              <SelectContent className="bg-white">
                <SelectItem value="newest">Newest uploaded</SelectItem>
                <SelectItem value="oldest">Oldest uploaded</SelectItem>
                <SelectItem value="document_date">Document date</SelectItem>
                <SelectItem value="amount">Amount (highest)</SelectItem>
              </SelectContent>
            </Select>
            {hasFilters && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setSearch("")
                  setDocTypeFilter("all")
                  setAreaFilter("all")
                  setStatusFilter("all")
                  setVerifyFilter("all")
                }}
              >
                <X className="h-4 w-4 mr-1" />
                Clear
              </Button>
            )}
          </div>
        </div>

        <div className="px-4 sm:px-5 py-2 text-sm text-slate-600 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {loading && records.length > 0 && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {totalCount} file{totalCount === 1 ? "" : "s"}
            {hasFilters ? " matching" : ""}
          </div>
          {bulkProgress ? (
            <div className="flex items-center gap-2">
              <span className="inline-flex items-center gap-1.5 text-indigo-700 font-medium">
                <Loader2 className="h-4 w-4 animate-spin" />
                {bulkProgress.label} {bulkProgress.done + bulkProgress.failed} of {bulkProgress.total}
                {bulkProgress.failed > 0 ? ` · ${bulkProgress.failed} failed` : ""}
              </span>
              <Button size="sm" variant="outline" className="h-8" onClick={() => (bulkCancelRef.current = true)}>
                <X className="h-4 w-4 mr-1" />
                Stop
              </Button>
            </div>
          ) : (
            <Button
              size="sm"
              variant="outline"
              className="h-8 border-indigo-200 text-indigo-700 hover:bg-indigo-50"
              onClick={rereadAllFiltered}
              disabled={totalCount === 0 || tableMissing || isProcessing}
              title="Read every file in this list again with the latest AI rules (verified and unreadable files are skipped)"
            >
              <Sparkles className="h-4 w-4 mr-1.5" />
              Re-read {hasFilters ? "filtered" : "all"}
            </Button>
          )}
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-xs uppercase tracking-wide text-slate-600">
              <tr>
                <th className="px-4 py-2.5 text-left font-semibold">File</th>
                <th className="px-3 py-2.5 text-left font-semibold">Type</th>
                {cfg.tableColumns.map((col) => (
                  <th
                    key={col.header}
                    className={`px-3 py-2.5 font-semibold whitespace-nowrap ${col.align === "right" ? "text-right" : "text-left"}`}
                  >
                    {col.header}
                  </th>
                ))}
                <th className="px-3 py-2.5 text-left font-semibold min-w-[15rem]">AI Summary</th>
                <th className="px-3 py-2.5 text-left font-semibold">Uploaded</th>
                <th className="px-4 py-2.5 text-right font-semibold">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {loading && records.length === 0 ? (
                <tr>
                  <td colSpan={colCount} className="py-16 text-center text-slate-500">
                    <Loader2 className="h-6 w-6 animate-spin inline-block mr-2" />
                    Loading…
                  </td>
                </tr>
              ) : records.length === 0 ? (
                <tr>
                  <td colSpan={colCount} className="py-16 text-center text-slate-500">
                    {hasFilters ? "No files match your filters." : "No files yet. Upload files above to get started."}
                  </td>
                </tr>
              ) : (
                records.map((row) => {
                  const rereading = rereadingIds.has(row.id)
                  const url = formatS3Url(row.file_url)
                  const others = (row.documents_found || []).filter((d) => d !== row.document_type)
                  return (
                    <tr key={row.id} className="align-top hover:bg-slate-50/70">
                      <td className="px-4 py-3">
                        <button type="button" onClick={() => setViewRow(row)} className="flex items-start gap-2.5 text-left group">
                          {row.file_kind === "image" ? (
                            <img
                              src={url}
                              alt=""
                              loading="lazy"
                              className="h-11 w-11 shrink-0 rounded border object-cover bg-slate-100"
                            />
                          ) : (
                            <div className="h-11 w-11 shrink-0 rounded border bg-red-50 flex flex-col items-center justify-center">
                              <FileText className="h-5 w-5 text-red-500" />
                              <span className="text-[9px] font-semibold text-red-600">
                                {row.page_count ? `${row.page_count}p` : "PDF"}
                              </span>
                            </div>
                          )}
                          <div className="min-w-0">
                            <div
                              className="font-medium text-slate-800 group-hover:text-indigo-700 truncate max-w-[13rem]"
                              title={row.file_name}
                            >
                              {row.file_name}
                            </div>
                            {row.source_folder ? (
                              <div
                                className="text-xs text-slate-500 flex items-center gap-1 truncate max-w-[13rem]"
                                title={`Folder: ${row.source_folder}`}
                              >
                                <FolderOpen className="h-3 w-3 shrink-0" />
                                {shortFolderLabel(row.source_folder)}
                              </div>
                            ) : (
                              row.source_zip_name && (
                                <div className="text-xs text-slate-500 flex items-center gap-1 truncate max-w-[13rem]">
                                  <FileArchive className="h-3 w-3 shrink-0" />
                                  {row.source_zip_name}
                                </div>
                              )
                            )}
                            <div className="text-xs text-slate-400">{formatBytes(row.stored_size_bytes)}</div>
                          </div>
                        </button>
                      </td>
                      <td className="px-3 py-3">
                        {row.document_type ? (
                          <Badge variant="outline" className="border-indigo-200 bg-indigo-50 text-indigo-700 whitespace-nowrap">
                            {row.document_type}
                          </Badge>
                        ) : (
                          <span className="text-slate-400">—</span>
                        )}
                        {others.length > 0 && <div className="text-[11px] text-slate-500 mt-1">+ {others.join(", ")}</div>}
                        <ReviewTag row={row} reviewReady={reviewReady} onClick={() => setViewRow(row)} />
                      </td>
                      {cfg.tableColumns.map((col) => {
                        const lines = col.lines.map((line, i) => renderLine(row, line, i)).filter(Boolean)
                        return (
                          <td key={col.header} className={`px-3 py-3 ${col.align === "right" ? "text-right" : ""}`}>
                            {lines.length > 0 ? lines : <span className="text-slate-400">—</span>}
                          </td>
                        )
                      })}
                      <td className="px-3 py-3">
                        {rereading ||
                        (row.status === "processing" &&
                          Date.now() - new Date(row.updated_at || row.created_at).getTime() < STALE_PROCESSING_MS) ? (
                          <span className="inline-flex items-center gap-1.5 text-xs text-indigo-700">
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            Reading…
                          </span>
                        ) : row.status === "processing" ? (
                          <span className="text-xs text-amber-700">
                            <AlertCircle className="h-3.5 w-3.5 inline mr-1" />
                            Reading was interrupted. {recoveringCount > 0 ? "Finishing now…" : "Click Re-read."}
                          </span>
                        ) : row.status === "failed" ? (
                          <span className="text-xs text-red-600">
                            <AlertCircle className="h-3.5 w-3.5 inline mr-1" />
                            {row.ai_error || "AI reading failed"}
                          </span>
                        ) : row.status === "unreadable" ? (
                          <span className="text-xs text-amber-700">
                            <AlertTriangle className="h-3.5 w-3.5 inline mr-1" />
                            {row.unreadable_reason || "The AI could not read this file."}
                          </span>
                        ) : (
                          <p className="text-xs text-slate-700 line-clamp-3" title={row.ai_summary || ""}>
                            {row.ai_summary || "—"}
                          </p>
                        )}
                      </td>
                      <td className="px-3 py-3 whitespace-nowrap">
                        <div className="text-slate-800 text-xs font-medium">{row.uploaded_by_name || "—"}</div>
                        <AreaBadge area={row.assigned_area} />
                        <div className="text-xs text-slate-500">{formatDateTime(row.created_at)}</div>
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex justify-end gap-1">
                          <Button size="sm" variant="outline" className="h-8 px-2" onClick={() => setViewRow(row)} title="View">
                            <Eye className="h-4 w-4" />
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-8 px-2"
                            onClick={() => rereadRow(row)}
                            disabled={rereading}
                            title="Re-read with AI"
                          >
                            {rereading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
                          </Button>
                          {canDeleteRow(row) && (
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-8 px-2 text-red-600 hover:text-red-700"
                              onClick={() => setDeleteRow(row)}
                              title="Delete"
                            >
                              <Trash2 className="h-4 w-4" />
                            </Button>
                          )}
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
        <div className="flex flex-col sm:flex-row items-center justify-between gap-3 border-t px-4 sm:px-5 py-3 text-sm">
          <div className="flex items-center gap-2 text-slate-600">
            <span>
              Showing {rangeStart}–{rangeEnd} of {totalCount}
            </span>
            <Select value={String(pageSize)} onValueChange={(v) => setPageSize(Number(v))}>
              <SelectTrigger className="h-8 w-[5.5rem] bg-white">
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="bg-white">
                {PAGE_SIZE_OPTIONS.map((n) => (
                  <SelectItem key={n} value={String(n)}>
                    {n} / page
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="flex items-center gap-1">
            <Button size="sm" variant="outline" className="h-8 px-2" disabled={currentPage <= 1} onClick={() => setPage(1)}>
              <ChevronsLeft className="h-4 w-4" />
            </Button>
            <Button
              size="sm"
              variant="outline"
              className="h-8 px-2"
              disabled={currentPage <= 1}
              onClick={() => setPage(currentPage - 1)}
            >
              <ChevronLeft className="h-4 w-4" />
            </Button>
            {pageNumbers.map((n, i) =>
              n === "gap" ? (
                <span key={`gap-${i}`} className="px-1 text-slate-400">
                  …
                </span>
              ) : (
                <Button
                  key={n}
                  size="sm"
                  variant={n === currentPage ? "default" : "outline"}
                  className={`h-8 min-w-8 px-2 ${n === currentPage ? "bg-[#001f3f] text-white" : ""}`}
                  onClick={() => setPage(n)}
                >
                  {n}
                </Button>
              )
            )}
            <Button
              size="sm"
              variant="outline"
              className="h-8 px-2"
              disabled={currentPage >= totalPages}
              onClick={() => setPage(currentPage + 1)}
            >
              <ChevronRight className="h-4 w-4" />
            </Button>
            <Button
              size="sm"
              variant="outline"
              className="h-8 px-2"
              disabled={currentPage >= totalPages}
              onClick={() => setPage(totalPages)}
            >
              <ChevronsRight className="h-4 w-4" />
            </Button>
          </div>
        </div>
      </div>

      {/* View dialog */}
      <Dialog open={Boolean(viewRow)} onOpenChange={(open) => !open && setViewRow(null)}>
        <DialogContent className="bg-white max-w-6xl w-[96vw] max-h-[94vh] overflow-y-auto">
          {viewRow && (
            <>
              <DialogHeader>
                <DialogTitle className="text-[#001f3f] flex items-center gap-2 pr-8">
                  {viewRow.file_kind === "pdf" ? (
                    <FileText className="h-5 w-5 text-red-500 shrink-0" />
                  ) : (
                    <ImageIcon className="h-5 w-5 text-sky-600 shrink-0" />
                  )}
                  <span className="truncate">{viewRow.file_name}</span>
                </DialogTitle>
              </DialogHeader>
              <div className="grid grid-cols-1 lg:grid-cols-5 gap-5">
                <div className="lg:col-span-3 min-w-0">
                  <AttachmentViewer
                    key={viewRow.id}
                    src={formatS3Url(viewRow.file_url)}
                    storageKey={viewRow.file_url}
                    fileKind={viewRow.file_kind}
                    fileName={viewRow.file_name}
                    className="h-[72vh]"
                  />
                </div>
                <div className="lg:col-span-2 space-y-4">
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" variant="outline" asChild>
                      <a href={formatS3Url(viewRow.file_url)} target="_blank" rel="noopener noreferrer">
                        <ExternalLink className="h-4 w-4 mr-1.5" />
                        Open file
                      </a>
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => rereadRow(viewRow)}
                      disabled={rereadingIds.has(viewRow.id)}
                    >
                      {rereadingIds.has(viewRow.id) ? (
                        <Loader2 className="h-4 w-4 mr-1.5 animate-spin" />
                      ) : (
                        <Sparkles className="h-4 w-4 mr-1.5" />
                      )}
                      Re-read with AI
                    </Button>
                    {canDeleteRow(viewRow) && (
                      <Button
                        size="sm"
                        variant="outline"
                        className="text-red-600 hover:text-red-700"
                        onClick={() => setDeleteRow(viewRow)}
                      >
                        <Trash2 className="h-4 w-4 mr-1.5" />
                        Delete
                      </Button>
                    )}
                  </div>

                  <ReviewPanel
                    row={viewRow}
                    reviewReady={reviewReady}
                    readingNow={
                      rereadingIds.has(viewRow.id) ||
                      (viewRow.status === "processing" &&
                        Date.now() - new Date(viewRow.updated_at || viewRow.created_at).getTime() < STALE_PROCESSING_MS)
                    }
                    interrupted={viewRow.status === "processing"}
                    verifying={verifyingId === viewRow.id}
                    onVerify={(verified) => toggleVerified(viewRow, verified)}
                  />

                  <div className="rounded-lg border bg-indigo-50/60 p-3">
                    <div className="text-xs font-semibold uppercase tracking-wide text-indigo-700 mb-1 flex items-center gap-1">
                      <Sparkles className="h-3.5 w-3.5" />
                      AI Summary
                    </div>
                    <p className="text-sm text-slate-800">{viewRow.ai_summary || "—"}</p>
                    {(viewRow.documents_found?.length || 0) > 0 && (
                      <div className="mt-2 flex flex-wrap gap-1">
                        {viewRow.documents_found!.map((d) => (
                          <Badge key={d} variant="outline" className="border-indigo-200 bg-white text-indigo-700 text-[11px]">
                            {d}
                          </Badge>
                        ))}
                      </div>
                    )}
                  </div>

                  {groupedFields.map(({ group, fields }) => {
                    const filled = fields.filter((f) => !isEmptyValue(viewRow[f.key]))
                    if (filled.length === 0) return null
                    return (
                      <div key={group}>
                        <div className="text-xs font-semibold uppercase tracking-wide text-slate-600 mb-1.5">
                          {GROUP_LABEL[group]}
                        </div>
                        <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm rounded-lg border p-3">
                          {filled.map((f) => (
                            <div key={f.key} className="min-w-0">
                              <dt className="text-xs text-slate-500">{f.label}</dt>
                              <dd className="text-slate-900 font-medium break-words">{formatFieldValue(f, viewRow[f.key])}</dd>
                            </div>
                          ))}
                        </dl>
                      </div>
                    )
                  })}

                  {(viewRow.line_items?.length || 0) > 0 && (
                    <div>
                      <div className="text-xs font-semibold uppercase tracking-wide text-slate-600 mb-1.5">
                        Table rows on the document ({viewRow.line_items!.length})
                      </div>
                      <div className="rounded-lg border overflow-x-auto">
                        <table className="w-full text-xs">
                          <thead className="bg-slate-50 text-slate-600">
                            <tr>
                              <th className="px-2 py-1.5 text-left font-semibold">Buyer</th>
                              <th className="px-2 py-1.5 text-left font-semibold">Project / Unit</th>
                              <th className="px-2 py-1.5 text-left font-semibold">Agent</th>
                              <th className="px-2 py-1.5 text-left font-semibold">Tranche</th>
                              <th className="px-2 py-1.5 text-right font-semibold">Amount</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y">
                            {viewRow.line_items!.map((li, i) => (
                              <tr key={i} className="align-top">
                                <td className="px-2 py-1.5">
                                  <div className="text-slate-900">{li.buyer || "—"}</div>
                                  {li.reservation_date && (
                                    <div className="text-slate-500">Res. {formatDate(li.reservation_date)}</div>
                                  )}
                                  {li.description && <div className="text-slate-500">{li.description}</div>}
                                </td>
                                <td className="px-2 py-1.5">
                                  <div>{li.project || "—"}</div>
                                  {li.unit && <div className="text-slate-500">{li.unit}</div>}
                                </td>
                                <td className="px-2 py-1.5">{li.agent || "—"}</td>
                                <td className="px-2 py-1.5">{li.tranche || "—"}</td>
                                <td className="px-2 py-1.5 text-right whitespace-nowrap font-medium">{formatPHP(li.amount)}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}

                  {(viewRow.key_fields?.length || 0) > 0 && (
                    <div>
                      <div className="text-xs font-semibold uppercase tracking-wide text-slate-600 mb-1.5">
                        Other details found
                      </div>
                      <div className="rounded-lg border divide-y text-sm">
                        {viewRow.key_fields!.map((kf, i) => (
                          <div key={`${kf.label}-${i}`} className="flex gap-3 px-3 py-1.5">
                            <span className="text-slate-500 w-2/5 shrink-0">{kf.label}</span>
                            <span className="text-slate-900 break-words">{kf.value}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {viewRow.raw_text && (
                    <details className="rounded-lg border">
                      <summary className="cursor-pointer px-3 py-2 text-xs font-semibold uppercase tracking-wide text-slate-600">
                        Full text read from the document
                      </summary>
                      <div className="border-t p-3 space-y-2">
                        <Button size="sm" variant="outline" className="h-7" onClick={() => copyRawText(viewRow.raw_text!)}>
                          <Copy className="h-3.5 w-3.5 mr-1.5" />
                          Copy text
                        </Button>
                        <pre className="whitespace-pre-wrap break-words text-xs text-slate-800 max-h-80 overflow-y-auto font-mono">
                          {viewRow.raw_text}
                        </pre>
                      </div>
                    </details>
                  )}

                  <div className="text-xs text-slate-500 space-y-0.5 border-t pt-3">
                    <div>
                      Uploaded by {viewRow.uploaded_by_name || "—"}
                      {viewRow.assigned_area ? ` · ${viewRow.assigned_area} area` : " · No area"} ·{" "}
                      {formatDateTime(viewRow.created_at)}
                    </div>
                    <div>
                      Size {formatBytes(viewRow.stored_size_bytes)}
                      {viewRow.original_size_bytes ? ` (original ${formatBytes(viewRow.original_size_bytes)})` : ""}
                      {viewRow.page_count && viewRow.file_kind === "pdf" ? ` · ${viewRow.page_count} page(s)` : ""}
                    </div>
                    {viewRow.source_folder && <div className="break-all">Folder: {viewRow.source_folder}</div>}
                    {viewRow.source_zip_name && <div>From ZIP: {viewRow.source_zip_name}</div>}
                    {viewRow.analyzed_at && (
                      <div>
                        Read {formatDateTime(viewRow.analyzed_at)}
                        {viewRow.ai_model ? ` · ${viewRow.ai_model}` : ""}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </>
          )}
        </DialogContent>
      </Dialog>

      {/* Delete confirmation */}
      <AlertDialog open={Boolean(deleteRow)} onOpenChange={(open) => !open && !deleting && setDeleteRow(null)}>
        <AlertDialogContent className="bg-white">
          <AlertDialogHeader>
            <AlertDialogTitle className="text-[#001f3f] flex items-center gap-2">
              <Trash2 className="h-5 w-5 text-red-600" />
              Delete this file?
            </AlertDialogTitle>
            <AlertDialogDescription>
              {deleteRow?.file_name} and what the AI read from it will be removed from {cfg.title}.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault()
                confirmDelete()
              }}
              disabled={deleting}
              className="bg-red-600 hover:bg-red-700 text-white"
            >
              {deleting && <Loader2 className="h-4 w-4 mr-1.5 animate-spin" />}
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
