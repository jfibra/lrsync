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
  readAttachmentWithAi,
  readingToColumns,
  AttachmentReadError,
  matchSaleForRecord,
  uploadReaderFile,
  type ReaderFileKind,
  type ReaderSourceFile,
  collectDroppedFiles,
  dropQueuedDuplicates,
  readerSourceKey,
  shortFolderLabel,
  type ReaderPick,
} from "@/lib/attachment-reader"
import type { AttachmentKeyField, AttachmentReading } from "@/lib/attachment-reading"
import { manualSaleColumns, type LrSaleCandidate, type SaleMatchResult, type SaleMatchStatus } from "@/lib/attachment-sale-match"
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
  Eye,
  ExternalLink,
  FileArchive,
  FileText,
  FolderOpen,
  Image as ImageIcon,
  Link2,
  Link2Off,
  Loader2,
  RefreshCw,
  RotateCw,
  ScanText,
  Search,
  Sparkles,
  Trash2,
  UploadCloud,
  UserCheck,
  X,
} from "lucide-react"
import { toast } from "sonner"

type StaffRole = "super_admin" | "admin" | "secretary"

interface AttachmentsReaderManagerProps {
  role: StaffRole
}

type QueueStatus = "queued" | "reducing" | "uploading" | "reading" | "matching" | "done" | "error"

interface QueueItem {
  key: string
  batchId: string
  source: ReaderSourceFile
  status: QueueStatus
  originalSize: number
  storedSize?: number
  error?: string
  savedWithoutReading?: boolean
  reading?: AttachmentReading
  saleMatch?: SaleMatchResult
}

interface ReadingRow extends ReviewFields {
  id: string
  batch_id: string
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
  buyer_name: string | null
  developer_name: string | null
  project_name: string | null
  property_details: string | null
  agent_name: string | null
  tcp: number | null
  amount: number | null
  broker_share: number | null
  commission_rate: number | null
  reference_number: string | null
  document_date: string | null
  tin: string | null
  bank_name: string | null
  ai_summary: string | null
  ai_extracted: (AttachmentReading & { key_fields?: AttachmentKeyField[] }) | null
  ai_model: string | null
  ai_error: string | null
  analyzed_at: string | null
  uploaded_by: string | null
  uploaded_by_name: string | null
  uploaded_by_role: string | null
  assigned_area?: string | null
  created_at: string
  updated_at: string
  // LR sale link (scripts/44); undefined until that migration is run
  sale_match_status?: SaleMatchStatus | null
  sale_match_method?: "auto" | "manual" | null
  sale_match_score?: number | null
  sale_match_note?: string | null
  sale_match_candidates?: LrSaleCandidate[] | null
  sale_matched_at?: string | null
  lr_sales_id?: string | null
  lr_agent_id?: string | null
  lr_agent_name?: string | null
  lr_client_name?: string | null
  lr_developer?: string | null
  lr_project?: string | null
  lr_unit?: string | null
  lr_tcp?: number | null
  lr_reservation_date?: string | null
  lr_sale_status?: string | null
}

type SaleFilter = "all" | "matched" | "possible" | "not_found" | "unchecked"

type SortKey = "newest" | "oldest" | "document_date" | "tcp" | "broker_share"

const TABLE = "sales_attachment_readings"
const CONCURRENCY = 3
// Per pick / drop. Several folders can be added one after another, each up to this many files.
const MAX_FILES_PER_UPLOAD = 1000
const PAGE_SIZE_OPTIONS = [10, 25, 50, 100]
// A row still "processing" this long after its last update was interrupted (tab closed / refreshed
// before the AI result was saved). The AI call itself is capped at ~60s on the server.
const STALE_PROCESSING_MS = 2 * 60 * 1000

const STATUS_LABEL: Record<QueueStatus, string> = {
  queued: "Waiting",
  reducing: "Reducing size",
  uploading: "Uploading",
  reading: "AI reading",
  matching: "Finding sale",
  done: "Done",
  error: "Failed",
}

function formatPHP(amount: number | null | undefined): string {
  if (amount === null || amount === undefined || Number.isNaN(Number(amount))) return "—"
  return new Intl.NumberFormat("en-PH", { style: "currency", currency: "PHP", minimumFractionDigits: 2 }).format(
    Number(amount)
  )
}

function formatDate(iso: string | null | undefined): string {
  if (!iso) return "—"
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(iso) ? `${iso}T00:00:00` : iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleDateString("en-PH", { year: "numeric", month: "short", day: "numeric" })
}

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "—"
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleString("en-PH", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  })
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

export function AttachmentsReaderManager({ role }: AttachmentsReaderManagerProps) {
  const { profile, user } = useAuth()
  const profileRef = useRef(profile)
  profileRef.current = profile
  const userRef = useRef(user)
  userRef.current = user

  const canDeleteAny = role === "super_admin" || role === "admin"

  // ----- Records table state -----
  const [records, setRecords] = useState<ReadingRow[]>([])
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
  const [saleFilter, setSaleFilter] = useState<SaleFilter>("all")
  // Whether scripts/44 (LR sale link columns) has been run
  const [saleColumns, setSaleColumns] = useState<"unknown" | "ready" | "missing">("unknown")
  const saleReady = saleColumns === "ready"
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
  const [viewRow, setViewRow] = useState<ReadingRow | null>(null)
  const [rereadingIds, setRereadingIds] = useState<Set<string>>(new Set())
  const [deleteRow, setDeleteRow] = useState<ReadingRow | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [bulkProgress, setBulkProgress] = useState<{
    label: string
    done: number
    failed: number
    total: number
  } | null>(null)
  const bulkCancelRef = useRef(false)
  const [matchingIds, setMatchingIds] = useState<Set<string>>(new Set())

  const probeSaleColumns = useCallback(async () => {
    const { error } = await supabase.from(TABLE).select("sale_match_status").limit(1)
    setSaleColumns(error ? "missing" : "ready")
  }, [])

  useEffect(() => {
    probeSaleColumns()
  }, [probeSaleColumns])

  const saleColumnsRef = useRef(saleColumns)
  saleColumnsRef.current = saleColumns

  const markMatching = (id: string, on: boolean) =>
    setMatchingIds((prev) => {
      const next = new Set(prev)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })

  /** Server links the record to an LR sale (agent + LR sales ID) and saves it. Never throws. */
  const runSaleMatch = useCallback(async (recordId: string, force: boolean) => {
    if (saleColumnsRef.current === "missing") return null
    markMatching(recordId, true)
    try {
      const res = await matchSaleForRecord(recordId, force)
      if (res.migrationMissing) setSaleColumns("missing")
      return res
    } finally {
      markMatching(recordId, false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const refreshViewRow = async (id: string) => {
    const { data } = await supabase.from(TABLE).select("*").eq("id", id).maybeSingle()
    if (data) setViewRow((current) => (current?.id === id ? (data as ReadingRow) : current))
  }

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(sanitizeSearch(search)), 300)
    return () => clearTimeout(t)
  }, [search])

  useEffect(() => {
    setPage(1)
  }, [debouncedSearch, docTypeFilter, areaFilter, statusFilter, saleFilter, verifyFilter, sortKey, pageSize])

  const buildFilteredQuery = useCallback(
    (columns: string, withCount: boolean) => {
      let q: any = supabase
        .from(TABLE)
        .select(columns, withCount ? { count: "exact" } : undefined)
        .eq("is_deleted", false)
      if (debouncedSearch) {
        const s = `%${debouncedSearch}%`
        q = q.or(
          [
            "file_name",
            "source_zip_name",
            ...(folderReady ? ["source_folder"] : []),
            "document_type",
            "buyer_name",
            "developer_name",
            "project_name",
            "property_details",
            "agent_name",
            "reference_number",
            "tin",
            "ai_summary",
            "uploaded_by_name",
            "assigned_area",
            ...(saleReady ? ["lr_agent_name", "lr_sales_id", "lr_client_name"] : []),
          ]
            .map((col) => `${col}.ilike.${s}`)
            .join(",")
        )
      }
      if (docTypeFilter !== "all") q = q.eq("document_type", docTypeFilter)
      q = applyAreaFilter(q, areaFilter)
      if (statusFilter !== "all") q = q.eq("status", statusFilter)
      if (saleReady && saleFilter !== "all") {
        if (saleFilter === "unchecked") q = q.is("sale_match_status", null).not("buyer_name", "is", null)
        else if (saleFilter === "not_found") q = q.in("sale_match_status", ["not_found", "error"])
        else q = q.eq("sale_match_status", saleFilter)
      }
      if (reviewReady) q = applyVerifyFilter(q, verifyFilter)
      return q
    },
    [debouncedSearch, docTypeFilter, areaFilter, statusFilter, saleFilter, saleReady, reviewReady, verifyFilter, folderReady]
  )

  const fetchRecords = useCallback(async () => {
    const seq = ++fetchSeqRef.current
    setLoading(true)
    try {
      let q = buildFilteredQuery("*", true)

      if (sortKey === "oldest") q = q.order("created_at", { ascending: true })
      else if (sortKey === "document_date") q = q.order("document_date", { ascending: false, nullsFirst: false })
      else if (sortKey === "tcp") q = q.order("tcp", { ascending: false, nullsFirst: false })
      else if (sortKey === "broker_share") q = q.order("broker_share", { ascending: false, nullsFirst: false })
      if (sortKey !== "newest" && sortKey !== "oldest") q = q.order("created_at", { ascending: false })
      if (sortKey === "newest") q = q.order("created_at", { ascending: false })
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
      setRecords((data || []) as ReadingRow[])
      setTotalCount(count || 0)
    } catch (err: any) {
      if (seq !== fetchSeqRef.current) return
      console.error("Failed to load attachment readings:", err)
      toast.error(err?.message || "Failed to load attachment readings")
    } finally {
      if (seq === fetchSeqRef.current) setLoading(false)
    }
  }, [buildFilteredQuery, sortKey, page, pageSize])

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
  }, [])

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

  const autoMatchStartedRef = useRef(false)
  useEffect(() => {
    if (saleColumns !== "ready" || autoMatchStartedRef.current) return
    autoMatchStartedRef.current = true
    ;(async () => {
      const { data, error } = await supabase
        .from(TABLE)
        .select("id")
        .eq("is_deleted", false)
        .eq("status", "completed")
        .is("sale_match_status", null)
        .order("created_at", { ascending: false })
        .limit(300)
      if (error || !data || data.length === 0) return
      let next = 0
      const worker = async () => {
        while (next < data.length) {
          const { id } = data[next++] as { id: string }
          await runSaleMatch(id, false)
          scheduleRefresh()
        }
      }
      await Promise.all([worker(), worker(), worker()])
    })()
  }, [saleColumns, runSaleMatch, scheduleRefresh])

  // ----- Upload pipeline -----
  const updateItem = useCallback((key: string, patch: Partial<QueueItem>) => {
    setQueue((prev) => prev.map((item) => (item.key === key ? { ...item, ...patch } : item)))
  }, [])

  const finishBatchIfComplete = useCallback((batchId: string) => {
    const stats = batchStatsRef.current[batchId]
    if (!stats || stats.done + stats.failed < stats.total) return
    delete batchStatsRef.current[batchId]
    const read = stats.done - stats.unreadable
    if (stats.failed === 0 && stats.unreadable === 0) {
      toast.success(`All ${read} attachment${read === 1 ? "" : "s"} uploaded and read.`)
    } else {
      toast.warning(
        `${read} of ${stats.total} attachment(s) read.${stats.unreadable ? ` ${stats.unreadable} unreadable.` : ""}${
          stats.failed ? ` ${stats.failed} need attention.` : ""
        } See the upload list.`
      )
    }
    const p = profileRef.current
    const u = userRef.current
    if (p?.id) {
      logNotification(supabase, {
        action: "attachment_reader_uploaded",
        user_uuid: p.id,
        user_name: p.full_name || p.first_name || p.email || p.id,
        user_email: p.email || u?.email || "",
        description: `Attachments Reader: uploaded ${stats.total} file(s) (${read} read by AI, ${stats.unreadable} unreadable, ${stats.failed} failed).`,
        meta: JSON.stringify({
          batch_id: batchId,
          total: stats.total,
          read,
          unreadable: stats.unreadable,
          failed: stats.failed,
          folders: stats.folders,
        }),
      })
    }
  }, [])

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
        const fileUrl = await uploadReaderFile(prepared)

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
          const { reading, model, saved } = await readAttachmentWithAi({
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
              readingToColumns(reading, model),
              readingSaveStatuses(unreadable)
            )
            if (!res.ok) throw new Error(res.error || "Could not save the reading")
          }
          // Link to the agent's LR sale (records "no buyer" too, so every file says whether it can be linked)
          let saleMatch: SaleMatchResult | undefined
          if (!unreadable && saleColumnsRef.current !== "missing") {
            updateItem(job.key, { status: "matching", reading })
            saleMatch = (await runSaleMatch(recordId, false))?.match
          }
          updateItem(job.key, { status: "done", reading, saleMatch })
          ok = true
        } catch (aiErr: any) {
          const message = aiErr?.message || "AI reading failed"
          if (!(aiErr instanceof AttachmentReadError && aiErr.savedByServer)) {
            const failure = failedTryUpdate(message, null, false)
            await writeReaderColumns(supabase, TABLE, recordId, failure.columns, failure.onlyStatuses)
          }
          updateItem(job.key, { status: "error", error: message, savedWithoutReading: true })
        }
      } catch (err: any) {
        console.error("Attachment reader job failed:", file.name, err)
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
    [role, runSaleMatch, scheduleRefresh, updateItem]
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
          toast.error("The attachments table is not set up yet. Run the database script first.")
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
    [beginExpanding, endExpanding, pump, tableMissing]
  )

  const retryQueueItem = (item: QueueItem) => {
    if (item.savedWithoutReading) return
    const stats = batchStatsRef.current[item.batchId]
    if (stats) {
      // Batch still running: move this file from "failed" back to pending
      stats.failed = Math.max(0, stats.failed - 1)
    } else {
      batchStatsRef.current[item.batchId] = {
        total: 1,
        done: 0,
        failed: 0,
        unreadable: 0,
        folders: item.source.sourceFolder ? [item.source.sourceFolder] : [],
      }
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

  // ----- Row actions -----
  type RereadTarget = Pick<ReadingRow, "id" | "file_url" | "file_kind" | "file_name">

  const markRereading = (id: string, on: boolean) =>
    setRereadingIds((prev) => {
      const next = new Set(prev)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })

  /**
   * Re-reads one stored attachment with AI and saves the result. Returns the unreadable reason when
   * the AI could not read it. Throws (after marking the row failed) on error.
   */
  const rereadCore = async (row: RereadTarget): Promise<{ unreadable: string | null }> => {
    try {
      const input = await buildAiInputFromStoredFile(row.file_url, row.file_kind, row.file_name)
      const { reading, model, saved } = await readAttachmentWithAi({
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
          readingToColumns(reading, model),
          readingSaveStatuses(Boolean(unreadable))
        )
        if (!res.ok) throw new Error(res.error || "Could not save the reading")
      }
      if (!unreadable) await runSaleMatch(row.id, false)
      await refreshViewRow(row.id)
      return { unreadable }
    } catch (err: any) {
      const message = err?.message || "Re-read failed"
      if (!(err instanceof AttachmentReadError && err.savedByServer)) {
        // A failed re-read keeps an existing good reading; only unread rows become "failed"
        const failure = failedTryUpdate(message, null, false)
        await writeReaderColumns(supabase, TABLE, row.id, failure.columns, failure.onlyStatuses)
      }
      throw new Error(message)
    }
  }

  /**
   * Finishes rows left in "processing" by an interrupted upload (tab closed/refreshed before the
   * AI result was saved). Each stuck row is claimed atomically so it is read once, by one tab.
   */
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
          // Claim: only succeeds if nobody else touched the row since the cutoff (bumps updated_at)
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

  // Once per page load: finish any interrupted readings
  useEffect(() => {
    recoverStuckRowsRef.current()
  }, [])

  const rereadRow = async (row: ReadingRow) => {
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

  /** Loads every record matching the current search / filters (all pages, up to 5,000). */
  const loadFilteredTargets = async <T,>(columns: string, narrow?: (q: any) => any): Promise<T[] | null> => {
    const out: T[] = []
    for (let from = 0; out.length < 5000; from += 1000) {
      const base = buildFilteredQuery(columns, false)
      const { data, error } = await (narrow ? narrow(base) : base)
        .order("created_at", { ascending: false })
        .order("id", { ascending: true })
        .range(from, from + 999)
      if (error) {
        toast.error(error.message || "Could not load attachments")
        return null
      }
      out.push(...((data || []) as T[]))
      if (!data || data.length < 1000) break
    }
    return out
  }

  /** Runs `fn` over targets, 3 at a time, with progress + Stop. Returns counts. */
  const runBulk = async <T extends { id: string }>(
    label: string,
    targets: T[],
    fn: (row: T) => Promise<boolean>
  ): Promise<{ done: number; failed: number; stopped: boolean }> => {
    bulkCancelRef.current = false
    let next = 0
    let done = 0
    let failed = 0
    setBulkProgress({ label, done, failed, total: targets.length })
    const worker = async () => {
      while (!bulkCancelRef.current && next < targets.length) {
        const row = targets[next++]
        try {
          if (await fn(row)) done++
          else failed++
        } catch {
          failed++
        } finally {
          setBulkProgress({ label, done, failed, total: targets.length })
          scheduleRefresh()
        }
      }
    }
    await Promise.all(Array.from({ length: CONCURRENCY }, worker))
    const stopped = bulkCancelRef.current
    setBulkProgress(null)
    fetchRecords()
    fetchDocTypes()
    return { done, failed, stopped }
  }

  const bulkToast = (verb: string, total: number, r: { done: number; failed: number; stopped: boolean }) => {
    if (r.failed === 0 && !r.stopped) toast.success(`${verb} all ${r.done} attachment(s).`)
    else
      toast.warning(
        `${r.stopped ? "Stopped. " : ""}${verb} ${r.done} of ${total}${r.failed ? `, ${r.failed} failed` : ""}${
          r.stopped ? `, ${total - r.done - r.failed} not started` : ""
        }.`
      )
  }

  const logBulk = (action: string, description: string, meta: Record<string, unknown>) => {
    const p = profileRef.current
    if (!p?.id) return
    logNotification(supabase, {
      action,
      user_uuid: p.id,
      user_name: p.full_name || p.first_name || p.email || p.id,
      user_email: p.email || user?.email || "",
      description,
      meta: JSON.stringify(meta),
    })
  }

  /** Marks a file verified / unverified after a person checked it against the AI reading. */
  const toggleVerified = async (row: ReadingRow, verified: boolean) => {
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
      logBulk(
        verified ? "attachment_reader_verified" : "attachment_reader_unverified",
        `Attachments Reader: ${verified ? "verified" : "unverified"} ${row.file_name}`,
        { id: row.id, file_url: row.file_url }
      )
      scheduleRefresh()
    } finally {
      setVerifyingId(null)
    }
  }

  /** Re-reads every attachment matching the current search / filters (all pages). */
  const rereadAllFiltered = async () => {
    if (bulkProgress || totalCount === 0) return
    // Verified files are never re-read in bulk; unreadable ones only when that status is picked
    const targets = await loadFilteredTargets<RereadTarget>("id, file_url, file_kind, file_name", (q) => {
      let narrowed = q
      if (statusFilter !== "unreadable") narrowed = narrowed.neq("status", "unreadable")
      if (reviewReady) narrowed = narrowed.eq("is_verified", false)
      return narrowed
    })
    if (!targets) return
    const skipped = Math.max(0, totalCount - targets.length)
    const skippedNote = skipped
      ? `\n\n${skipped} verified or unreadable file${skipped === 1 ? " is" : "s are"} skipped.`
      : ""
    if (targets.length === 0) {
      toast.info("Nothing to re-read: verified and unreadable files are skipped.")
      return
    }
    const scope = hasFilters ? " matching the current filters" : ""
    if (
      !window.confirm(
        `Re-read ${targets.length} attachment${targets.length === 1 ? "" : "s"}${scope} with AI?${skippedNote}\n\nTheir current readings will be replaced. Keep this tab open until it finishes.`
      )
    ) {
      return
    }
    const r = await runBulk("Re-reading", targets, async (row) => {
      markRereading(row.id, true)
      try {
        await rereadCore(row)
        return true
      } finally {
        markRereading(row.id, false)
      }
    })
    bulkToast("Re-read", targets.length, r)
    logBulk(
      "attachment_reader_bulk_reread",
      `Attachments Reader: re-read ${r.done} of ${targets.length} attachment(s) with AI${r.failed ? ` (${r.failed} failed)` : ""}.`,
      { total: targets.length, ...r }
    )
  }

  /** Finds the agent's LR sale for every read attachment in the current list (manual confirmations kept). */
  const matchAllFiltered = async () => {
    if (bulkProgress || totalCount === 0 || !saleReady) return
    const rows = await loadFilteredTargets<{ id: string; status: string; sale_match_method: string | null }>(
      "id, status, sale_match_method"
    )
    if (!rows) return
    const targets = rows.filter((r) => r.status === "completed" && r.sale_match_method !== "manual")
    if (targets.length === 0) {
      toast.info("Nothing to match: no read attachments without a confirmed sale in this list.")
      return
    }
    const r = await runBulk("Finding sales", targets, async (row) => {
      const res = await runSaleMatch(row.id, false)
      return Boolean(res?.ok)
    })
    bulkToast("Checked", targets.length, r)
    logBulk(
      "attachment_reader_bulk_sale_match",
      `Attachments Reader: matched ${r.done} of ${targets.length} attachment(s) to LR sales${r.failed ? ` (${r.failed} failed)` : ""}.`,
      { total: targets.length, ...r }
    )
  }

  // ----- LR sale link: manual actions -----
  const findSaleAgain = async (row: ReadingRow) => {
    const res = await runSaleMatch(row.id, true)
    if (!res) return
    if (!res.ok) toast.error(res.error || "Could not search LR sales")
    else if (res.match?.status === "matched") toast.success(`Linked to ${res.match.best?.agent_name || "agent"} (LR #${res.match.best?.lr_sales_id})`)
    else if (res.match?.status === "possible") toast.info("Possible LR sale found. Please confirm it.")
    else toast.info(res.match?.note || "No matching LR sale found.")
    await refreshViewRow(row.id)
    fetchRecords()
  }

  const confirmSaleCandidate = async (row: ReadingRow, candidate: LrSaleCandidate) => {
    const { error } = await supabase
      .from(TABLE)
      .update(manualSaleColumns(candidate, row.sale_match_candidates || []))
      .eq("id", row.id)
    if (error) {
      toast.error(error.message || "Could not save the sale link")
      return
    }
    toast.success(`Linked to ${candidate.agent_name || "agent"} (LR #${candidate.lr_sales_id})`)
    logBulk(
      "attachment_reader_sale_confirmed",
      `Attachments Reader: linked ${row.file_name} to LR sale #${candidate.lr_sales_id} (${candidate.agent_name || "agent"}).`,
      { id: row.id, lr_sales_id: candidate.lr_sales_id }
    )
    await refreshViewRow(row.id)
    fetchRecords()
  }

  const rejectSaleLink = async (row: ReadingRow) => {
    const { error } = await supabase
      .from(TABLE)
      .update({
        sale_match_status: "not_found",
        sale_match_method: "manual",
        sale_match_note: "Marked as not linked to any LR sale.",
        sale_matched_at: new Date().toISOString(),
        sale_match_score: null,
        lr_sales_id: null,
        lr_agent_id: null,
        lr_agent_name: null,
        lr_client_name: null,
        lr_developer: null,
        lr_project: null,
        lr_unit: null,
        lr_tcp: null,
        lr_reservation_date: null,
        lr_sale_status: null,
      })
      .eq("id", row.id)
    if (error) {
      toast.error(error.message || "Could not update the sale link")
      return
    }
    toast.success("Marked as not linked to a sale")
    await refreshViewRow(row.id)
    fetchRecords()
  }

  const confirmDelete = async () => {
    if (!deleteRow) return
    setDeleting(true)
    try {
      const { error } = await supabase
        .from(TABLE)
        .update({ is_deleted: true, deleted_at: new Date().toISOString() })
        .eq("id", deleteRow.id)
      if (error) throw error
      const p = profileRef.current
      if (p?.id) {
        logNotification(supabase, {
          action: "attachment_reader_deleted",
          user_uuid: p.id,
          user_name: p.full_name || p.first_name || p.email || p.id,
          user_email: p.email || user?.email || "",
          description: `Attachments Reader: deleted ${deleteRow.file_name}`,
          meta: JSON.stringify({ id: deleteRow.id, file_url: deleteRow.file_url }),
        })
      }
      toast.success("Attachment deleted")
      if (viewRow?.id === deleteRow.id) setViewRow(null)
      setDeleteRow(null)
      fetchRecords()
    } catch (err: any) {
      toast.error(err?.message || "Delete failed")
    } finally {
      setDeleting(false)
    }
  }

  const canDeleteRow = (row: ReadingRow) => canDeleteAny || (Boolean(profile?.id) && row.uploaded_by === profile?.id)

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

  const hasFilters =
    Boolean(debouncedSearch) ||
    docTypeFilter !== "all" ||
    areaFilter !== "all" ||
    statusFilter !== "all" ||
    (saleReady && saleFilter !== "all") ||
    (reviewReady && verifyFilter !== "all")

  const saleBadge = (row: ReadingRow) => {
    if (row.sale_match_status === "matched")
      return (
        <Badge variant="outline" className="border-emerald-300 bg-emerald-50 text-emerald-700 text-[10px] px-1.5 py-0">
          {row.sale_match_method === "manual" ? "Confirmed" : "Matched"}
        </Badge>
      )
    if (row.sale_match_status === "possible")
      return (
        <Badge variant="outline" className="border-amber-300 bg-amber-50 text-amber-800 text-[10px] px-1.5 py-0">
          Possible · confirm
        </Badge>
      )
    return null
  }

  const renderSaleCell = (row: ReadingRow) => {
    if (matchingIds.has(row.id))
      return (
        <span className="inline-flex items-center gap-1.5 text-xs text-indigo-700">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          Finding sale…
        </span>
      )
    if (!saleReady)
      return row.agent_name ? (
        <div className="text-xs text-slate-600">{row.agent_name}</div>
      ) : (
        <span className="text-slate-400">—</span>
      )
    const status = row.sale_match_status
    if (status === "matched" || status === "possible")
      return (
        <button type="button" onClick={() => setViewRow(row)} className="text-left space-y-0.5">
          <div className="font-medium text-slate-800 hover:text-indigo-700">{row.lr_agent_name || "—"}</div>
          <div className="text-xs text-slate-500">LR #{row.lr_sales_id}</div>
          {saleBadge(row)}
        </button>
      )
    if (status === "not_found")
      return (
        <div className="text-xs text-slate-500">
          {row.sale_match_method === "manual" ? "Not linked (marked)" : "No LR sale found"}
        </div>
      )
    if (status === "no_buyer") return <div className="text-xs text-slate-400">No buyer on file</div>
    if (status === "error")
      return (
        <div className="text-xs text-red-600" title={row.sale_match_note || ""}>
          Sale search failed
        </div>
      )
    if (row.status !== "completed") return <span className="text-slate-400">—</span>
    return <div className="text-xs text-slate-400">Not checked yet</div>
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
        <div>
          <h1 className="text-2xl sm:text-3xl font-bold text-slate-900 flex items-center gap-2.5">
            <ScanText className="h-7 w-7 text-indigo-600" />
            Attachments Reader
          </h1>
          <p className="text-sm text-slate-600 mt-1">
            Upload images, PDFs or ZIP files. Each file is size-reduced, stored, and read by AI to summarize the
            buyer, developer, TCP, amount, broker share and other key details.
          </p>
        </div>
        <Button
          onClick={() => {
            fetchRecords()
            fetchDocTypes()
            recoverStuckRows()
            probeSaleColumns()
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

      {!tableMissing && saleColumns === "missing" && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900 flex gap-3">
          <Link2 className="h-5 w-5 shrink-0 text-amber-600" />
          <div>
            <p className="font-semibold">Agent / LR sale linking is not set up yet</p>
            <p className="mt-0.5">
              Run <code className="rounded bg-amber-100 px-1">scripts/44-add-sale-link-to-attachment-readings.sql</code> in
              the Supabase SQL Editor, then click Refresh. Files will then be matched to the agent&apos;s sale automatically.
            </p>
          </div>
        </div>
      )}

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
              Run <code className="rounded bg-amber-100 px-1">scripts/43-create-sales-attachment-readings.sql</code> in
              the Supabase SQL Editor, then click Refresh.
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
              Multiple files allowed · ZIPs are unzipped automatically · Images are compressed to JPEG and large PDFs
              are optimized before upload · Each file is read by AI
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
                      {kindIsPdf ? (
                        <FileText className="h-5 w-5 text-red-500" />
                      ) : (
                        <ImageIcon className="h-5 w-5 text-sky-600" />
                      )}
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
                        <div className="text-xs text-slate-700 mt-0.5">
                          {[
                            item.reading.document_type,
                            item.reading.buyer_name,
                            item.reading.tcp ? `TCP ${formatPHP(item.reading.tcp)}` : null,
                            item.reading.broker_share ? `Broker ${formatPHP(item.reading.broker_share)}` : null,
                          ]
                            .filter(Boolean)
                            .join(" · ") || item.reading.summary}
                          {item.saleMatch && (item.saleMatch.status === "matched" || item.saleMatch.status === "possible") && (
                            <span className={item.saleMatch.status === "matched" ? "text-emerald-700" : "text-amber-700"}>
                              {" "}
                              · {item.saleMatch.status === "matched" ? "Agent" : "Possible agent"}{" "}
                              {item.saleMatch.best?.agent_name} (LR #{item.saleMatch.best?.lr_sales_id})
                            </span>
                          )}
                          {item.saleMatch?.status === "not_found" && <span className="text-slate-500"> · No LR sale found</span>}
                        </div>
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
              placeholder="Search file, buyer, developer, project, agent, reference, summary…"
              className="pl-9 bg-white"
            />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Select value={docTypeFilter} onValueChange={setDocTypeFilter}>
              <SelectTrigger className="w-[13rem] bg-white">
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
            {saleReady && (
              <Select value={saleFilter} onValueChange={(v) => setSaleFilter(v as SaleFilter)}>
                <SelectTrigger className="w-[12rem] bg-white">
                  <SelectValue placeholder="LR sale link" />
                </SelectTrigger>
                <SelectContent className="bg-white">
                  <SelectItem value="all">All sale links</SelectItem>
                  <SelectItem value="matched">Linked to a sale</SelectItem>
                  <SelectItem value="possible">Possible, needs confirm</SelectItem>
                  <SelectItem value="not_found">No sale found</SelectItem>
                  <SelectItem value="unchecked">Not checked yet</SelectItem>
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
                <SelectItem value="tcp">TCP (highest)</SelectItem>
                <SelectItem value="broker_share">Broker share (highest)</SelectItem>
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
                  setSaleFilter("all")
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
            {totalCount} attachment{totalCount === 1 ? "" : "s"}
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
            <div className="flex flex-wrap items-center gap-2">
              {saleReady && (
                <Button
                  size="sm"
                  variant="outline"
                  className="h-8 border-emerald-200 text-emerald-700 hover:bg-emerald-50"
                  onClick={matchAllFiltered}
                  disabled={totalCount === 0 || isProcessing}
                  title="Find the agent's LR sale for every read attachment in this list (confirmed links are kept)"
                >
                  <Link2 className="h-4 w-4 mr-1.5" />
                  Match sales {hasFilters ? "(filtered)" : ""}
                </Button>
              )}
              <Button
                size="sm"
                variant="outline"
                className="h-8 border-indigo-200 text-indigo-700 hover:bg-indigo-50"
                onClick={rereadAllFiltered}
                disabled={totalCount === 0 || tableMissing || isProcessing}
                title="Read every attachment in this list again with the latest AI rules (verified and unreadable files are skipped)"
              >
                <Sparkles className="h-4 w-4 mr-1.5" />
                Re-read {hasFilters ? "filtered" : "all"}
              </Button>
            </div>
          )}
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-xs uppercase tracking-wide text-slate-600">
              <tr>
                <th className="px-4 py-2.5 text-left font-semibold">File</th>
                <th className="px-3 py-2.5 text-left font-semibold">Document</th>
                <th className="px-3 py-2.5 text-left font-semibold">Buyer</th>
                <th className="px-3 py-2.5 text-left font-semibold whitespace-nowrap">Agent / LR Sale</th>
                <th className="px-3 py-2.5 text-left font-semibold">Developer / Project</th>
                <th className="px-3 py-2.5 text-right font-semibold">TCP</th>
                <th className="px-3 py-2.5 text-right font-semibold">Amount</th>
                <th className="px-3 py-2.5 text-right font-semibold">Broker Share</th>
                <th className="px-3 py-2.5 text-left font-semibold min-w-[16rem]">AI Summary</th>
                <th className="px-3 py-2.5 text-left font-semibold">Uploaded</th>
                <th className="px-4 py-2.5 text-right font-semibold">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {loading && records.length === 0 ? (
                <tr>
                  <td colSpan={11} className="py-16 text-center text-slate-500">
                    <Loader2 className="h-6 w-6 animate-spin inline-block mr-2" />
                    Loading attachments…
                  </td>
                </tr>
              ) : records.length === 0 ? (
                <tr>
                  <td colSpan={11} className="py-16 text-center text-slate-500">
                    {hasFilters ? "No attachments match your filters." : "No attachments yet. Upload files above to get started."}
                  </td>
                </tr>
              ) : (
                records.map((row) => {
                  const rereading = rereadingIds.has(row.id)
                  const url = formatS3Url(row.file_url)
                  return (
                    <tr key={row.id} className="align-top hover:bg-slate-50/70">
                      <td className="px-4 py-3">
                        <button
                          type="button"
                          onClick={() => setViewRow(row)}
                          className="flex items-start gap-2.5 text-left group"
                        >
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
                              className="font-medium text-slate-800 group-hover:text-indigo-700 truncate max-w-[14rem]"
                              title={row.file_name}
                            >
                              {row.file_name}
                            </div>
                            {row.source_folder ? (
                              <div
                                className="text-xs text-slate-500 flex items-center gap-1 truncate max-w-[14rem]"
                                title={`Folder: ${row.source_folder}`}
                              >
                                <FolderOpen className="h-3 w-3 shrink-0" />
                                {shortFolderLabel(row.source_folder)}
                              </div>
                            ) : (
                              row.source_zip_name && (
                                <div className="text-xs text-slate-500 flex items-center gap-1 truncate max-w-[14rem]">
                                  <FileArchive className="h-3 w-3 shrink-0" />
                                  {row.source_zip_name}
                                </div>
                              )
                            )}
                            <div className="text-xs text-slate-400">
                              {formatBytes(row.stored_size_bytes)}
                              {row.original_size_bytes &&
                              row.stored_size_bytes &&
                              row.stored_size_bytes < row.original_size_bytes
                                ? ` (from ${formatBytes(row.original_size_bytes)})`
                                : ""}
                            </div>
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
                        {row.reference_number && (
                          <div className="text-xs text-slate-600 mt-1">#{row.reference_number}</div>
                        )}
                        {row.document_date && (
                          <div className="text-xs text-slate-500">{formatDate(row.document_date)}</div>
                        )}
                        <ReviewTag row={row} reviewReady={reviewReady} onClick={() => setViewRow(row)} />
                      </td>
                      <td className="px-3 py-3">
                        <div className="text-slate-800">{row.buyer_name || <span className="text-slate-400">—</span>}</div>
                      </td>
                      <td className="px-3 py-3 min-w-[10rem]">{renderSaleCell(row)}</td>
                      <td className="px-3 py-3">
                        <div className="text-slate-800">{row.developer_name || <span className="text-slate-400">—</span>}</div>
                        {row.project_name && <div className="text-xs text-slate-600">{row.project_name}</div>}
                        {row.property_details && <div className="text-xs text-slate-500">{row.property_details}</div>}
                      </td>
                      <td className="px-3 py-3 text-right whitespace-nowrap font-medium text-slate-800">
                        {formatPHP(row.tcp)}
                      </td>
                      <td className="px-3 py-3 text-right whitespace-nowrap text-slate-800">{formatPHP(row.amount)}</td>
                      <td className="px-3 py-3 text-right whitespace-nowrap">
                        <div className="text-emerald-700 font-medium">{formatPHP(row.broker_share)}</div>
                        {row.commission_rate ? (
                          <div className="text-xs text-slate-500">{row.commission_rate}%</div>
                        ) : null}
                      </td>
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
                    className="h-[70vh]"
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
                  </div>

                  {saleReady && (
                    <div className="rounded-lg border p-3 space-y-3">
                      <div className="flex items-center justify-between gap-2">
                        <div className="text-xs font-semibold uppercase tracking-wide text-slate-600 flex items-center gap-1">
                          <Link2 className="h-3.5 w-3.5" />
                          Agent sale (LR)
                        </div>
                        {matchingIds.has(viewRow.id) ? (
                          <span className="inline-flex items-center gap-1 text-xs text-indigo-700">
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            Searching LR sales…
                          </span>
                        ) : (
                          saleBadge(viewRow) ||
                          (viewRow.sale_match_status ? (
                            <span className="text-xs text-slate-500">
                              {viewRow.sale_match_status === "no_buyer"
                                ? "No buyer on file"
                                : viewRow.sale_match_status === "error"
                                  ? "Search failed"
                                  : "No sale linked"}
                            </span>
                          ) : (
                            <span className="text-xs text-slate-400">Not checked yet</span>
                          ))
                        )}
                      </div>

                      {(viewRow.sale_match_status === "matched" || viewRow.sale_match_status === "possible") && (
                        <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
                          {(
                            [
                              ["Agent", viewRow.lr_agent_name],
                              ["LR Sales ID", viewRow.lr_sales_id ? `#${viewRow.lr_sales_id}` : null],
                              ["LR client", viewRow.lr_client_name],
                              ["Unit", viewRow.lr_unit],
                              ["Developer", viewRow.lr_developer],
                              ["Project", viewRow.lr_project],
                              ["LR TCP", viewRow.lr_tcp !== null && viewRow.lr_tcp !== undefined ? formatPHP(viewRow.lr_tcp) : null],
                              ["Reservation", viewRow.lr_reservation_date ? formatDate(viewRow.lr_reservation_date) : null],
                            ] as Array<[string, string | null | undefined]>
                          ).map(([label, value]) => (
                            <div key={label} className="min-w-0">
                              <dt className="text-xs text-slate-500">{label}</dt>
                              <dd className="text-slate-900 font-medium break-words">{value || "—"}</dd>
                            </div>
                          ))}
                        </dl>
                      )}

                      {viewRow.sale_match_note && <p className="text-xs text-slate-500">{viewRow.sale_match_note}</p>}

                      <div className="flex flex-wrap gap-2">
                        {viewRow.sale_match_status === "possible" &&
                          (() => {
                            const best = (viewRow.sale_match_candidates || []).find(
                              (c) => c.lr_sales_id === viewRow.lr_sales_id
                            )
                            return best ? (
                              <Button
                                size="sm"
                                className="bg-emerald-600 hover:bg-emerald-700 text-white"
                                onClick={() => confirmSaleCandidate(viewRow, best)}
                              >
                                <UserCheck className="h-4 w-4 mr-1.5" />
                                Confirm this sale
                              </Button>
                            ) : null
                          })()}
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => findSaleAgain(viewRow)}
                          disabled={matchingIds.has(viewRow.id) || !viewRow.buyer_name || viewRow.status !== "completed"}
                        >
                          <Search className="h-4 w-4 mr-1.5" />
                          Find sale again
                        </Button>
                        {(viewRow.sale_match_status === "matched" || viewRow.sale_match_status === "possible") && (
                          <Button size="sm" variant="outline" onClick={() => rejectSaleLink(viewRow)}>
                            <Link2Off className="h-4 w-4 mr-1.5" />
                            Not this sale
                          </Button>
                        )}
                      </div>

                      {(viewRow.sale_match_candidates?.length || 0) > 0 && (
                        <div>
                          <div className="text-xs font-semibold text-slate-600 mb-1.5">LR sales found for this buyer</div>
                          <div className="rounded-lg border divide-y">
                            {viewRow.sale_match_candidates!.map((c) => {
                              const linked =
                                viewRow.sale_match_status === "matched" && c.lr_sales_id === viewRow.lr_sales_id
                              return (
                                <div key={c.lr_sales_id} className="flex items-start gap-3 px-3 py-2 text-xs">
                                  <div className="min-w-0 flex-1">
                                    <div className="text-sm font-medium text-slate-800">
                                      {c.agent_name || "—"} <span className="text-slate-400 font-normal">· LR #{c.lr_sales_id}</span>
                                    </div>
                                    <div className="text-slate-600">
                                      {[c.client_name, c.developer, c.project, c.unit ? `Unit ${c.unit}` : null]
                                        .filter(Boolean)
                                        .join(" · ")}
                                    </div>
                                    <div className="text-slate-500">
                                      TCP {formatPHP(c.tcp)} · Score {c.score} · {c.reasons.join(", ")}
                                    </div>
                                  </div>
                                  {linked ? (
                                    <span className="shrink-0 inline-flex items-center gap-1 text-emerald-700 font-medium">
                                      <CheckCircle2 className="h-3.5 w-3.5" />
                                      Linked
                                    </span>
                                  ) : (
                                    <Button
                                      size="sm"
                                      variant="outline"
                                      className="h-7 px-2 shrink-0"
                                      onClick={() => confirmSaleCandidate(viewRow, c)}
                                    >
                                      Use this sale
                                    </Button>
                                  )}
                                </div>
                              )
                            })}
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5 text-sm">
                    {(
                      [
                        ["Document type", viewRow.document_type],
                        ["Reference no.", viewRow.reference_number],
                        ["Document date", viewRow.document_date ? formatDate(viewRow.document_date) : null],
                        ["Buyer", viewRow.buyer_name],
                        ["Developer", viewRow.developer_name],
                        ["Project", viewRow.project_name],
                        ["Property", viewRow.property_details],
                        ["Agent", viewRow.agent_name],
                        ["TCP", viewRow.tcp !== null ? formatPHP(viewRow.tcp) : null],
                        ["Amount", viewRow.amount !== null ? formatPHP(viewRow.amount) : null],
                        [
                          "Broker share",
                          viewRow.broker_share !== null
                            ? `${formatPHP(viewRow.broker_share)}${
                                viewRow.ai_extracted?.broker_share_label
                                  ? ` (from “${viewRow.ai_extracted.broker_share_label}”)`
                                  : ""
                              }`
                            : null,
                        ],
                        ["Commission rate", viewRow.commission_rate ? `${viewRow.commission_rate}%` : null],
                        ["TIN", viewRow.tin],
                        ["Bank", viewRow.bank_name],
                      ] as Array<[string, string | null]>
                    ).map(([label, value]) => (
                      <div key={label} className="min-w-0">
                        <dt className="text-xs text-slate-500">{label}</dt>
                        <dd className="text-slate-900 font-medium break-words">{value || "—"}</dd>
                      </div>
                    ))}
                  </dl>

                  {(viewRow.ai_extracted?.key_fields?.length || 0) > 0 && (
                    <div>
                      <div className="text-xs font-semibold uppercase tracking-wide text-slate-600 mb-1.5">
                        Other details found
                      </div>
                      <div className="rounded-lg border divide-y text-sm">
                        {viewRow.ai_extracted!.key_fields!.map((kf, i) => (
                          <div key={`${kf.label}-${i}`} className="flex gap-3 px-3 py-1.5">
                            <span className="text-slate-500 w-2/5 shrink-0">{kf.label}</span>
                            <span className="text-slate-900 break-words">{kf.value}</span>
                          </div>
                        ))}
                      </div>
                    </div>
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
              Delete this attachment?
            </AlertDialogTitle>
            <AlertDialogDescription>
              {deleteRow?.file_name} and its AI summary will be removed from the Attachments Reader.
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
