"use client"

import React, { useEffect, useMemo, useState } from "react"
import { supabase } from "@/lib/supabase/client"
import { useAuth } from "@/contexts/auth-context"
import type { CollectorTransaction } from "@/types/collector"
import {
  COLLECTOR_DOC_CATEGORIES,
  COLLECTOR_READING_FIELDS,
  COLLECTOR_UPLOAD_FILES_TABLE,
  COLLECTOR_UPLOAD_FILE_COLUMNS,
  buildGroupDraft,
  buildUngroupPayload,
  checkGroupDraft,
  explainGroup,
  fileKeyFacts,
  formatPeso,
  getCategoryInfo,
  isStuckReading,
  type CollectorDocCategory,
  type CollectorUploadFile,
  type GroupActor,
  type GroupDraft,
  type GroupDraftField,
} from "@/lib/collector-uploads"
import { groupFilesIntoRecord, type GroupLogUser } from "@/lib/collector-uploads-client"
import { AttachmentViewer } from "@/components/attachment-viewer"
import { formatS3Url, getThumbnailUrl } from "@/utils/s3-url"
import { logNotification } from "@/utils/logNotification"
import { Badge } from "@/components/ui/badge"
import { Checkbox } from "@/components/ui/checkbox"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ExternalLink,
  FileText,
  Layers,
  Link2,
  Loader2,
  Paperclip,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Undo2,
  X,
} from "lucide-react"
import { toast } from "sonner"

export type StaffRole = "super_admin" | "admin" | "secretary"

// ---------------------------------------------------------------------------
// Small shared pieces
// ---------------------------------------------------------------------------

export function manilaDateTime(iso: string | null | undefined): string {
  if (!iso) return "—"
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleString("en-PH", {
    timeZone: "Asia/Manila",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  })
}

export function manilaTime(iso: string | null | undefined): string {
  if (!iso) return ""
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ""
  return d.toLocaleTimeString("en-PH", { timeZone: "Asia/Manila", hour: "numeric", minute: "2-digit" })
}

export function CategoryBadge({ category, className = "" }: { category: string | null | undefined; className?: string }) {
  const info = getCategoryInfo(category)
  if (!info) {
    return (
      <Badge variant="outline" className={`text-[10px] py-0 px-1.5 border-dashed text-slate-500 ${className}`}>
        Not sorted
      </Badge>
    )
  }
  return (
    <Badge variant="outline" className={`text-[10px] py-0 px-1.5 font-semibold ${info.badgeClass} ${className}`}>
      {info.label}
    </Badge>
  )
}

export function ReadStatusChip({ file, reading }: { file: CollectorUploadFile; reading?: boolean }) {
  if (!reading && isStuckReading(file)) {
    return (
      <span
        className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 border border-amber-200"
        title="The AI did not finish reading this file. Use Read again."
      >
        <AlertTriangle className="h-3 w-3" /> Waiting
      </span>
    )
  }
  if (reading || file.status === "processing") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-sky-50 px-1.5 py-0.5 text-[10px] font-medium text-sky-700 border border-sky-200">
        <Loader2 className="h-3 w-3 animate-spin" /> Reading
      </span>
    )
  }
  if (file.status === "unreadable") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-red-50 px-1.5 py-0.5 text-[10px] font-medium text-red-700 border border-red-200">
        <AlertTriangle className="h-3 w-3" /> Unreadable
      </span>
    )
  }
  if (file.status === "failed") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 border border-amber-200">
        <AlertTriangle className="h-3 w-3" /> Not read
      </span>
    )
  }
  return null
}

export function FileThumb({ file, size = "md" }: { file: CollectorUploadFile; size?: "sm" | "md" }) {
  const box = size === "sm" ? "h-12 w-12" : "h-32 w-full"
  if (file.file_kind === "pdf") {
    return (
      <div className={`${box} flex flex-col items-center justify-center bg-slate-100 text-slate-500`}>
        <FileText className={size === "sm" ? "h-5 w-5" : "h-8 w-8"} />
        {size === "md" && <span className="text-[10px] mt-1">PDF{file.page_count ? ` · ${file.page_count} pg` : ""}</span>}
      </div>
    )
  }
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={getThumbnailUrl(file.file_url, 256)}
      alt={file.file_name}
      loading="lazy"
      className={`${box} object-cover bg-slate-100`}
    />
  )
}

// ---------------------------------------------------------------------------
// Database actions (as the signed-in staff user; RLS applies)
// ---------------------------------------------------------------------------

export function actorFromAuth(profile: any, user: any, role: StaffRole): GroupActor {
  return {
    uuid: user?.id || "",
    name: profile?.full_name || profile?.email || user?.email || "Accounting",
    canSetVoucherNo: role === "super_admin" || role === "admin",
  }
}

export function logUserFrom(profile: any, user: any): GroupLogUser {
  return {
    email: profile?.email || user?.email || "",
    name: profile?.full_name || user?.email || "Accounting",
    uuid: profile?.id || user?.id || "",
  }
}

function logAction(profile: any, user: any, action: string, description: string, meta: Record<string, unknown>) {
  const who = logUserFrom(profile, user)
  logNotification(supabase, {
    action,
    description,
    meta: JSON.stringify(meta),
    user_agent: typeof window !== "undefined" ? window.navigator.userAgent : "server",
    user_email: who.email,
    user_name: who.name,
    user_uuid: who.uuid,
  }).catch(() => {})
}

/** Search across a file's developer, collector, numbers, banks and amounts (every word must match). */
export function fileMatchesSearch(file: CollectorUploadFile, q: string): boolean {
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

export async function saveFileCategory(fileId: string, category: CollectorDocCategory): Promise<CollectorUploadFile | null> {
  const { data, error } = await supabase
    .from(COLLECTOR_UPLOAD_FILES_TABLE)
    .update({ doc_category: category, category_source: "manual" })
    .eq("id", fileId)
    .select("*")
    .maybeSingle()
  if (error) {
    toast.error(error.message || "Could not change the file type")
    return null
  }
  return data as CollectorUploadFile | null
}

// ---------------------------------------------------------------------------
// File details
// ---------------------------------------------------------------------------

interface FileDetailDialogProps {
  file: CollectorUploadFile | null
  role: StaffRole
  reading: boolean
  onClose: () => void
  onReadAgain: (file: CollectorUploadFile) => void
  onFileChanged: (file: CollectorUploadFile) => void
  onRemoved: (fileId: string) => void
  onUngrouped: (fileId: string) => void
  onOpenRecord: (recordId: string) => void
}

function valueText(spec: (typeof COLLECTOR_READING_FIELDS)[number], value: unknown): string {
  if (value === null || value === undefined || value === "") return ""
  if (spec.type === "number") return formatPeso(Number(value))
  return String(value)
}

export function CollectorFileDetailDialog({
  file,
  role,
  reading,
  onClose,
  onReadAgain,
  onFileChanged,
  onRemoved,
  onUngrouped,
  onOpenRecord,
}: FileDetailDialogProps) {
  const { profile, user } = useAuth()
  const [busy, setBusy] = useState<"category" | "remove" | "ungroup" | null>(null)
  const [confirm, setConfirm] = useState<"remove" | "ungroup" | null>(null)

  useEffect(() => {
    setConfirm(null)
    setBusy(null)
  }, [file?.id])

  if (!file) return null
  const filled = COLLECTOR_READING_FIELDS.map((spec) => ({ spec, text: valueText(spec, (file as any)[spec.key]) })).filter((f) => f.text)
  const grouped = Boolean(file.group_id)

  const changeCategory = async (value: string) => {
    setBusy("category")
    const updated = await saveFileCategory(file.id, value as CollectorDocCategory)
    setBusy(null)
    if (updated) {
      onFileChanged(updated)
      toast.success(`Marked as ${getCategoryInfo(value)?.label}`)
    }
  }

  const removeFile = async () => {
    setBusy("remove")
    const { error } = await supabase
      .from(COLLECTOR_UPLOAD_FILES_TABLE)
      .update({ is_deleted: true, deleted_at: new Date().toISOString(), deleted_by_name: profile?.full_name || user?.email || "Accounting" })
      .eq("id", file.id)
      .is("group_id", null)
    setBusy(null)
    if (error) {
      toast.error(error.message || "Could not remove the file")
      return
    }
    logAction(profile, user, "collector_upload_removed", `Removed collector upload ${file.file_name} (${file.developer_name || "No developer"}, ${file.collector_name || "collector"})`, {
      file_id: file.id,
      batch_id: file.batch_id,
    })
    toast.success("File removed from Collector Uploads")
    onRemoved(file.id)
  }

  const ungroup = async () => {
    if (!file.group_id) return
    setBusy("ungroup")
    try {
      const { data: record, error } = await supabase.from("collector_transactions").select("*").eq("id", file.group_id).maybeSingle()
      if (error) throw error
      const tx = record as CollectorTransaction | null
      if (tx && tx.workflow_status === "converted_to_sale") {
        toast.error("That record is already converted to a sale, so this file cannot be ungrouped.")
        return
      }
      if (tx && !tx.is_deleted) {
        const { error: txErr } = await supabase
          .from("collector_transactions")
          .update(buildUngroupPayload(tx, file.file_url, new Date().toISOString()))
          .eq("id", tx.id)
        if (txErr) throw txErr
      }
      const { error: fileErr } = await supabase
        .from(COLLECTOR_UPLOAD_FILES_TABLE)
        .update({ group_id: null, grouped_at: null, grouped_by_uuid: null, grouped_by_name: null })
        .eq("id", file.id)
      if (fileErr) throw fileErr
      logAction(profile, user, "collector_upload_ungrouped", `Ungrouped collector upload ${file.file_name} from a Cheque Verification record (${file.developer_name || "No developer"})`, {
        file_id: file.id,
        collector_transaction_id: file.group_id,
      })
      toast.success("File is back in pending for grouping. Its attachment was taken off the record.")
      onUngrouped(file.id)
    } catch (err: any) {
      toast.error(err?.message || "Could not ungroup the file")
    } finally {
      setBusy(null)
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-6xl max-h-[94vh] overflow-y-auto bg-white text-slate-900">
        <DialogHeader>
          <DialogTitle className="flex flex-wrap items-center gap-2 text-[#001f3f]">
            <CategoryBadge category={file.doc_category} className="text-xs" />
            <span className="break-all">{file.file_name}</span>
          </DialogTitle>
          <DialogDescription>
            {file.developer_name || "No developer"} · uploaded by {file.collector_name || "collector"} on {manilaDateTime(file.created_at)}
            {file.assigned_area ? ` · ${file.assigned_area}` : ""}
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-4 lg:grid-cols-[1fr_380px]">
          <AttachmentViewer
            key={file.id}
            src={formatS3Url(file.file_url)}
            fileKind={file.file_kind}
            fileName={file.file_name}
            className="h-[62vh]"
          />

          <div className="space-y-3 text-sm">
            <div className="rounded-lg border bg-slate-50 p-3 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-slate-600">What is this file?</span>
                <ReadStatusChip file={file} reading={reading} />
              </div>
              <Select value={file.doc_category || ""} onValueChange={changeCategory} disabled={busy !== null || grouped}>
                <SelectTrigger className="bg-white">
                  <SelectValue placeholder="Choose the document type" />
                </SelectTrigger>
                <SelectContent>
                  {COLLECTOR_DOC_CATEGORIES.map((c) => (
                    <SelectItem key={c.key} value={c.key}>
                      {c.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-[11px] text-slate-500">
                {file.category_source === "manual"
                  ? "Set by accounting."
                  : file.category_source === "collector"
                    ? "Set by the collector."
                    : file.doc_category
                      ? `Sorted by AI${file.document_type ? ` as "${file.document_type}"` : ""}.`
                      : "Not sorted yet."}
              </p>
              {file.unreadable_reason && <p className="text-xs text-red-700">{file.unreadable_reason}</p>}
              {file.status === "failed" && file.ai_error && <p className="text-xs text-amber-800">{file.ai_error}</p>}
            </div>

            {grouped && (
              <div className="rounded-lg border border-teal-200 bg-teal-50 p-3 text-xs text-teal-900 space-y-2">
                <div className="flex items-center gap-1.5 font-semibold">
                  <Link2 className="h-3.5 w-3.5" /> Grouped into a Cheque Verification record
                </div>
                <div>
                  By {file.grouped_by_name || "accounting"} on {manilaDateTime(file.grouped_at)}
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" variant="outline" className="h-7 bg-white" onClick={() => onOpenRecord(file.group_id!)}>
                    <ExternalLink className="h-3.5 w-3.5 mr-1" /> Open record
                  </Button>
                  {confirm === "ungroup" ? (
                    <>
                      <Button size="sm" className="h-7 bg-amber-600 hover:bg-amber-700 text-white" disabled={busy !== null} onClick={ungroup}>
                        {busy === "ungroup" ? <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" /> : <Undo2 className="h-3.5 w-3.5 mr-1" />}
                        Yes, ungroup
                      </Button>
                      <Button size="sm" variant="ghost" className="h-7" onClick={() => setConfirm(null)}>
                        Cancel
                      </Button>
                    </>
                  ) : (
                    <Button size="sm" variant="outline" className="h-7 bg-white" onClick={() => setConfirm("ungroup")}>
                      <Undo2 className="h-3.5 w-3.5 mr-1" /> Ungroup
                    </Button>
                  )}
                </div>
                {confirm === "ungroup" && (
                  <p className="text-[11px]">This takes the file's attachment off the record and puts the file back in pending. The record's other details stay as they are.</p>
                )}
              </div>
            )}

            {file.ai_summary && <p className="rounded-lg border p-3 text-xs text-slate-700 leading-relaxed">{file.ai_summary}</p>}

            {filled.length > 0 && (
              <div className="rounded-lg border divide-y text-xs">
                {filled.map(({ spec, text }) => (
                  <div key={spec.key} className="flex justify-between gap-3 px-3 py-1.5">
                    <span className="text-slate-500 shrink-0">{spec.label}</span>
                    <span className="font-medium text-slate-900 text-right break-words">{text}</span>
                  </div>
                ))}
              </div>
            )}

            {(file.related_numbers?.length || 0) > 0 && (
              <div className="text-xs">
                <div className="font-semibold text-slate-600 mb-1">Other numbers on this file</div>
                <div className="flex flex-wrap gap-1">
                  {file.related_numbers!.map((r, i) => (
                    <Badge key={i} variant="outline" className="text-[10px] font-normal">
                      {r.label}: {r.value}
                    </Badge>
                  ))}
                </div>
              </div>
            )}

            {(file.line_items?.length || 0) > 0 && (
              <div className="text-xs">
                <div className="font-semibold text-slate-600 mb-1">Rows on the document</div>
                <div className="rounded-lg border divide-y max-h-40 overflow-y-auto">
                  {file.line_items!.map((item, i) => (
                    <div key={i} className="px-2 py-1 flex justify-between gap-2">
                      <span className="text-slate-700">
                        {[item.invoice_number && `#${item.invoice_number}`, item.buyer, item.project, item.unit, item.description].filter(Boolean).join(" · ") || "—"}
                      </span>
                      <span className="font-medium whitespace-nowrap">{item.amount !== null ? formatPeso(item.amount) : ""}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {(file.key_fields?.length || 0) > 0 && (
              <details className="text-xs">
                <summary className="cursor-pointer font-semibold text-slate-600">More details the AI read ({file.key_fields!.length})</summary>
                <div className="mt-1 rounded-lg border divide-y">
                  {file.key_fields!.map((k, i) => (
                    <div key={i} className="flex justify-between gap-3 px-3 py-1">
                      <span className="text-slate-500">{k.label}</span>
                      <span className="text-right break-words">{k.value}</span>
                    </div>
                  ))}
                </div>
              </details>
            )}

            {file.raw_text && (
              <details className="text-xs">
                <summary className="cursor-pointer font-semibold text-slate-600">Text on the document</summary>
                <pre className="mt-1 max-h-48 overflow-y-auto whitespace-pre-wrap rounded-lg border bg-slate-50 p-2 font-sans text-[11px] text-slate-700">
                  {file.raw_text}
                </pre>
              </details>
            )}

            <div className="flex flex-wrap gap-2 pt-1">
              <Button size="sm" variant="outline" disabled={reading} onClick={() => onReadAgain(file)}>
                <RefreshCw className={`h-3.5 w-3.5 mr-1 ${reading ? "animate-spin" : ""}`} /> Read again
              </Button>
              {!grouped &&
                (confirm === "remove" ? (
                  <>
                    <Button size="sm" className="bg-red-600 hover:bg-red-700 text-white" disabled={busy !== null} onClick={removeFile}>
                      {busy === "remove" ? <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" /> : <Trash2 className="h-3.5 w-3.5 mr-1" />}
                      Yes, remove
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setConfirm(null)}>
                      Cancel
                    </Button>
                  </>
                ) : (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="text-red-600 hover:bg-red-50 hover:text-red-700"
                    onClick={() => setConfirm("remove")}
                  >
                    <Trash2 className="h-3.5 w-3.5 mr-1" /> Remove file
                  </Button>
                ))}
            </div>
            {confirm === "remove" && (
              <p className="text-[11px] text-slate-500">Use this for duplicates or wrong uploads. The collector will see it as removed.</p>
            )}
            <p className="text-[10px] text-slate-400">
              {file.ai_model ? `Read by ${file.ai_model} on ${manilaDateTime(file.analyzed_at)}` : "Not read by the AI yet"}
              {role === "super_admin" && file.device_used ? ` · Device: ${file.device_used}` : ""}
            </p>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}

// ---------------------------------------------------------------------------
// Group dialog
// ---------------------------------------------------------------------------

const EMPTY_DRAFT: GroupDraft = {
  invoice_number: "",
  invoice_date: "",
  commission_amount: "",
  voucher_number: "",
  cheque_number: "",
  cheque_bank: "",
  cheque_date: "",
  cheque_amount: "",
  withholding_tax: "",
  deposit_bank: "",
  deposit_reference_no: "",
  deposit_amount: "",
  deposit_date: "",
  remarks: "",
}

const DRAFT_FIELDS: Array<{ key: GroupDraftField; label: string; type?: "date" | "money"; section: string }> = [
  { key: "invoice_number", label: "Invoice no.", section: "Invoice" },
  { key: "invoice_date", label: "Invoice date", type: "date", section: "Invoice" },
  { key: "commission_amount", label: "Invoice amount", type: "money", section: "Invoice" },
  { key: "voucher_number", label: "Check voucher no.", section: "Check" },
  { key: "cheque_number", label: "Check no.", section: "Check" },
  { key: "cheque_bank", label: "Check bank", section: "Check" },
  { key: "cheque_date", label: "Check date", type: "date", section: "Check" },
  { key: "cheque_amount", label: "Check amount", type: "money", section: "Check" },
  { key: "withholding_tax", label: "Withholding tax (EWT)", type: "money", section: "Check" },
  { key: "deposit_bank", label: "Deposit bank", section: "Deposit" },
  { key: "deposit_reference_no", label: "Deposit ref. no.", section: "Deposit" },
  { key: "deposit_amount", label: "Deposit amount", type: "money", section: "Deposit" },
  { key: "deposit_date", label: "Deposit date", type: "date", section: "Deposit" },
]

const WORKFLOW_LABEL: Record<string, string> = {
  invoice_issued: "Draft / Invoice only",
  cheque_collected: "Cheque collected",
  deposited: "Deposited",
  verified: "Verified",
  returned: "Returned",
  converted_to_sale: "Converted",
}

function developerKeyOf(d: { developer_tin_id: string | null; developer_name: string | null }): string {
  return d.developer_tin_id || `name:${(d.developer_name || "").trim().toLowerCase()}`
}

interface GroupFilesDialogProps {
  files: CollectorUploadFile[] | null
  role: StaffRole
  /** a short note on a file in the attachment picker, e.g. "In group #3" */
  noteFor?: (fileId: string) => string | null
  onClose: () => void
  onFileChanged: (file: CollectorUploadFile) => void
  onGrouped: (record: CollectorTransaction, fileIds: string[], mode: "new" | "existing") => void
}

export function GroupFilesDialog({ files, role, noteFor, onClose, onFileChanged, onGrouped }: GroupFilesDialogProps) {
  const { profile, user } = useAuth()
  const [items, setItems] = useState<CollectorUploadFile[]>([])
  const [mode, setMode] = useState<"new" | "existing">("new")
  const [draft, setDraft] = useState<GroupDraft>(EMPTY_DRAFT)
  const [edited, setEdited] = useState<Set<GroupDraftField>>(new Set())
  const [devKey, setDevKey] = useState("")
  const [records, setRecords] = useState<CollectorTransaction[]>([])
  const [recordsLoading, setRecordsLoading] = useState(false)
  const [recordId, setRecordId] = useState("")
  const [saving, setSaving] = useState(false)
  const [categoryBusy, setCategoryBusy] = useState<string | null>(null)
  const [pickerOpen, setPickerOpen] = useState(false)

  const open = Boolean(files)
  const actor = actorFromAuth(profile, user, role)

  // Fresh start each time the dialog opens
  useEffect(() => {
    if (!files) return
    setItems(files)
    setMode("new")
    setEdited(new Set())
    setDraft(buildGroupDraft(files))
    setDevKey(files[0] ? developerKeyOf(files[0]) : "")
    setRecordId("")
    setSaving(false)
    setPickerOpen(false)
  }, [files])

  // Re-fill the fields the user has not typed in when the files or their types change
  useEffect(() => {
    if (items.length === 0) return
    const auto = buildGroupDraft(items)
    setDraft((prev) => {
      const next = { ...auto }
      for (const key of edited) next[key] = prev[key]
      return next
    })
    // `edited` is read but must not re-run this (typing would reset other fields)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items])

  const developers = useMemo(() => {
    const map = new Map<string, { key: string; developer_tin_id: string | null; developer_name: string | null }>()
    for (const f of items) {
      const key = developerKeyOf(f)
      if (!map.has(key)) map.set(key, { key, developer_tin_id: f.developer_tin_id, developer_name: f.developer_name })
    }
    return Array.from(map.values())
  }, [items])
  const developer = developers.find((d) => d.key === devKey) || developers[0] || null

  // Open records of this developer (for "Add to an existing record")
  useEffect(() => {
    if (!open || mode !== "existing" || !developer) return
    let cancelled = false
    const load = async () => {
      setRecordsLoading(true)
      let q = supabase
        .from("collector_transactions")
        .select("*")
        .eq("is_deleted", false)
        .neq("workflow_status", "converted_to_sale")
        .order("updated_at", { ascending: false })
        .limit(40)
      if (developer.developer_tin_id) q = q.eq("developer_tin_id", developer.developer_tin_id)
      else q = q.ilike("developer_name", developer.developer_name || "")
      if (role !== "super_admin" && profile?.assigned_area) q = q.eq("assigned_area", profile.assigned_area)
      const { data, error } = await q
      if (cancelled) return
      setRecordsLoading(false)
      if (error) {
        toast.error(error.message || "Could not load the developer's records")
        return
      }
      setRecords((data || []) as CollectorTransaction[])
    }
    load()
    return () => {
      cancelled = true
    }
  }, [open, mode, developer?.key, developer?.developer_tin_id, developer?.developer_name, role, profile?.assigned_area])

  const connections = useMemo(() => explainGroup(items), [items])
  const checks = useMemo(() => checkGroupDraft(draft, items), [draft, items])
  const selectedRecord = records.find((r) => r.id === recordId) || null

  const setField = (key: GroupDraftField, value: string) => {
    setDraft((prev) => ({ ...prev, [key]: value }))
    setEdited((prev) => new Set(prev).add(key))
  }

  const changeCategory = async (file: CollectorUploadFile, value: string) => {
    setCategoryBusy(file.id)
    const updated = await saveFileCategory(file.id, value as CollectorDocCategory)
    setCategoryBusy(null)
    if (!updated) return
    setItems((prev) => prev.map((f) => (f.id === updated.id ? updated : f)))
    onFileChanged(updated)
  }

  const removeItem = (fileId: string) => {
    setItems((prev) => (prev.length <= 1 ? prev : prev.filter((f) => f.id !== fileId)))
  }

  const addItems = (picked: CollectorUploadFile[]) => {
    setItems((prev) => [...prev, ...picked.filter((p) => !prev.some((f) => f.id === p.id))])
    setPickerOpen(false)
  }

  const save = async () => {
    if (items.length === 0 || !developer) return
    if (mode === "existing" && !selectedRecord) {
      toast.error("Choose the record to add these files to.")
      return
    }
    setSaving(true)
    try {
      const result = await groupFilesIntoRecord({
        files: items,
        draft,
        actor,
        developer: { developer_tin_id: developer.developer_tin_id, developer_name: developer.developer_name },
        mode,
        recordId: selectedRecord?.id,
        logAs: logUserFrom(profile, user),
      })
      if ("error" in result) {
        toast.error(result.error)
        return
      }
      if (result.linked < items.length) {
        toast.warning(`${items.length - result.linked} file(s) could not be linked to the record. Refresh to check.`)
      }
      onGrouped(result.record, items.map((f) => f.id), mode)
    } finally {
      setSaving(false)
    }
  }

  if (!files) return null
  const sections = ["Invoice", "Check", "Deposit"]

  return (
    <Dialog open={open} onOpenChange={(o) => !o && !saving && onClose()}>
      <DialogContent className="max-w-6xl max-h-[94vh] overflow-y-auto bg-white text-slate-900">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-[#001f3f]">
            <Layers className="h-5 w-5 text-indigo-600" />
            Group {items.length} file{items.length === 1 ? "" : "s"}
          </DialogTitle>
          <DialogDescription>
            Check that these documents belong together, fix anything the AI misread, then save them as one Cheque
            Verification record. It then follows the usual Review → Verify → Convert to Sale steps.
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
          {/* Files */}
          <div className="space-y-3">
            <div className="space-y-2">
              {items.map((f) => (
                <div key={f.id} className="flex gap-3 rounded-lg border p-2">
                  <a href={formatS3Url(f.file_url)} target="_blank" rel="noreferrer" className="shrink-0 overflow-hidden rounded" title="Open the file">
                    <FileThumb file={f} size="sm" />
                  </a>
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center gap-2">
                      <Select value={f.doc_category || ""} onValueChange={(v) => changeCategory(f, v)} disabled={categoryBusy === f.id || saving}>
                        <SelectTrigger className={`h-7 w-[170px] text-xs ${getCategoryInfo(f.doc_category)?.txColumn ? "" : "border-rose-300 bg-rose-50"}`}>
                          <SelectValue placeholder="What is this?" />
                        </SelectTrigger>
                        <SelectContent>
                          {COLLECTOR_DOC_CATEGORIES.map((c) => (
                            <SelectItem key={c.key} value={c.key}>
                              {c.label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <ReadStatusChip file={f} />
                      {items.length > 1 && (
                        <button
                          type="button"
                          onClick={() => removeItem(f.id)}
                          className="ml-auto rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                          title="Leave this file out of the group"
                          disabled={saving}
                        >
                          <X className="h-4 w-4" />
                        </button>
                      )}
                    </div>
                    <div className="text-[11px] text-slate-700">{fileKeyFacts(f).join(" · ") || <span className="italic text-slate-400">No details read</span>}</div>
                    <div className="text-[10px] text-slate-400 truncate">
                      {f.collector_name || "Collector"} · {manilaDateTime(f.created_at)} · {f.file_name}
                    </div>
                  </div>
                </div>
              ))}
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="w-full border-dashed text-indigo-700 hover:bg-indigo-50"
                onClick={() => setPickerOpen(true)}
                disabled={saving}
              >
                <Paperclip className="h-3.5 w-3.5 mr-1.5" /> Add attachments from the uploaded files
              </Button>
            </div>

            {connections.length > 0 && (
              <div className="rounded-lg border border-indigo-200 bg-indigo-50/60 p-3 text-xs text-indigo-900">
                <div className="font-semibold mb-1 flex items-center gap-1.5">
                  <Link2 className="h-3.5 w-3.5" /> Why these look connected
                </div>
                <ul className="list-disc pl-4 space-y-0.5">
                  {connections.slice(0, 8).map((r) => (
                    <li key={r}>{r}</li>
                  ))}
                </ul>
              </div>
            )}

            {checks.length > 0 && (
              <div className="space-y-1">
                {checks.map((c) => (
                  <div
                    key={c.text}
                    className={`flex items-start gap-1.5 rounded-md px-2.5 py-1.5 text-xs ${
                      c.level === "ok" ? "bg-emerald-50 text-emerald-800" : "bg-amber-50 text-amber-900"
                    }`}
                  >
                    {c.level === "ok" ? <CheckCircle2 className="h-3.5 w-3.5 mt-0.5 shrink-0" /> : <AlertTriangle className="h-3.5 w-3.5 mt-0.5 shrink-0" />}
                    <span className="flex-1">
                      {c.text}
                      {c.fix && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="ml-2 h-6 px-2 text-xs bg-white"
                          onClick={() => setField(c.fix!.field, c.fix!.value)}
                        >
                          {c.fix.label}
                        </Button>
                      )}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Record */}
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex rounded-lg border bg-white p-1 shadow-sm">
                <Button
                  type="button"
                  size="sm"
                  variant={mode === "new" ? "default" : "ghost"}
                  className={mode === "new" ? "bg-[#001f3f] text-white" : "text-slate-700"}
                  onClick={() => setMode("new")}
                >
                  New record
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={mode === "existing" ? "default" : "ghost"}
                  className={mode === "existing" ? "bg-[#001f3f] text-white" : "text-slate-700"}
                  onClick={() => setMode("existing")}
                >
                  Add to an existing record
                </Button>
              </div>
            </div>

            <div className="space-y-1.5">
              <Label className="text-xs">Developer</Label>
              {developers.length > 1 ? (
                <Select value={developer?.key || ""} onValueChange={setDevKey}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {developers.map((d) => (
                      <SelectItem key={d.key} value={d.key}>
                        {d.developer_name || "No developer"}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : (
                <div className="rounded-md border bg-slate-50 px-3 py-2 text-sm font-semibold">{developer?.developer_name || "No developer"}</div>
              )}
            </div>

            {mode === "existing" && (
              <div className="space-y-1.5">
                <Label className="text-xs">Record to add these files to</Label>
                {recordsLoading ? (
                  <div className="flex items-center gap-2 text-xs text-slate-500">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading this developer's open records...
                  </div>
                ) : records.length === 0 ? (
                  <p className="text-xs text-slate-500">This developer has no open records (not yet converted to a sale). Use New record.</p>
                ) : (
                  <Select value={recordId} onValueChange={setRecordId}>
                    <SelectTrigger>
                      <SelectValue placeholder="Choose a record" />
                    </SelectTrigger>
                    <SelectContent>
                      {records.map((r) => (
                        <SelectItem key={r.id} value={r.id}>
                          {[
                            r.invoice_date,
                            WORKFLOW_LABEL[r.workflow_status] || r.workflow_status,
                            r.cheque_number ? `Check #${r.cheque_number}` : null,
                            r.commission_amount !== null ? formatPeso(r.commission_amount) : null,
                            r.deposit_amount !== null ? `Dep. ${formatPeso(r.deposit_amount)}` : null,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
                <p className="text-[11px] text-slate-500">
                  The files are added to the record's attachments. Only the record's empty fields are filled from the form below.
                </p>
              </div>
            )}

            {sections.map((section) => (
              <div key={section} className="space-y-2">
                <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">{section}</div>
                <div className="grid grid-cols-2 gap-2">
                  {DRAFT_FIELDS.filter((f) => f.section === section).map((f) => (
                    <div key={f.key} className="space-y-1">
                      <Label className="text-[11px] text-slate-600">
                        {f.label}
                        {f.key === "voucher_number" && !actor.canSetVoucherNo ? " (saved in remarks)" : ""}
                      </Label>
                      <Input
                        type={f.type === "date" ? "date" : "text"}
                        inputMode={f.type === "money" ? "decimal" : undefined}
                        value={draft[f.key]}
                        onChange={(e) => setField(f.key, e.target.value)}
                        className="h-8 text-sm"
                        placeholder={f.type === "money" ? "0.00" : ""}
                      />
                    </div>
                  ))}
                </div>
              </div>
            ))}

            <div className="space-y-1">
              <Label className="text-[11px] text-slate-600">Remarks</Label>
              <Textarea
                value={draft.remarks}
                onChange={(e) => setField("remarks", e.target.value)}
                rows={2}
                className="text-sm"
                placeholder="Optional note for the record"
              />
            </div>

            <div className="flex flex-wrap justify-end gap-2 border-t pt-3">
              <Button variant="outline" onClick={onClose} disabled={saving}>
                Cancel
              </Button>
              <Button onClick={save} disabled={saving || items.length === 0 || (mode === "existing" && !selectedRecord)} className="bg-indigo-600 hover:bg-indigo-700 text-white">
                {saving ? <Loader2 className="h-4 w-4 mr-1.5 animate-spin" /> : <Layers className="h-4 w-4 mr-1.5" />}
                {mode === "new" ? "Create record" : "Add to record"}
              </Button>
            </div>
          </div>
        </div>
        <AttachmentPickerDialog
          open={pickerOpen}
          role={role}
          developer={developer}
          excludeIds={items.map((f) => f.id)}
          noteFor={noteFor}
          onClose={() => setPickerOpen(false)}
          onPick={addItems}
        />
      </DialogContent>
    </Dialog>
  )
}

// ---------------------------------------------------------------------------
// Attachment picker: more files from what the collectors already uploaded
// ---------------------------------------------------------------------------

const PICKER_LIMIT = 1000

interface AttachmentPickerDialogProps {
  open: boolean
  role: StaffRole
  /** shows this developer's files first (the "This developer only" switch) */
  developer: { developer_tin_id: string | null; developer_name: string | null } | null
  /** files already in the group */
  excludeIds: string[]
  /** a short note on a file, e.g. "In group #3" */
  noteFor?: (fileId: string) => string | null
  onClose: () => void
  onPick: (files: CollectorUploadFile[]) => void
}

/** Lets accounting add more of the pending collector uploads to a group (nothing new is uploaded). */
export function AttachmentPickerDialog({ open, role, developer, excludeIds, noteFor, onClose, onPick }: AttachmentPickerDialogProps) {
  const { profile } = useAuth()
  const [pool, setPool] = useState<CollectorUploadFile[]>([])
  const [loading, setLoading] = useState(false)
  const [sameDeveloper, setSameDeveloper] = useState(true)
  const [searchInput, setSearchInput] = useState("")
  const [category, setCategory] = useState("all")
  const [picked, setPicked] = useState<Set<string>>(new Set())

  useEffect(() => {
    if (!open) return
    setPicked(new Set())
    setSearchInput("")
    setCategory("all")
    setSameDeveloper(Boolean(developer))
    let cancelled = false
    const load = async () => {
      setLoading(true)
      let q = supabase
        .from(COLLECTOR_UPLOAD_FILES_TABLE)
        .select(COLLECTOR_UPLOAD_FILE_COLUMNS)
        .eq("is_deleted", false)
        .is("group_id", null)
      if (role !== "super_admin" && profile?.assigned_area) q = q.eq("assigned_area", profile.assigned_area)
      const { data, error } = await q
        .order("batch_date", { ascending: false })
        .order("created_at", { ascending: true })
        .range(0, PICKER_LIMIT - 1)
      if (cancelled) return
      setLoading(false)
      if (error) {
        toast.error(error.message || "Could not load the uploaded files")
        return
      }
      setPool((data || []) as unknown as CollectorUploadFile[])
    }
    load()
    return () => {
      cancelled = true
    }
    // developer is read once per opening
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, role, profile?.assigned_area])

  const devKey = developer ? developerKeyOf(developer) : null
  const search = searchInput.trim()
  const available = useMemo(() => pool.filter((f) => !excludeIds.includes(f.id)), [pool, excludeIds])
  const list = useMemo(
    () =>
      available.filter((f) => {
        if (sameDeveloper && devKey && developerKeyOf(f) !== devKey) return false
        if (category === "unsorted" ? getCategoryInfo(f.doc_category)?.txColumn : category !== "all" && f.doc_category !== category) return false
        return fileMatchesSearch(f, search)
      }),
    [available, sameDeveloper, devKey, category, search]
  )
  const otherDevelopers = devKey ? available.filter((f) => developerKeyOf(f) !== devKey).length : 0

  const toggle = (id: string) =>
    setPicked((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-5xl max-h-[90vh] overflow-y-auto bg-white text-slate-900">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-[#001f3f]">
            <Paperclip className="h-5 w-5 text-indigo-600" /> Add attachments
          </DialogTitle>
          <DialogDescription>
            Pick more of the files the collectors already uploaded (still pending) to put in this group.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div className="flex flex-col md:flex-row gap-2">
            <div className="relative flex-1">
              <Search className="h-4 w-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <Input
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder="Search invoice / check no., bank, amount, collector..."
                className="pl-9"
              />
            </div>
            {developer && (
              <label className="flex items-center gap-2 rounded-md border px-3 py-1.5 text-xs text-slate-700">
                <Checkbox checked={sameDeveloper} onCheckedChange={(v) => setSameDeveloper(Boolean(v))} aria-label="This developer only" />
                Only {developer.developer_name || "this developer"}
                {sameDeveloper && otherDevelopers > 0 ? ` (${otherDevelopers} more from other developers)` : ""}
              </label>
            )}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {[{ key: "all", label: "All" }, ...COLLECTOR_DOC_CATEGORIES.filter((c) => c.key !== "other").map((c) => ({ key: c.key, label: c.label })), { key: "unsorted", label: "Other / not sorted" }].map(
              (c) => (
                <button
                  key={c.key}
                  type="button"
                  onClick={() => setCategory(c.key)}
                  className={`rounded-full border px-2.5 py-1 text-xs font-medium ${
                    category === c.key ? "border-[#001f3f] bg-[#001f3f] text-white" : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
                  }`}
                >
                  {c.label}
                </button>
              )
            )}
          </div>

          {loading ? (
            <div className="flex items-center justify-center py-12 text-slate-500">
              <Loader2 className="h-5 w-5 animate-spin mr-2" /> Loading the uploaded files...
            </div>
          ) : list.length === 0 ? (
            <p className="py-10 text-center text-sm text-slate-500">
              {available.length === 0 ? "No other pending files." : "No pending files match. Try another filter."}
            </p>
          ) : (
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2">
              {list.map((f) => {
                const on = picked.has(f.id)
                const note = noteFor?.(f.id)
                return (
                  <button
                    key={f.id}
                    type="button"
                    onClick={() => toggle(f.id)}
                    aria-pressed={on}
                    className={`relative overflow-hidden rounded-lg border bg-white text-left transition ${on ? "ring-2 ring-indigo-500 border-indigo-400" : "hover:shadow-sm"}`}
                    title={f.file_name}
                  >
                    <FileThumb file={f} />
                    <span
                      className={`absolute left-1.5 top-1.5 flex h-5 w-5 items-center justify-center rounded border shadow ${
                        on ? "border-indigo-600 bg-indigo-600 text-white" : "border-slate-300 bg-white/90"
                      }`}
                    >
                      {on && <Check className="h-3.5 w-3.5" />}
                    </span>
                    <span className="absolute right-1.5 top-1.5">
                      <ReadStatusChip file={f} />
                    </span>
                    <div className="p-2 space-y-1">
                      <CategoryBadge category={f.doc_category} />
                      <div className="text-[11px] leading-snug text-slate-800 min-h-[2.2em]">
                        {fileKeyFacts(f).slice(0, 2).map((t) => (
                          <div key={t} className="truncate">
                            {t}
                          </div>
                        ))}
                      </div>
                      {!sameDeveloper && <div className="truncate text-[10px] font-medium text-slate-600">{f.developer_name || "No developer"}</div>}
                      <div className="truncate text-[10px] text-slate-400">
                        {f.batch_date || ""} · {f.collector_name || "Collector"}
                      </div>
                      {note && <div className="truncate text-[10px] font-medium text-indigo-700">{note}</div>}
                    </div>
                  </button>
                )
              })}
            </div>
          )}
          {pool.length >= PICKER_LIMIT && <p className="text-[11px] text-amber-700">Showing the newest {PICKER_LIMIT.toLocaleString()} pending files. Search to narrow the list.</p>}

          <div className="sticky bottom-0 flex flex-wrap items-center justify-end gap-2 border-t bg-white pt-3">
            <span className="mr-auto text-xs text-slate-500">{picked.size} selected</span>
            <Button variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button
              className="bg-indigo-600 hover:bg-indigo-700 text-white"
              disabled={picked.size === 0}
              onClick={() => onPick(pool.filter((f) => picked.has(f.id)))}
            >
              <Plus className="h-4 w-4 mr-1.5" /> Add {picked.size || ""} attachment{picked.size === 1 ? "" : "s"}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
