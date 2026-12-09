"use client"

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { supabase } from "@/lib/supabase/client"
import { useAuth } from "@/contexts/auth-context"
import { logNotification } from "@/utils/logNotification"
import { formatS3Url } from "@/utils/s3-url"
import {
  buildAiInputFromStoredFile,
  expandReaderSelection,
  formatBytes,
  prepareReaderFile,
  readAttachmentWithAi,
  readingToColumns,
  failedReadingColumns,
  AttachmentReadError,
  uploadReaderFile,
  type ReaderFileKind,
  type ReaderSourceFile,
} from "@/lib/attachment-reader"
import type { AttachmentKeyField, AttachmentReading } from "@/lib/attachment-reading"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Badge } from "@/components/ui/badge"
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
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Eye,
  ExternalLink,
  FileArchive,
  FileText,
  Image as ImageIcon,
  Loader2,
  RefreshCw,
  RotateCw,
  ScanText,
  Search,
  Sparkles,
  Trash2,
  UploadCloud,
  X,
} from "lucide-react"
import { toast } from "sonner"

type StaffRole = "super_admin" | "admin" | "secretary"

interface AttachmentsReaderManagerProps {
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
  reading?: AttachmentReading
}

interface ReadingRow {
  id: string
  batch_id: string
  file_name: string
  source_zip_name: string | null
  file_url: string
  mime_type: string | null
  file_kind: ReaderFileKind
  original_size_bytes: number | null
  stored_size_bytes: number | null
  page_count: number | null
  status: "processing" | "completed" | "failed"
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
  created_at: string
  updated_at: string
}

type SortKey = "newest" | "oldest" | "document_date" | "tcp" | "broker_share"

const TABLE = "sales_attachment_readings"
const CONCURRENCY = 3
const MAX_FILES_PER_UPLOAD = 300
const PAGE_SIZE_OPTIONS = [10, 25, 50, 100]
// A row still "processing" this long after its last update was interrupted (tab closed / refreshed
// before the AI result was saved). The AI call itself is capped at ~60s on the server.
const STALE_PROCESSING_MS = 2 * 60 * 1000

const STATUS_LABEL: Record<QueueStatus, string> = {
  queued: "Waiting",
  reducing: "Reducing size",
  uploading: "Uploading",
  reading: "AI reading",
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
  const [statusFilter, setStatusFilter] = useState("all")
  const [sortKey, setSortKey] = useState<SortKey>("newest")
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(25)
  const [docTypes, setDocTypes] = useState<string[]>([])
  const fetchSeqRef = useRef(0)

  // ----- Upload queue state -----
  const [queue, setQueue] = useState<QueueItem[]>([])
  const [expanding, setExpanding] = useState(false)
  const [dragActive, setDragActive] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const pendingRef = useRef<QueueItem[]>([])
  const activeWorkersRef = useRef(0)
  const batchStatsRef = useRef<Record<string, { total: number; done: number; failed: number }>>({})
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // ----- Row actions -----
  const [viewRow, setViewRow] = useState<ReadingRow | null>(null)
  const [rereadingIds, setRereadingIds] = useState<Set<string>>(new Set())
  const [deleteRow, setDeleteRow] = useState<ReadingRow | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [bulkProgress, setBulkProgress] = useState<{ done: number; failed: number; total: number } | null>(null)
  const bulkCancelRef = useRef(false)

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(sanitizeSearch(search)), 300)
    return () => clearTimeout(t)
  }, [search])

  useEffect(() => {
    setPage(1)
  }, [debouncedSearch, docTypeFilter, statusFilter, sortKey, pageSize])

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
          ]
            .map((col) => `${col}.ilike.${s}`)
            .join(",")
        )
      }
      if (docTypeFilter !== "all") q = q.eq("document_type", docTypeFilter)
      if (statusFilter !== "all") q = q.eq("status", statusFilter)
      return q
    },
    [debouncedSearch, docTypeFilter, statusFilter]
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

  const scheduleRefresh = useCallback(() => {
    if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current)
    refreshTimerRef.current = setTimeout(() => {
      fetchRecordsRef.current()
      fetchDocTypesRef.current()
    }, 800)
  }, [])

  useEffect(
    () => () => {
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current)
    },
    []
  )

  // ----- Upload pipeline -----
  const updateItem = useCallback((key: string, patch: Partial<QueueItem>) => {
    setQueue((prev) => prev.map((item) => (item.key === key ? { ...item, ...patch } : item)))
  }, [])

  const finishBatchIfComplete = useCallback((batchId: string) => {
    const stats = batchStatsRef.current[batchId]
    if (!stats || stats.done + stats.failed < stats.total) return
    delete batchStatsRef.current[batchId]
    const read = stats.done
    if (stats.failed === 0) {
      toast.success(`All ${read} attachment${read === 1 ? "" : "s"} uploaded and read.`)
    } else {
      toast.warning(`${read} of ${stats.total} attachment(s) read. ${stats.failed} need attention (see the upload list).`)
    }
    const p = profileRef.current
    const u = userRef.current
    if (p?.id) {
      logNotification(supabase, {
        action: "attachment_reader_uploaded",
        user_uuid: p.id,
        user_name: p.full_name || p.first_name || p.email || p.id,
        user_email: p.email || u?.email || "",
        description: `Attachments Reader: uploaded ${stats.total} file(s) (${read} read by AI, ${stats.failed} failed).`,
        meta: JSON.stringify({ batch_id: batchId, total: stats.total, read, failed: stats.failed }),
      })
    }
  }, [])

  const processJob = useCallback(
    async (job: QueueItem) => {
      const { file, sourceZip } = job.source
      let recordId: string | null = null
      let ok = false
      try {
        updateItem(job.key, { status: "reducing" })
        const prepared = await prepareReaderFile(file)

        updateItem(job.key, { status: "uploading", storedSize: prepared.storedSize })
        const fileUrl = await uploadReaderFile(prepared)

        const p = profileRef.current
        const { data: inserted, error: insertError } = await supabase
          .from(TABLE)
          .insert({
            batch_id: job.batchId,
            file_name: file.name,
            source_zip_name: sourceZip,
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
          .select("id")
          .single()
        if (insertError) throw insertError
        recordId = inserted.id as string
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
          if (!saved) {
            // Server could not store it: save from the browser instead
            const { error: updateError } = await supabase
              .from(TABLE)
              .update(readingToColumns(reading, model))
              .eq("id", recordId)
            if (updateError) throw updateError
          }
          updateItem(job.key, { status: "done", reading })
          ok = true
        } catch (aiErr: any) {
          const message = aiErr?.message || "AI reading failed"
          if (!(aiErr instanceof AttachmentReadError && aiErr.savedByServer)) {
            await supabase.from(TABLE).update(failedReadingColumns(message)).eq("id", recordId).neq("status", "completed")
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
        }
      }
    },
    [role, scheduleRefresh, updateItem]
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

  const handleFiles = useCallback(
    async (list: FileList | File[] | null) => {
      if (!list || list.length === 0) return
      if (tableMissing) {
        toast.error("The attachments table is not set up yet. Run the database script first.")
        return
      }
      setExpanding(true)
      try {
        const { files, skipped } = await expandReaderSelection(Array.from(list))
        if (skipped.length > 0) {
          const preview = skipped.slice(0, 3).join("; ")
          toast.warning(`Skipped ${skipped.length} file(s): ${preview}${skipped.length > 3 ? "; …" : ""}`)
        }
        if (files.length === 0) {
          if (skipped.length === 0) toast.error("No images or PDFs found.")
          return
        }
        let accepted = files
        if (files.length > MAX_FILES_PER_UPLOAD) {
          accepted = files.slice(0, MAX_FILES_PER_UPLOAD)
          toast.warning(`Only the first ${MAX_FILES_PER_UPLOAD} files were added. Upload the rest in another batch.`)
        }

        const batchId = newBatchId()
        const jobs: QueueItem[] = accepted.map((source, idx) => ({
          key: `${batchId}_${idx}`,
          batchId,
          source,
          status: "queued",
          originalSize: source.file.size,
        }))
        batchStatsRef.current[batchId] = { total: jobs.length, done: 0, failed: 0 }
        setQueue((prev) => [...prev, ...jobs])
        pendingRef.current.push(...jobs)
        toast.info(`Processing ${jobs.length} file${jobs.length === 1 ? "" : "s"}…`)
        pump()
      } catch (err: any) {
        console.error("Failed to read selection:", err)
        toast.error(err?.message || "Could not read the selected files")
      } finally {
        setExpanding(false)
        if (fileInputRef.current) fileInputRef.current.value = ""
      }
    },
    [pump, tableMissing]
  )

  const retryQueueItem = (item: QueueItem) => {
    if (item.savedWithoutReading) return
    const stats = batchStatsRef.current[item.batchId]
    if (stats) {
      // Batch still running: move this file from "failed" back to pending
      stats.failed = Math.max(0, stats.failed - 1)
    } else {
      batchStatsRef.current[item.batchId] = { total: 1, done: 0, failed: 0 }
    }
    const retry: QueueItem = { ...item, status: "queued", error: undefined }
    updateItem(item.key, { status: "queued", error: undefined })
    pendingRef.current.push(retry)
    pump()
  }

  const activeCount = queue.filter((q) => q.status !== "done" && q.status !== "error").length
  const doneCount = queue.filter((q) => q.status === "done").length
  const errorCount = queue.filter((q) => q.status === "error").length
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

  const clearFinished = () => setQueue((prev) => prev.filter((q) => q.status !== "done" && q.status !== "error"))

  // ----- Row actions -----
  type RereadTarget = Pick<ReadingRow, "id" | "file_url" | "file_kind" | "file_name">

  const markRereading = (id: string, on: boolean) =>
    setRereadingIds((prev) => {
      const next = new Set(prev)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })

  /** Re-reads one stored attachment with AI and saves the result. Throws (after marking the row failed) on error. */
  const rereadCore = async (row: RereadTarget) => {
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
      const columns = readingToColumns(reading, model)
      if (!saved) {
        const { error } = await supabase.from(TABLE).update(columns).eq("id", row.id)
        if (error) throw error
      }
      setViewRow((current) => (current?.id === row.id ? ({ ...current, ...columns } as ReadingRow) : current))
    } catch (err: any) {
      const message = err?.message || "Re-read failed"
      if (!(err instanceof AttachmentReadError && err.savedByServer)) {
        // A failed re-read keeps an existing good reading; only unread rows become "failed"
        await supabase.from(TABLE).update(failedReadingColumns(message)).eq("id", row.id).neq("status", "completed")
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
      const { data, error } = await supabase
        .from(TABLE)
        .select("id, file_url, file_kind, file_name")
        .eq("is_deleted", false)
        .eq("status", "processing")
        .lt("updated_at", cutoff)
        .order("created_at", { ascending: true })
        .limit(100)
      if (error || !data || data.length === 0) return
      const stuck = data as RereadTarget[]
      setRecoveringCount(stuck.length)
      let next = 0
      const worker = async () => {
        while (next < stuck.length) {
          const row = stuck[next++]
          // Claim: only succeeds if nobody else touched the row since the cutoff (bumps updated_at)
          const { data: claimed } = await supabase
            .from(TABLE)
            .update({ ai_error: null })
            .eq("id", row.id)
            .eq("status", "processing")
            .lt("updated_at", cutoff)
            .select("id")
          if (claimed && claimed.length > 0) {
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
    markRereading(row.id, true)
    try {
      await rereadCore(row)
      toast.success(`Re-read ${row.file_name}`)
    } catch (err: any) {
      toast.error(err?.message || "Re-read failed")
    } finally {
      markRereading(row.id, false)
      fetchRecords()
      fetchDocTypes()
    }
  }

  /** Re-reads every attachment matching the current search / filters (all pages). */
  const rereadAllFiltered = async () => {
    if (bulkProgress || totalCount === 0) return
    const scope = hasFilters ? " matching the current filters" : ""
    if (
      !window.confirm(
        `Re-read ${totalCount} attachment${totalCount === 1 ? "" : "s"}${scope} with AI?\n\nTheir current readings will be replaced. Keep this tab open until it finishes.`
      )
    ) {
      return
    }

    const targets: RereadTarget[] = []
    for (let from = 0; targets.length < 5000; from += 1000) {
      const { data, error } = await buildFilteredQuery("id, file_url, file_kind, file_name", false)
        .order("created_at", { ascending: false })
        .order("id", { ascending: true })
        .range(from, from + 999)
      if (error) {
        toast.error(error.message || "Could not load attachments to re-read")
        return
      }
      targets.push(...((data || []) as RereadTarget[]))
      if (!data || data.length < 1000) break
    }
    if (targets.length === 0) return

    bulkCancelRef.current = false
    let next = 0
    let done = 0
    let failed = 0
    setBulkProgress({ done, failed, total: targets.length })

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
          setBulkProgress({ done, failed, total: targets.length })
          scheduleRefresh()
        }
      }
    }
    await Promise.all(Array.from({ length: CONCURRENCY }, worker))

    const stopped = bulkCancelRef.current
    setBulkProgress(null)
    fetchRecords()
    fetchDocTypes()
    const processed = done + failed
    if (failed === 0 && !stopped) toast.success(`Re-read all ${done} attachment(s).`)
    else
      toast.warning(
        `${stopped ? "Stopped. " : ""}Re-read ${done} of ${targets.length}${failed ? `, ${failed} failed` : ""}${
          stopped ? `, ${targets.length - processed} not started` : ""
        }.`
      )

    const p = profileRef.current
    if (p?.id) {
      logNotification(supabase, {
        action: "attachment_reader_bulk_reread",
        user_uuid: p.id,
        user_name: p.full_name || p.first_name || p.email || p.id,
        user_email: p.email || user?.email || "",
        description: `Attachments Reader: re-read ${done} of ${targets.length} attachment(s) with AI${failed ? ` (${failed} failed)` : ""}.`,
        meta: JSON.stringify({ total: targets.length, done, failed, stopped }),
      })
    }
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

  const hasFilters = Boolean(debouncedSearch) || docTypeFilter !== "all" || statusFilter !== "all"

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
          }}
          variant="outline"
          disabled={loading}
        >
          <RefreshCw className={`h-4 w-4 mr-2 ${loading ? "animate-spin" : ""}`} />
          Refresh
        </Button>
      </div>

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
            handleFiles(e.dataTransfer.files)
          }}
          onClick={() => !expanding && fileInputRef.current?.click()}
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
            onChange={(e) => handleFiles(e.target.files)}
          />
          {expanding ? (
            <div className="flex flex-col items-center gap-2 text-slate-600">
              <Loader2 className="h-8 w-8 animate-spin text-indigo-600" />
              <p className="text-sm font-medium">Opening files / unzipping…</p>
            </div>
          ) : (
            <div className="flex flex-col items-center gap-2">
              <UploadCloud className="h-10 w-10 text-indigo-600" />
              <p className="text-base font-semibold text-slate-800">Drop images, PDFs or ZIP files here, or click to browse</p>
              <p className="text-xs text-slate-500">
                Multiple files allowed · ZIPs are unzipped automatically · Images are compressed to JPEG and large PDFs
                are optimized before upload · Each file is read by AI
              </p>
            </div>
          )}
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
                  · {doneCount} read{errorCount > 0 ? ` · ${errorCount} failed` : ""}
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
                        {item.source.sourceZip && (
                          <span className="inline-flex items-center gap-1 text-xs text-slate-500">
                            <FileArchive className="h-3 w-3" />
                            {item.source.sourceZip}
                          </span>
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
                      {item.status === "done" && item.reading && (
                        <div className="text-xs text-slate-700 mt-0.5">
                          {[
                            item.reading.document_type,
                            item.reading.buyer_name,
                            item.reading.tcp ? `TCP ${formatPHP(item.reading.tcp)}` : null,
                            item.reading.broker_share ? `Broker ${formatPHP(item.reading.broker_share)}` : null,
                          ]
                            .filter(Boolean)
                            .join(" · ") || item.reading.summary}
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
            <Select value={statusFilter} onValueChange={setStatusFilter}>
              <SelectTrigger className="w-[10rem] bg-white">
                <SelectValue placeholder="Status" />
              </SelectTrigger>
              <SelectContent className="bg-white">
                <SelectItem value="all">All statuses</SelectItem>
                <SelectItem value="completed">Read</SelectItem>
                <SelectItem value="processing">Reading</SelectItem>
                <SelectItem value="failed">Failed</SelectItem>
              </SelectContent>
            </Select>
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
                  setStatusFilter("all")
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
                Re-reading {bulkProgress.done + bulkProgress.failed} of {bulkProgress.total}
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
              title="Read every attachment in this list again with the latest AI rules"
            >
              <Sparkles className="h-4 w-4 mr-1.5" />
              Re-read {hasFilters ? "filtered" : "all"} ({totalCount})
            </Button>
          )}
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-xs uppercase tracking-wide text-slate-600">
              <tr>
                <th className="px-4 py-2.5 text-left font-semibold">File</th>
                <th className="px-3 py-2.5 text-left font-semibold">Document</th>
                <th className="px-3 py-2.5 text-left font-semibold">Buyer</th>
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
                  <td colSpan={10} className="py-16 text-center text-slate-500">
                    <Loader2 className="h-6 w-6 animate-spin inline-block mr-2" />
                    Loading attachments…
                  </td>
                </tr>
              ) : records.length === 0 ? (
                <tr>
                  <td colSpan={10} className="py-16 text-center text-slate-500">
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
                            {row.source_zip_name && (
                              <div className="text-xs text-slate-500 flex items-center gap-1 truncate max-w-[14rem]">
                                <FileArchive className="h-3 w-3 shrink-0" />
                                {row.source_zip_name}
                              </div>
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
                      </td>
                      <td className="px-3 py-3">
                        <div className="text-slate-800">{row.buyer_name || <span className="text-slate-400">—</span>}</div>
                        {row.agent_name && <div className="text-xs text-slate-500">Agent: {row.agent_name}</div>}
                      </td>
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
                        ) : (
                          <p className="text-xs text-slate-700 line-clamp-3" title={row.ai_summary || ""}>
                            {row.ai_summary || "—"}
                          </p>
                        )}
                      </td>
                      <td className="px-3 py-3 whitespace-nowrap">
                        <div className="text-slate-800 text-xs font-medium">{row.uploaded_by_name || "—"}</div>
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
                <div className="lg:col-span-3 rounded-lg border bg-slate-100 overflow-hidden">
                  {viewRow.file_kind === "pdf" ? (
                    <iframe
                      src={`${formatS3Url(viewRow.file_url)}#view=FitH`}
                      title={viewRow.file_name}
                      className="w-full h-[70vh] bg-white"
                    />
                  ) : (
                    <div className="h-[70vh] overflow-auto flex items-start justify-center p-2">
                      <img src={formatS3Url(viewRow.file_url)} alt={viewRow.file_name} className="max-w-full h-auto" />
                    </div>
                  )}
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

                  {viewRow.status === "failed" && (
                    <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700">
                      AI reading failed: {viewRow.ai_error || "unknown error"}
                    </div>
                  )}

                  <div className="rounded-lg border bg-indigo-50/60 p-3">
                    <div className="text-xs font-semibold uppercase tracking-wide text-indigo-700 mb-1 flex items-center gap-1">
                      <Sparkles className="h-3.5 w-3.5" />
                      AI Summary
                    </div>
                    <p className="text-sm text-slate-800">{viewRow.ai_summary || "—"}</p>
                  </div>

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
                      Uploaded by {viewRow.uploaded_by_name || "—"} · {formatDateTime(viewRow.created_at)}
                    </div>
                    <div>
                      Size {formatBytes(viewRow.stored_size_bytes)}
                      {viewRow.original_size_bytes ? ` (original ${formatBytes(viewRow.original_size_bytes)})` : ""}
                      {viewRow.page_count && viewRow.file_kind === "pdf" ? ` · ${viewRow.page_count} page(s)` : ""}
                    </div>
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
