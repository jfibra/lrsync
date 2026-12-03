"use client"

import { useState, useEffect, useRef } from "react"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import {
  Paperclip,
  Upload,
  FileText,
  ExternalLink,
  Trash2,
  Loader2,
  X,
  Image as ImageIcon,
  FileSpreadsheet,
} from "lucide-react"
import { toast } from "sonner"
import { supabase } from "@/lib/supabase/client"
import { logNotification } from "@/utils/logNotification"
import {
  ATTACHMENT_ACCEPT,
  getAttachmentKind,
  isSupportedAttachmentFile,
} from "@/lib/attachment-types"
import { formatS3Url } from "@/utils/s3-url"

export interface ExpensePotAttachment {
  name: string
  url: string
  category: string
  categoryLabel: string
  uploaded_by?: string
  uploaded_at?: string
}

export const EXPENSE_POT_CATEGORIES = [
  { value: "proof_of_transfer", label: "Proof of Transfer (POT)" },
  { value: "official_receipt", label: "Official Receipt (OR)" },
  { value: "invoice", label: "Invoice" },
  { value: "other", label: "Other Supporting File" },
]

export function parseExpensePotAttachments(raw: any): ExpensePotAttachment[] {
  if (!raw) return []
  let arr: any[] = []
  if (Array.isArray(raw)) {
    arr = raw
  } else if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) arr = parsed
    } catch {
      return []
    }
  }
  return arr
    .filter((item) => item && (typeof item === "string" || item.url))
    .map((item, idx) => {
      if (typeof item === "string") {
        return {
          name: item.split("/").pop() || `Attachment ${idx + 1}`,
          url: item,
          category: "proof_of_transfer",
          categoryLabel: "Proof of Transfer (POT)",
        }
      }
      return {
        name: item.name || String(item.url).split("/").pop() || `Attachment ${idx + 1}`,
        url: item.url,
        category: item.category || "proof_of_transfer",
        categoryLabel:
          item.categoryLabel ||
          EXPENSE_POT_CATEGORIES.find((c) => c.value === item.category)?.label ||
          "Proof of Transfer (POT)",
        uploaded_by: item.uploaded_by,
        uploaded_at: item.uploaded_at,
      }
    })
}

interface ExpensePotAttachmentsModalProps {
  open: boolean
  invoice: any | null
  profile: any
  onClose: () => void
  onUpdated: (invoiceId: string, updatedAttachments: ExpensePotAttachment[]) => void
}

export function ExpensePotAttachmentsModal({
  open,
  invoice,
  profile,
  onClose,
  onUpdated,
}: ExpensePotAttachmentsModalProps) {
  const [attachments, setAttachments] = useState<ExpensePotAttachment[]>([])
  const [activeCategory, setActiveCategory] = useState<string>("proof_of_transfer")
  const [stagedFiles, setStagedFiles] = useState<Array<{ file: File; category: string }>>([])
  const [uploading, setUploading] = useState(false)
  const [removingIdx, setRemovingIdx] = useState<number | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (open && invoice) {
      setAttachments(parseExpensePotAttachments(invoice.pot_attachments))
      setStagedFiles([])
      setActiveCategory("proof_of_transfer")
    }
  }, [open, invoice])

  const getCategoryLabel = (val: string) =>
    EXPENSE_POT_CATEGORIES.find((c) => c.value === val)?.label || "Proof of Transfer (POT)"

  const addFiles = (incoming: File[]) => {
    const valid = incoming.filter((f) => isSupportedAttachmentFile(f))
    if (valid.length !== incoming.length) {
      toast.error("Only Images, PDF, Excel (.xlsx/.xls), and CSV files are allowed.")
    }
    if (valid.length > 0) {
      setStagedFiles((prev) => [
        ...prev,
        ...valid.map((file) => ({ file, category: activeCategory })),
      ])
    }
  }

  const handleUploadAll = async () => {
    if (!invoice || stagedFiles.length === 0) return
    setUploading(true)
    try {
      const newlyUploaded: ExpensePotAttachment[] = []

      for (let i = 0; i < stagedFiles.length; i++) {
        const { file, category } = stagedFiles[i]
        const presignRes = await fetch("/api/get-s3-upload-url", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            fileName: file.name,
            fileType: file.type || "application/octet-stream",
            category: "expense-invoice",
            attachmentType: category,
            reportNumber: invoice.invoice_number || invoice.id,
          }),
        })
        if (!presignRes.ok) {
          const err = await presignRes.json().catch(() => ({}))
          throw new Error(err.error || "Failed to get upload URL")
        }
        const { uploadUrl, publicUrl } = await presignRes.json()

        const putRes = await fetch(uploadUrl, {
          method: "PUT",
          headers: { "Content-Type": file.type || "application/octet-stream" },
          body: file,
        })
        if (!putRes.ok) {
          throw new Error(`Upload failed (${putRes.status})`)
        }

        newlyUploaded.push({
          name: file.name,
          url: publicUrl,
          category,
          categoryLabel: getCategoryLabel(category),
          uploaded_by: profile?.full_name || profile?.email || "Accounting",
          uploaded_at: new Date().toISOString(),
        })
      }

      const nextList = [...attachments, ...newlyUploaded]
      const { error } = await supabase
        .from("expense_request_invoices")
        .update({
          pot_attachments: nextList,
          updated_at: new Date().toISOString(),
        })
        .eq("id", invoice.id)

      if (error) throw error

      setAttachments(nextList)
      setStagedFiles([])
      onUpdated(invoice.id, nextList)

      try {
        await logNotification(supabase, {
          action: "expense_pot_attachments_uploaded",
          description: `Attached ${newlyUploaded.length} file(s) to Expense Voucher ${invoice.invoice_number || invoice.id} by ${profile?.full_name || "User"}`,
          ip_address: null,
          location: null,
          meta: JSON.stringify({
            expense_invoice_id: invoice.id,
            invoice_number: invoice.invoice_number,
            files: newlyUploaded.map((f) => ({ name: f.name, category: f.category })),
          }),
          user_agent: typeof window !== "undefined" ? window.navigator.userAgent : "server",
          user_email: profile?.email || "",
          user_name: profile?.full_name || profile?.email || "User",
          user_uuid: profile?.id || "",
        })
      } catch {
        // non-blocking
      }

      toast.success(`Attached ${newlyUploaded.length} file(s) to ${invoice.invoice_number}`)
    } catch (err: any) {
      console.error("Expense POT upload failed:", err)
      toast.error(err?.message || "Failed to upload attachments")
    } finally {
      setUploading(false)
    }
  }

  const handleRemoveExisting = async (idx: number) => {
    if (!invoice) return
    setRemovingIdx(idx)
    try {
      const removed = attachments[idx]
      const nextList = attachments.filter((_, i) => i !== idx)
      const { error } = await supabase
        .from("expense_request_invoices")
        .update({
          pot_attachments: nextList,
          updated_at: new Date().toISOString(),
        })
        .eq("id", invoice.id)

      if (error) throw error

      setAttachments(nextList)
      onUpdated(invoice.id, nextList)
      toast.success(`Removed ${removed?.name || "attachment"}`)
    } catch (err: any) {
      toast.error(err?.message || "Failed to remove attachment")
    } finally {
      setRemovingIdx(null)
    }
  }

  const renderFileIcon = (urlOrName: string) => {
    const kind = getAttachmentKind(urlOrName)
    if (kind === "image") return <ImageIcon className="h-4 w-4 text-sky-600 shrink-0" />
    if (kind === "spreadsheet") return <FileSpreadsheet className="h-4 w-4 text-emerald-600 shrink-0" />
    return <FileText className="h-4 w-4 text-rose-600 shrink-0" />
  }

  return (
    <Dialog open={open} onOpenChange={(isOpen) => !isOpen && !uploading && onClose()}>
      <DialogContent className="max-w-xl max-h-[90vh] overflow-y-auto bg-white">
        <DialogHeader>
          <DialogTitle className="text-[#001f3f] flex items-center gap-2">
            <Paperclip className="h-5 w-5 text-[#3c8dbc]" />
            POT &amp; Supporting Files — {invoice?.invoice_number || "Expense Voucher"}
          </DialogTitle>
          <p className="text-xs text-slate-500">
            Attach Proof of Transfer (POT), receipts, or supporting files. Supports Images, PDF, Excel, CSV, and Ctrl+V paste.
          </p>
        </DialogHeader>

        <div className="space-y-4 py-2">
          {/* Category Picker */}
          <div>
            <p className="text-xs font-semibold text-[#001f3f] mb-1.5">Attachment Category</p>
            <div className="grid grid-cols-2 gap-1.5">
              {EXPENSE_POT_CATEGORIES.map((cat) => (
                <button
                  key={cat.value}
                  type="button"
                  disabled={uploading}
                  onClick={() => setActiveCategory(cat.value)}
                  className={`px-2.5 py-1.5 rounded-md text-xs font-medium border transition text-left ${
                    activeCategory === cat.value
                      ? "bg-[#001f3f] text-white border-[#001f3f] shadow-sm"
                      : "bg-white text-slate-700 border-slate-200 hover:bg-slate-50"
                  }`}
                >
                  {cat.label}
                </button>
              ))}
            </div>
          </div>

          {/* Dropzone / Click / Paste */}
          <div
            onClick={() => !uploading && inputRef.current?.click()}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault()
              if (!uploading && e.dataTransfer.files?.length) {
                addFiles(Array.from(e.dataTransfer.files))
              }
            }}
            className="border-2 border-dashed border-sky-300 bg-sky-50/50 hover:bg-sky-50 rounded-xl p-5 text-center cursor-pointer transition-colors"
          >
            <Upload className="h-7 w-7 text-[#3c8dbc] mx-auto mb-1.5" />
            <p className="text-sm font-medium text-[#001f3f]">
              Click to select files, drag &amp; drop, or press Ctrl+V to paste
            </p>
            <p className="text-xs text-slate-500 mt-0.5">
              Images, PDF, Excel (.xlsx/.xls), or CSV
            </p>
            <input
              ref={inputRef}
              type="file"
              multiple
              accept={ATTACHMENT_ACCEPT}
              className="hidden"
              disabled={uploading}
              onChange={(e) => {
                if (e.target.files?.length) {
                  addFiles(Array.from(e.target.files))
                  e.target.value = ""
                }
              }}
            />
          </div>

          {/* Staged Files Pending Upload */}
          {stagedFiles.length > 0 && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <p className="text-xs font-semibold text-[#001f3f]">
                  Ready to Upload ({stagedFiles.length})
                </p>
                <Button
                  type="button"
                  size="sm"
                  onClick={handleUploadAll}
                  disabled={uploading}
                  className="h-7 text-xs bg-emerald-600 hover:bg-emerald-700 text-white"
                >
                  {uploading ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" />
                      Uploading...
                    </>
                  ) : (
                    <>
                      <Upload className="h-3.5 w-3.5 mr-1" />
                      Upload {stagedFiles.length} File{stagedFiles.length > 1 ? "s" : ""}
                    </>
                  )}
                </Button>
              </div>
              <div className="space-y-1.5 max-h-40 overflow-y-auto">
                {stagedFiles.map((item, idx) => (
                  <div
                    key={`${item.file.name}-${idx}`}
                    className="flex items-center justify-between gap-2 bg-emerald-50 border border-emerald-200 rounded-lg px-3 py-1.5"
                  >
                    <div className="flex items-center gap-2 min-w-0 flex-1">
                      {renderFileIcon(item.file.name)}
                      <span className="text-xs font-medium text-slate-800 truncate">
                        {item.file.name}
                      </span>
                    </div>
                    <select
                      value={item.category}
                      disabled={uploading}
                      onChange={(e) =>
                        setStagedFiles((prev) =>
                          prev.map((s, i) => (i === idx ? { ...s, category: e.target.value } : s))
                        )
                      }
                      className="text-[11px] bg-white border border-emerald-300 rounded px-1.5 py-0.5 text-slate-700 shrink-0"
                    >
                      {EXPENSE_POT_CATEGORIES.map((c) => (
                        <option key={c.value} value={c.value}>
                          {c.label}
                        </option>
                      ))}
                    </select>
                    {!uploading && (
                      <button
                        type="button"
                        onClick={() => setStagedFiles((prev) => prev.filter((_, i) => i !== idx))}
                        className="text-slate-400 hover:text-red-600"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Existing Saved Attachments */}
          <div className="space-y-2 pt-2 border-t border-slate-100">
            <p className="text-xs font-semibold text-[#001f3f]">
              Attached Files ({attachments.length})
            </p>
            {attachments.length === 0 ? (
              <p className="text-xs text-slate-400 py-3 text-center bg-slate-50 rounded-lg border border-slate-100">
                No POT or supporting files attached yet.
              </p>
            ) : (
              <div className="space-y-2 max-h-56 overflow-y-auto">
                {attachments.map((att, idx) => {
                  const resolvedUrl = formatS3Url(att.url)
                  return (
                    <div
                      key={`${att.url}-${idx}`}
                      className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2 hover:bg-slate-50"
                    >
                      <div className="flex items-center gap-2.5 min-w-0 flex-1">
                        {renderFileIcon(att.name || att.url)}
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="text-xs font-semibold text-slate-800 truncate max-w-[210px]">
                              {att.name}
                            </span>
                            <Badge
                              variant="outline"
                              className="text-[10px] py-0 px-1.5 bg-blue-50 text-[#001f3f] border-blue-200"
                            >
                              {att.categoryLabel}
                            </Badge>
                          </div>
                          {(att.uploaded_by || att.uploaded_at) && (
                            <p className="text-[10px] text-slate-400 mt-0.5">
                              {att.uploaded_by ? `By ${att.uploaded_by}` : ""}
                              {att.uploaded_at
                                ? ` · ${new Date(att.uploaded_at).toLocaleDateString()}`
                                : ""}
                            </p>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          asChild
                          className="h-7 px-2 text-xs text-[#3c8dbc] hover:text-[#001f3f]"
                        >
                          <a href={resolvedUrl} target="_blank" rel="noopener noreferrer">
                            <ExternalLink className="h-3.5 w-3.5 mr-1" />
                            Open
                          </a>
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={removingIdx === idx}
                          onClick={() => handleRemoveExisting(idx)}
                          className="h-7 px-1.5 text-red-500 hover:text-red-700 hover:bg-red-50"
                          title="Remove attachment"
                        >
                          {removingIdx === idx ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Trash2 className="h-3.5 w-3.5" />
                          )}
                        </Button>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={uploading}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
