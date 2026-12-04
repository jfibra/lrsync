"use client"

import React, { useEffect, useMemo, useRef, useState } from "react"
import { supabase } from "@/lib/supabase/client"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Input } from "@/components/ui/input"
import {
  ATTACHMENT_ACCEPT,
  getAttachmentKind,
  isSupportedAttachmentFile,
} from "@/lib/attachment-types"
import { downloadAttachmentsAsZip } from "@/utils/download-attachments"
import { logNotification } from "@/utils/logNotification"
import {
  Download,
  ExternalLink,
  FileSpreadsheet,
  FileText,
  Image as ImageIcon,
  Loader2,
  Paperclip,
  Search,
  Trash2,
  Upload,
  User,
  X,
  ZoomIn,
  ZoomOut,
  RotateCw,
  ChevronLeft,
  ChevronRight,
} from "lucide-react"

export interface CommissionAttachmentItem {
  name: string
  url: string
  category?: string
  categoryLabel?: string
  uploadedAt?: string
  uploadedBy?: string
  uploadedByRole?: string
  recipientRole?: "agent" | "um" | "tl"
  recipientName?: string
  type?: string
}

export interface AgentAttachmentEntry extends CommissionAttachmentItem {
  agent_uuid: string
  agent_name: string
  client?: string
  developer?: string
}

export const COMMISSION_ATTACHMENT_CATEGORIES = [
  { value: "2307", label: "BIR Form 2307" },
  { value: "invoice", label: "Invoice" },
  { value: "proof_of_transfer", label: "Proof of Transfer (POT)" },
  { value: "other", label: "Other" },
] as const

export function getCommissionAttachmentCategoryLabel(val?: string | null): string {
  if (!val) return "Uncategorized"
  const found = COMMISSION_ATTACHMENT_CATEGORIES.find((c) => c.value === val)
  return found ? found.label : val
}

export function getCategoryBadgeClass(val?: string | null): string {
  switch (val) {
    case "2307":
      return "bg-amber-100 text-amber-800 border-amber-200"
    case "invoice":
      return "bg-emerald-100 text-emerald-800 border-emerald-200"
    case "proof_of_transfer":
      return "bg-blue-100 text-blue-800 border-blue-200"
    case "other":
      return "bg-slate-100 text-slate-700 border-slate-200"
    default:
      return "bg-gray-100 text-gray-600 border-gray-200"
  }
}

export function parseCommissionAttachments(raw: any): CommissionAttachmentItem[] {
  if (!raw) return []
  let arr: any[] = []
  if (Array.isArray(raw)) {
    arr = raw
  } else if (typeof raw === "string") {
    const trimmed = raw.trim()
    if (!trimmed) return []
    try {
      const parsed = JSON.parse(trimmed)
      if (Array.isArray(parsed)) arr = parsed
      else if (parsed && typeof parsed === "object" && parsed.url) arr = [parsed]
    } catch {
      if (/^https?:\/\//i.test(trimmed)) {
        arr = [{ name: trimmed.split("/").pop() || "Attachment", url: trimmed }]
      }
    }
  }
  return arr
    .filter((item) => item && (typeof item === "string" || item.url))
    .map((item) => {
      if (typeof item === "string") {
        return {
          name: item.split("/").pop() || "Attachment",
          url: item,
        }
      }
      return {
        name: item.name || String(item.url).split("/").pop() || "Attachment",
        url: item.url,
        category: item.category,
        categoryLabel: item.categoryLabel || (item.category ? getCommissionAttachmentCategoryLabel(item.category) : undefined),
        uploadedAt: item.uploadedAt,
        uploadedBy: item.uploadedBy,
        uploadedByRole: item.uploadedByRole,
        recipientRole: item.recipientRole,
        recipientName: item.recipientName,
        type: item.type,
      }
    })
}

function FileTypeIcon({ name, url }: { name?: string; url?: string }) {
  const kind = getAttachmentKind(name || url || "")
  if (kind === "image") return <ImageIcon className="h-4 w-4 text-blue-600 shrink-0" />
  if (kind === "pdf") return <FileText className="h-4 w-4 text-red-600 shrink-0" />
  if (kind === "spreadsheet") return <FileSpreadsheet className="h-4 w-4 text-emerald-600 shrink-0" />
  return <Paperclip className="h-4 w-4 text-gray-500 shrink-0" />
}

/* ============================================================================
 * Inline Image Preview Overlay (shared by both modals)
 * ========================================================================== */
function InlineImageLightbox({
  images,
  startIndex,
  onClose,
}: {
  images: Array<{ name: string; url: string; subtitle?: string; categoryLabel?: string }>
  startIndex: number
  onClose: () => void
}) {
  const [idx, setIdx] = useState(startIndex)
  const [zoom, setZoom] = useState(1)
  const [rotation, setRotation] = useState(0)

  const current = images[idx]
  if (!current) return null

  return (
    <div
      className="fixed inset-0 z-[70] flex flex-col items-center justify-center bg-black/85 p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-5xl flex items-center justify-between text-white mb-3"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="min-w-0">
          <div className="font-medium text-sm truncate">{current.name}</div>
          <div className="text-xs text-gray-300 flex items-center gap-2 mt-0.5">
            <span>
              {idx + 1} / {images.length}
            </span>
            {current.categoryLabel && <span>• {current.categoryLabel}</span>}
            {current.subtitle && <span>• {current.subtitle}</span>}
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="h-8 px-2"
            onClick={() => setZoom((z) => Math.max(0.5, Number((z - 0.25).toFixed(2))))}
          >
            <ZoomOut className="h-4 w-4" />
          </Button>
          <span className="text-xs w-12 text-center">{Math.round(zoom * 100)}%</span>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="h-8 px-2"
            onClick={() => setZoom((z) => Math.min(3, Number((z + 0.25).toFixed(2))))}
          >
            <ZoomIn className="h-4 w-4" />
          </Button>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="h-8 px-2"
            onClick={() => setRotation((r) => (r + 90) % 360)}
          >
            <RotateCw className="h-4 w-4" />
          </Button>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="h-8 px-2"
            onClick={() => window.open(current.url, "_blank")}
          >
            <ExternalLink className="h-4 w-4" />
          </Button>
          <Button
            type="button"
            size="sm"
            variant="destructive"
            className="h-8 px-2"
            onClick={onClose}
          >
            <X className="h-4 w-4" />
          </Button>
        </div>
      </div>

      <div
        className="relative flex-1 w-full max-w-5xl flex items-center justify-center overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {images.length > 1 && (
          <Button
            type="button"
            size="icon"
            variant="secondary"
            className="absolute left-2 z-10 rounded-full"
            onClick={() => {
              setIdx((prev) => (prev - 1 + images.length) % images.length)
              setZoom(1)
              setRotation(0)
            }}
          >
            <ChevronLeft className="h-5 w-5" />
          </Button>
        )}

        <img
          src={current.url}
          alt={current.name}
          style={{
            transform: `scale(${zoom}) rotate(${rotation}deg)`,
            transition: "transform 0.2s ease",
          }}
          className="max-h-[78vh] max-w-[85vw] object-contain rounded shadow-lg select-none"
        />

        {images.length > 1 && (
          <Button
            type="button"
            size="icon"
            variant="secondary"
            className="absolute right-2 z-10 rounded-full"
            onClick={() => {
              setIdx((prev) => (prev + 1) % images.length)
              setZoom(1)
              setRotation(0)
            }}
          >
            <ChevronRight className="h-5 w-5" />
          </Button>
        )}
      </div>
    </div>
  )
}

/* ============================================================================
 * 1. Per-Agent Categorized Attachments Modal
 * ========================================================================== */
interface AgentAttachmentsModalProps {
  open: boolean
  onClose: () => void
  reportNumber: number | string
  assignedArea?: string
  agent: {
    uuid: string
    agent_name: string
    developer?: string
    client?: string
    attachments?: any
  } | null
  recipientRole?: "agent" | "um" | "tl"
  profile?: any
  canUpload?: boolean
  canDelete?: boolean
  onUpdated: (agentUuid: string, updatedAttachments: CommissionAttachmentItem[]) => void
}

export function AgentAttachmentsModal({
  open,
  onClose,
  reportNumber,
  assignedArea = "Unknown",
  agent,
  recipientRole = "agent",
  profile,
  canUpload = true,
  canDelete = true,
  onUpdated,
}: AgentAttachmentsModalProps) {
  const [uploadCategory, setUploadCategory] = useState<string>("proof_of_transfer")
  const [selectedFiles, setSelectedFiles] = useState<Array<{ file: File; category: string }>>([])
  const [uploading, setUploading] = useState(false)
  const [deletingIdx, setDeletingIdx] = useState<number | null>(null)
  const [uploadError, setUploadError] = useState<string | null>(null)
  const [categoryFilter, setCategoryFilter] = useState<string>("all")
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const roleLabel =
    recipientRole === "um"
      ? "Unit Manager"
      : recipientRole === "tl"
        ? "Team Leader"
        : "Agent"

  const allRowAttachments = useMemo(
    () => parseCommissionAttachments(agent?.attachments),
    [agent?.attachments]
  )

  const matchesActiveRole = (item: CommissionAttachmentItem) => {
    const itemRole = item.recipientRole || "agent"
    return itemRole === recipientRole
  }

  const existingAttachments = useMemo(
    () => allRowAttachments.filter(matchesActiveRole),
    [allRowAttachments, recipientRole]
  )

  const filteredAttachments = useMemo(() => {
    if (categoryFilter === "all") return existingAttachments
    return existingAttachments.filter((a) => (a.category || "other") === categoryFilter)
  }, [existingAttachments, categoryFilter])

  const imageAttachments = useMemo(
    () =>
      filteredAttachments
        .filter((a) => getAttachmentKind(a.name || a.url) === "image")
        .map((a) => ({
          name: a.name,
          url: a.url,
          categoryLabel: a.categoryLabel || getCommissionAttachmentCategoryLabel(a.category),
          subtitle: agent?.agent_name,
        })),
    [filteredAttachments, agent?.agent_name]
  )

  const handleFiles = (files: File[]) => {
    const allowed = files.filter((f) => isSupportedAttachmentFile(f))
    if (allowed.length !== files.length) {
      setUploadError("Only image, PDF, Excel (.xlsx/.xls), and CSV files are allowed.")
    } else {
      setUploadError(null)
    }
    if (allowed.length > 0) {
      setSelectedFiles((prev) => [
        ...prev,
        ...allowed.map((file) => ({ file, category: uploadCategory })),
      ])
    }
  }

  // Support Ctrl+V clipboard paste when modal is open
  useEffect(() => {
    if (!open || !canUpload) return
    const onPaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items
      if (!items) return
      const pasted: File[] = []
      for (let i = 0; i < items.length; i++) {
        const item = items[i]
        if (item.kind === "file") {
          const f = item.getAsFile()
          if (f) pasted.push(f)
        }
      }
      if (pasted.length > 0) {
        e.preventDefault()
        handleFiles(pasted)
      }
    }
    window.addEventListener("paste", onPaste)
    return () => window.removeEventListener("paste", onPaste)
  }, [open, canUpload, uploadCategory])

  // Reset transient state when switching agents or closing
  useEffect(() => {
    if (!open) {
      setSelectedFiles([])
      setUploadError(null)
      setCategoryFilter("all")
      setLightboxIndex(null)
    }
  }, [open, agent?.uuid])

  if (!open || !agent) return null

  const handleUpload = async () => {
    if (selectedFiles.length === 0) return
    setUploading(true)
    setUploadError(null)

    try {
      const existingCount = existingAttachments.length
      const successfulUploads: CommissionAttachmentItem[] = []
      const failedNames: string[] = []

      for (let i = 0; i < selectedFiles.length; i++) {
        const { file, category } = selectedFiles[i]
        try {
          const presignedRes = await fetch("/api/get-s3-upload-url", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              fileName: file.name,
              fileType: file.type || "application/octet-stream",
              category: "commission-agent-breakdown",
              attachmentType: category,
              reportNumber: String(reportNumber),
              assignedArea,
              agentName: agent.agent_name,
              existingCount,
              fileIndex: i,
            }),
          })

          if (!presignedRes.ok) {
            const err = await presignedRes.json().catch(() => ({}))
            throw new Error(err.error || `Failed to get upload URL (${presignedRes.status})`)
          }

          const { uploadUrl, publicUrl, fileName } = await presignedRes.json()

          const s3Res = await fetch(uploadUrl, {
            method: "PUT",
            headers: {
              "Content-Type": file.type || "application/octet-stream",
            },
            body: file,
          })

          if (!s3Res.ok) {
            throw new Error(`S3 upload failed (${s3Res.status})`)
          }

          successfulUploads.push({
            name: fileName,
            url: publicUrl,
            category,
            categoryLabel: getCommissionAttachmentCategoryLabel(category),
            uploadedAt: new Date().toISOString(),
            uploadedBy: profile?.full_name || profile?.email || "User",
            uploadedByRole: profile?.role || undefined,
            recipientRole,
            recipientName: agent.agent_name,
          })
        } catch (err) {
          console.error(`Failed to upload ${file.name}:`, err)
          failedNames.push(file.name)
        }
      }

      if (successfulUploads.length > 0) {
        const updatedList = [...allRowAttachments, ...successfulUploads]
        const { error: dbError } = await supabase
          .from("commission_agent_breakdown")
          .update({
            attachments: updatedList,
            updated_at: new Date().toISOString(),
          })
          .eq("uuid", agent.uuid)

        if (dbError) {
          throw new Error(
            dbError.message.includes("attachments")
              ? "The 'attachments' column is missing on commission_agent_breakdown. Please run SQL migration scripts/40-add-attachments-to-commission-agent-breakdown.sql in Supabase."
              : dbError.message
          )
        }

        if (profile?.id) {
          await logNotification(supabase, {
            action: "commission_agent_attachments_uploaded",
            description: `Uploaded ${successfulUploads.length} attachment(s) for agent ${agent.agent_name} in Report #${reportNumber}`,
            ip_address: null,
            location: null,
            meta: JSON.stringify({
              report_number: reportNumber,
              agent_uuid: agent.uuid,
              agent_name: agent.agent_name,
              uploaded_files: successfulUploads.map((f) => ({
                name: f.name,
                category: f.category,
                url: f.url,
              })),
            }),
            user_agent: typeof window !== "undefined" ? window.navigator.userAgent : "server",
            user_email: profile.email,
            user_name: profile.full_name || profile.id,
            user_uuid: profile.id,
          })
        }

        onUpdated(agent.uuid, updatedList)
        setSelectedFiles([])
      }

      if (failedNames.length > 0) {
        setUploadError(`Failed to upload: ${failedNames.join(", ")}`)
      }
    } catch (err: any) {
      console.error("Agent attachment upload error:", err)
      setUploadError(err?.message || "Failed to upload attachments.")
    } finally {
      setUploading(false)
    }
  }

  const handleDelete = async (fileToDelete: CommissionAttachmentItem) => {
    if (!window.confirm(`Delete attachment "${fileToDelete.name}"?`)) return
    const originalIdx = allRowAttachments.findIndex(
      (f) => f.url === fileToDelete.url && f.name === fileToDelete.name && matchesActiveRole(f)
    )
    if (originalIdx === -1) return

    setDeletingIdx(originalIdx)
    try {
      const s3Key = fileToDelete.url?.split(".amazonaws.com/")[1]
      if (s3Key) {
        await fetch("/api/delete-from-s3", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ key: s3Key }),
        }).catch(() => {})
      }

      const updatedList = allRowAttachments.filter((_, i) => i !== originalIdx)
      const { error: dbError } = await supabase
        .from("commission_agent_breakdown")
        .update({
          attachments: updatedList,
          updated_at: new Date().toISOString(),
        })
        .eq("uuid", agent.uuid)

      if (dbError) throw dbError

      if (profile?.id) {
        await logNotification(supabase, {
          action: "commission_agent_attachment_deleted",
          description: `Deleted attachment "${fileToDelete.name}" for agent ${agent.agent_name} in Report #${reportNumber}`,
          ip_address: null,
          location: null,
          meta: JSON.stringify({
            report_number: reportNumber,
            agent_uuid: agent.uuid,
            agent_name: agent.agent_name,
            attachment_name: fileToDelete.name,
            attachment_url: fileToDelete.url,
          }),
          user_agent: typeof window !== "undefined" ? window.navigator.userAgent : "server",
          user_email: profile.email,
          user_name: profile.full_name || profile.id,
          user_uuid: profile.id,
        })
      }

      onUpdated(agent.uuid, updatedList)
    } catch (err: any) {
      alert("Failed to delete attachment: " + (err?.message || "Unknown error"))
    } finally {
      setDeletingIdx(null)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={onClose}
    >
      <div
        className="bg-white rounded-xl shadow-2xl max-w-2xl w-full max-h-[90vh] flex flex-col overflow-hidden border border-gray-200"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between px-6 py-4 border-b border-gray-200">
          <div>
            <h2 className="text-lg font-bold text-[#001f3f] flex items-center gap-2">
              <Paperclip className="h-5 w-5 text-[#3c8dbc]" />
              {roleLabel} Attachments
            </h2>
            <p className="text-xs text-gray-500 mt-0.5">
              Report #{reportNumber} • Select a category below, then pick, drag-drop, or paste (Ctrl+V) files
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-gray-400 hover:text-gray-700 p-1 rounded"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="overflow-y-auto px-6 py-4 space-y-5">
          {/* Agent Banner */}
          <div className="rounded-lg bg-blue-50 border border-blue-100 px-4 py-3 flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-sm font-semibold text-[#001f3f] flex items-center gap-1.5">
                <User className="h-4 w-4 text-[#3c8dbc]" />
                {agent.agent_name}
              </div>
              <div className="text-xs text-gray-600 mt-0.5">
                {agent.developer ? `Developer: ${agent.developer}` : ""}
                {agent.developer && agent.client ? " • " : ""}
                {agent.client ? `Client: ${agent.client}` : ""}
              </div>
            </div>
            {existingAttachments.length > 0 && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 text-xs border-[#001f3f] text-[#001f3f] bg-white hover:bg-slate-100 font-semibold"
                onClick={() =>
                  downloadAttachmentsAsZip(
                    existingAttachments.map((f, idx) => ({
                      url: f.url,
                      name: f.name || `Attachment_${idx + 1}`,
                    })),
                    `Report_${reportNumber}_${agent.agent_name.replace(/[^\w\-]+/g, "_")}_attachments`
                  ).catch((err) => alert("Error downloading attachments: " + (err?.message || "Failed")))
                }
              >
                <Download className="h-3.5 w-3.5 mr-1.5" />
                Download All ({existingAttachments.length})
              </Button>
            )}
          </div>

          {/* Upload Section */}
          {canUpload && (
            <div className="space-y-3">
              <div>
                <div className="text-xs font-semibold text-[#001f3f] mb-2">Attachment Category:</div>
                <div className="grid grid-cols-2 gap-2">
                  {COMMISSION_ATTACHMENT_CATEGORIES.map((cat) => {
                    const active = uploadCategory === cat.value
                    return (
                      <button
                        key={cat.value}
                        type="button"
                        onClick={() => setUploadCategory(cat.value)}
                        className={`text-left px-3 py-2 rounded-md border text-xs font-medium transition-colors ${
                          active
                            ? "bg-blue-600 text-white border-blue-600 shadow-sm"
                            : "bg-white text-gray-700 border-gray-200 hover:bg-gray-50"
                        }`}
                      >
                        {cat.label}
                      </button>
                    )
                  })}
                </div>
              </div>

              <div
                onDragOver={(e) => {
                  e.preventDefault()
                  e.stopPropagation()
                }}
                onDrop={(e) => {
                  e.preventDefault()
                  e.stopPropagation()
                  if (uploading) return
                  handleFiles(Array.from(e.dataTransfer.files))
                }}
                onClick={() => !uploading && fileInputRef.current?.click()}
                className="border-2 border-dashed border-blue-300 rounded-lg p-6 text-center cursor-pointer hover:bg-blue-50/50 transition-colors"
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  accept={ATTACHMENT_ACCEPT}
                  className="hidden"
                  onChange={(e) => {
                    if (e.target.files) handleFiles(Array.from(e.target.files))
                    e.target.value = ""
                  }}
                />
                <Upload className="h-8 w-8 text-blue-500 mx-auto mb-2" />
                <div className="text-sm font-medium text-[#001f3f]">
                  Click to select files or drag and drop here
                </div>
                <div className="text-xs text-gray-500 mt-1">
                  Only image, PDF, Excel (.xlsx/.xls), or CSV files are allowed. You can also press Ctrl+V to paste.
                </div>
              </div>

              {uploadError && (
                <div className="text-xs text-red-600 bg-red-50 border border-red-200 rounded-md px-3 py-2">
                  {uploadError}
                </div>
              )}

              {selectedFiles.length > 0 && (
                <div className="space-y-2">
                  <div className="text-xs font-semibold text-gray-700">
                    Ready to upload ({selectedFiles.length}):
                  </div>
                  <div className="space-y-1.5 max-h-40 overflow-y-auto pr-1">
                    {selectedFiles.map((item, idx) => (
                      <div
                        key={`${item.file.name}-${idx}`}
                        className="flex items-center justify-between gap-2 bg-gray-50 border border-gray-200 rounded-md px-3 py-1.5 text-xs"
                      >
                        <div className="flex items-center gap-2 min-w-0 flex-1">
                          <FileTypeIcon name={item.file.name} />
                          <span className="truncate font-medium text-gray-800">{item.file.name}</span>
                        </div>
                        <select
                          value={item.category}
                          onChange={(e) =>
                            setSelectedFiles((prev) =>
                              prev.map((f, i) => (i === idx ? { ...f, category: e.target.value } : f))
                            )
                          }
                          className="border border-gray-300 rounded px-2 py-0.5 text-xs bg-white text-gray-700"
                        >
                          {COMMISSION_ATTACHMENT_CATEGORIES.map((c) => (
                            <option key={c.value} value={c.value}>
                              {c.label}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          onClick={() => setSelectedFiles((prev) => prev.filter((_, i) => i !== idx))}
                          className="text-gray-400 hover:text-red-600 p-0.5"
                          title="Remove"
                        >
                          <X className="h-4 w-4" />
                        </button>
                      </div>
                    ))}
                  </div>
                  <div className="flex justify-end gap-2 pt-1">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={uploading}
                      onClick={() => setSelectedFiles([])}
                    >
                      Clear
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      disabled={uploading}
                      onClick={handleUpload}
                      className="bg-blue-600 hover:bg-blue-700 text-white"
                    >
                      {uploading ? (
                        <>
                          <Loader2 className="h-4 w-4 mr-1.5 animate-spin" />
                          Uploading...
                        </>
                      ) : (
                        <>
                          <Upload className="h-4 w-4 mr-1.5" />
                          Upload Attachments ({selectedFiles.length})
                        </>
                      )}
                    </Button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Existing Attachments Section */}
          <div className="space-y-3 border-t border-gray-200 pt-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-sm font-semibold text-[#001f3f]">
                Uploaded Files ({existingAttachments.length})
              </div>
              {existingAttachments.length > 0 && (
                <div className="flex flex-wrap gap-1">
                  <button
                    type="button"
                    onClick={() => setCategoryFilter("all")}
                    className={`px-2 py-0.5 rounded-full text-[11px] font-medium border ${
                      categoryFilter === "all"
                        ? "bg-[#001f3f] text-white border-[#001f3f]"
                        : "bg-white text-gray-600 border-gray-200 hover:bg-gray-50"
                    }`}
                  >
                    All ({existingAttachments.length})
                  </button>
                  {COMMISSION_ATTACHMENT_CATEGORIES.map((cat) => {
                    const count = existingAttachments.filter((a) => (a.category || "other") === cat.value).length
                    if (count === 0) return null
                    return (
                      <button
                        key={cat.value}
                        type="button"
                        onClick={() => setCategoryFilter(cat.value)}
                        className={`px-2 py-0.5 rounded-full text-[11px] font-medium border ${
                          categoryFilter === cat.value
                            ? "bg-blue-600 text-white border-blue-600"
                            : "bg-white text-gray-600 border-gray-200 hover:bg-gray-50"
                        }`}
                      >
                        {cat.label} ({count})
                      </button>
                    )
                  })}
                </div>
              )}
            </div>

            {filteredAttachments.length === 0 ? (
              <div className="text-center py-6 text-xs text-gray-400 bg-gray-50 rounded-lg border border-dashed border-gray-200">
                No attachments uploaded for this agent yet.
              </div>
            ) : (
              <div className="space-y-2">
                {filteredAttachments.map((file, idx) => {
                  const isImg = getAttachmentKind(file.name || file.url) === "image"
                  return (
                    <div
                      key={`${file.url}-${idx}`}
                      className="flex items-center justify-between gap-3 p-2.5 rounded-lg border border-gray-200 hover:bg-blue-50/40 transition-colors"
                    >
                      <div className="flex items-center gap-2.5 min-w-0 flex-1">
                        <FileTypeIcon name={file.name} url={file.url} />
                        <div className="min-w-0 flex-1">
                          <div className="text-xs font-medium text-[#001f3f] truncate" title={file.name}>
                            {file.name}
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5 mt-1">
                            <span
                              className={`inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold border ${getCategoryBadgeClass(
                                file.category
                              )}`}
                            >
                              {file.categoryLabel || getCommissionAttachmentCategoryLabel(file.category)}
                            </span>
                            {file.uploadedAt && (
                              <span className="text-[10px] text-gray-400">
                                {new Date(file.uploadedAt).toLocaleString()}
                              </span>
                            )}
                            {file.uploadedBy && (
                              <span className="text-[10px] text-gray-500">by {file.uploadedBy}</span>
                            )}
                          </div>
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="h-7 px-2 text-xs border-blue-300 text-blue-700 hover:bg-blue-50"
                          onClick={() => {
                            if (isImg) {
                              const imgIdx = imageAttachments.findIndex((img) => img.url === file.url)
                              if (imgIdx >= 0) {
                                setLightboxIndex(imgIdx)
                                return
                              }
                            }
                            window.open(file.url, "_blank")
                          }}
                        >
                          View
                        </Button>
                        {canDelete && (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={deletingIdx !== null}
                            className="h-7 px-2 text-red-600 hover:text-red-700 hover:bg-red-50"
                            onClick={() => handleDelete(file)}
                            title="Delete attachment"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="px-6 py-3 border-t border-gray-200 bg-gray-50 flex justify-end">
          <Button type="button" variant="outline" size="sm" onClick={onClose}>
            Close
          </Button>
        </div>
      </div>

      {lightboxIndex !== null && (
        <InlineImageLightbox
          images={imageAttachments}
          startIndex={lightboxIndex}
          onClose={() => setLightboxIndex(null)}
        />
      )}
    </div>
  )
}

/* ============================================================================
 * 2. Overall Commission Report Attachments Modal (Report + Per-Agent)
 * ========================================================================== */
export interface UnifiedAttachmentRow extends CommissionAttachmentItem {
  source: "accounting" | "secretary" | "agent"
  sourceIndex: number
  agent_uuid?: string
  agent_name?: string
  client?: string
  developer?: string
}

interface OverallCommissionAttachmentsModalProps {
  open: boolean
  onClose: () => void
  report: {
    uuid: string
    report_number: number | string
    accounting_pot?: any
    secretary_pot?: any
  } | null
  agentAttachments: AgentAttachmentEntry[]
  profile?: any
  canDeleteAccounting?: boolean
  canDeleteSecretary?: boolean
  canDeleteAgent?: boolean
  onAttachmentDeleted?: (info: {
    source: "accounting" | "secretary" | "agent"
    reportUuid: string
    agentUuid?: string
    updatedList: CommissionAttachmentItem[]
  }) => void
}

export function OverallCommissionAttachmentsModal({
  open,
  onClose,
  report,
  agentAttachments,
  profile,
  canDeleteAccounting = false,
  canDeleteSecretary = false,
  canDeleteAgent = false,
  onAttachmentDeleted,
}: OverallCommissionAttachmentsModalProps) {
  const [sourceTab, setSourceTab] = useState<"all" | "accounting" | "secretary" | "agent">("all")
  const [categoryFilter, setCategoryFilter] = useState<string>("all")
  const [searchQuery, setSearchQuery] = useState("")
  const [deletingKey, setDeletingKey] = useState<string | null>(null)
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null)

  useEffect(() => {
    if (!open) {
      setSourceTab("all")
      setCategoryFilter("all")
      setSearchQuery("")
      setLightboxIndex(null)
    }
  }, [open, report?.uuid])

  const accountingList = useMemo(
    () => parseCommissionAttachments(report?.accounting_pot),
    [report?.accounting_pot]
  )
  const secretaryList = useMemo(
    () => parseCommissionAttachments(report?.secretary_pot),
    [report?.secretary_pot]
  )

  const allUnified: UnifiedAttachmentRow[] = useMemo(() => {
    const rows: UnifiedAttachmentRow[] = []
    accountingList.forEach((f, idx) => {
      rows.push({ ...f, source: "accounting", sourceIndex: idx })
    })
    secretaryList.forEach((f, idx) => {
      rows.push({ ...f, source: "secretary", sourceIndex: idx })
    })
    // Group index per agent for accurate deletion
    const agentCounter = new Map<string, number>()
    ;(agentAttachments || []).forEach((f) => {
      const idx = agentCounter.get(f.agent_uuid) || 0
      agentCounter.set(f.agent_uuid, idx + 1)
      rows.push({
        ...f,
        source: "agent",
        sourceIndex: idx,
        agent_uuid: f.agent_uuid,
        agent_name: f.agent_name,
        client: f.client,
        developer: f.developer,
      })
    })
    return rows
  }, [accountingList, secretaryList, agentAttachments])

  const filteredRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    return allUnified.filter((row) => {
      if (sourceTab !== "all" && row.source !== sourceTab) return false
      if (categoryFilter !== "all" && (row.category || "other") !== categoryFilter) return false
      if (q) {
        const hay = [
          row.name,
          row.categoryLabel || getCommissionAttachmentCategoryLabel(row.category),
          row.agent_name,
          row.client,
          row.developer,
          row.source,
        ]
          .filter(Boolean)
          .join(" ")
          .toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [allUnified, sourceTab, categoryFilter, searchQuery])

  const lightboxImages = useMemo(
    () =>
      filteredRows
        .filter((r) => getAttachmentKind(r.name || r.url) === "image")
        .map((r) => ({
          name: r.name,
          url: r.url,
          categoryLabel: r.categoryLabel || getCommissionAttachmentCategoryLabel(r.category),
          subtitle:
            r.source === "agent"
              ? `Agent: ${r.agent_name || "Unknown"}`
              : r.source === "secretary"
                ? "Report (Secretary)"
                : "Report (Accounting)",
        })),
    [filteredRows]
  )

  if (!open || !report) return null

  const canDeleteRow = (row: UnifiedAttachmentRow) => {
    if (row.source === "accounting") return canDeleteAccounting
    if (row.source === "secretary") return canDeleteSecretary
    return canDeleteAgent
  }

  const handleDeleteRow = async (row: UnifiedAttachmentRow) => {
    if (!window.confirm(`Delete attachment "${row.name}"?`)) return
    const key = `${row.source}-${row.agent_uuid || "report"}-${row.url}`
    setDeletingKey(key)
    try {
      const s3Url = row.url || ""
      try {
        if (row.source === "secretary") {
          await fetch("/api/delete-from-s3-secretary", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ url: s3Url }),
          })
        } else {
          const s3Key = s3Url.split(".amazonaws.com/")[1]
          if (s3Key) {
            await fetch("/api/delete-from-s3", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ key: s3Key }),
            })
          }
        }
      } catch (e) {
        console.warn("S3 delete warning:", e)
      }

      if (row.source === "accounting" || row.source === "secretary") {
        const list = row.source === "secretary" ? secretaryList : accountingList
        const updated = list.filter((f, idx) => !(idx === row.sourceIndex && f.url === row.url))
        const updatePayload =
          row.source === "secretary"
            ? { secretary_pot: JSON.stringify(updated) }
            : { accounting_pot: JSON.stringify(updated) }

        const { error } = await supabase
          .from("commission_report")
          .update(updatePayload)
          .eq("uuid", report.uuid)
        if (error) throw error

        onAttachmentDeleted?.({
          source: row.source,
          reportUuid: report.uuid,
          updatedList: updated,
        })
      } else if (row.source === "agent" && row.agent_uuid) {
        const agentFiles = (agentAttachments || [])
          .filter((a) => a.agent_uuid === row.agent_uuid)
          .map(({ agent_uuid, agent_name, client, developer, ...rest }) => rest)
        const updated = agentFiles.filter((f, idx) => !(idx === row.sourceIndex && f.url === row.url))

        const { error } = await supabase
          .from("commission_agent_breakdown")
          .update({ attachments: updated, updated_at: new Date().toISOString() })
          .eq("uuid", row.agent_uuid)
        if (error) throw error

        onAttachmentDeleted?.({
          source: "agent",
          reportUuid: report.uuid,
          agentUuid: row.agent_uuid,
          updatedList: updated,
        })
      }

      if (profile?.id) {
        await logNotification(supabase, {
          action:
            row.source === "agent"
              ? "commission_agent_attachment_deleted"
              : "commission_report_attachment_deleted",
          description: `Deleted attachment "${row.name}" from Report #${report.report_number}${
            row.agent_name ? ` (Agent: ${row.agent_name})` : ""
          }`,
          ip_address: null,
          location: null,
          meta: JSON.stringify({
            report_uuid: report.uuid,
            report_number: report.report_number,
            source: row.source,
            agent_uuid: row.agent_uuid,
            agent_name: row.agent_name,
            attachment_name: row.name,
            attachment_url: row.url,
          }),
          user_agent: typeof window !== "undefined" ? window.navigator.userAgent : "server",
          user_email: profile.email,
          user_name: profile.full_name || profile.id,
          user_uuid: profile.id,
        })
      }
    } catch (err: any) {
      alert("Failed to delete attachment: " + (err?.message || "Unknown error"))
    } finally {
      setDeletingKey(null)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={onClose}
    >
      <div
        className="bg-white rounded-xl shadow-2xl max-w-4xl w-full max-h-[90vh] flex flex-col overflow-hidden border border-gray-200"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-3 px-6 py-4 border-b border-gray-200">
          <div>
            <h2 className="text-lg font-bold text-[#001f3f] flex items-center gap-2">
              <Paperclip className="h-5 w-5 text-[#3c8dbc]" />
              Overall Attachments — Report <span className="text-blue-700">#{report.report_number}</span>
            </h2>
            <p className="text-xs text-gray-500 mt-0.5">
              All report-level (Accounting &amp; Secretary) and per-agent attachments combined
            </p>
          </div>
          <div className="flex items-center gap-2">
            {filteredRows.length > 0 && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 text-xs border-[#001f3f] text-[#001f3f] bg-white hover:bg-slate-100 font-semibold"
                onClick={() =>
                  downloadAttachmentsAsZip(
                    filteredRows.map((f, idx) => ({
                      url: f.url,
                      name:
                        f.source === "agent" && f.agent_name
                          ? `${f.agent_name.replace(/[^\w\-]+/g, "_")}_${f.name || `Attachment_${idx + 1}`}`
                          : f.name || `Attachment_${idx + 1}`,
                    })),
                    `Report_${report.report_number}_overall_attachments`
                  ).catch((err) => alert("Error downloading attachments: " + (err?.message || "Failed")))
                }
              >
                <Download className="h-3.5 w-3.5 mr-1.5" />
                Download {filteredRows.length === allUnified.length ? "All" : "Filtered"} ({filteredRows.length})
              </Button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="text-gray-400 hover:text-gray-700 p-1 rounded"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>

        {/* Source Tabs & Filters */}
        <div className="px-6 py-3 bg-slate-50 border-b border-gray-200 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap gap-1.5">
              {(
                [
                  { id: "all", label: "All", count: allUnified.length },
                  { id: "accounting", label: "Report (Accounting)", count: accountingList.length },
                  { id: "secretary", label: "Report (Secretary)", count: secretaryList.length },
                  { id: "agent", label: "Per-Agent", count: (agentAttachments || []).length },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setSourceTab(tab.id)}
                  className={`px-3 py-1.5 rounded-md text-xs font-semibold transition-colors ${
                    sourceTab === tab.id
                      ? "bg-[#001f3f] text-white shadow-sm"
                      : "bg-white text-gray-700 border border-gray-200 hover:bg-gray-100"
                  }`}
                >
                  {tab.label} ({tab.count})
                </button>
              ))}
            </div>
            <div className="relative w-full sm:w-56">
              <Search className="h-3.5 w-3.5 text-gray-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <Input
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search file, agent, client..."
                className="h-8 pl-8 text-xs bg-white"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] font-medium text-gray-500 mr-1">Category:</span>
            <button
              type="button"
              onClick={() => setCategoryFilter("all")}
              className={`px-2 py-0.5 rounded-full text-[11px] font-medium border ${
                categoryFilter === "all"
                  ? "bg-blue-600 text-white border-blue-600"
                  : "bg-white text-gray-600 border-gray-200 hover:bg-gray-100"
              }`}
            >
              All Categories
            </button>
            {COMMISSION_ATTACHMENT_CATEGORIES.map((cat) => (
              <button
                key={cat.value}
                type="button"
                onClick={() => setCategoryFilter(cat.value)}
                className={`px-2 py-0.5 rounded-full text-[11px] font-medium border ${
                  categoryFilter === cat.value
                    ? "bg-blue-600 text-white border-blue-600"
                    : "bg-white text-gray-600 border-gray-200 hover:bg-gray-100"
                }`}
              >
                {cat.label}
              </button>
            ))}
          </div>
        </div>

        {/* File List */}
        <div className="overflow-y-auto px-6 py-4 flex-1">
          {filteredRows.length === 0 ? (
            <div className="text-center py-12 text-sm text-gray-400">
              No attachments match the selected filters.
            </div>
          ) : (
            <div className="space-y-2">
              {filteredRows.map((row, idx) => {
                const isImg = getAttachmentKind(row.name || row.url) === "image"
                const rowKey = `${row.source}-${row.agent_uuid || "report"}-${row.url}-${idx}`
                return (
                  <div
                    key={rowKey}
                    className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3 rounded-lg border border-gray-200 hover:bg-blue-50/40 transition-colors"
                  >
                    <div className="flex items-start gap-2.5 min-w-0 flex-1">
                      <div className="mt-0.5">
                        <FileTypeIcon name={row.name} url={row.url} />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="text-sm font-medium text-[#001f3f] truncate" title={row.name}>
                          {row.name}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 mt-1">
                          {row.source === "accounting" && (
                            <Badge className="bg-green-100 text-green-800 border border-green-200 hover:bg-green-100 text-[10px] px-1.5 py-0">
                              Report • Accounting
                            </Badge>
                          )}
                          {row.source === "secretary" && (
                            <Badge className="bg-purple-100 text-purple-800 border border-purple-200 hover:bg-purple-100 text-[10px] px-1.5 py-0">
                              Report • Secretary
                            </Badge>
                          )}
                          {row.source === "agent" && (
                            <Badge
                              className={`text-[10px] px-1.5 py-0 border ${
                                row.recipientRole === "tl"
                                  ? "bg-teal-100 text-teal-800 border-teal-200 hover:bg-teal-100"
                                  : row.recipientRole === "um"
                                    ? "bg-violet-100 text-violet-800 border-violet-200 hover:bg-violet-100"
                                    : "bg-indigo-100 text-indigo-800 border-indigo-200 hover:bg-indigo-100"
                              }`}
                            >
                              {row.recipientRole === "tl"
                                ? `TL: ${row.recipientName || row.agent_name || "Unknown"}`
                                : row.recipientRole === "um"
                                  ? `UM: ${row.recipientName || row.agent_name || "Unknown"}`
                                  : `Agent: ${row.agent_name || "Unknown"}`}
                            </Badge>
                          )}
                          <span
                            className={`inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold border ${getCategoryBadgeClass(
                              row.category
                            )}`}
                          >
                            {row.categoryLabel || getCommissionAttachmentCategoryLabel(row.category)}
                          </span>
                          {row.source === "agent" && row.client && (
                            <span className="text-[11px] text-gray-500">Client: {row.client}</span>
                          )}
                          {row.uploadedAt && (
                            <span className="text-[11px] text-gray-400">
                              • {new Date(row.uploadedAt).toLocaleString()}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-7 px-2.5 text-xs border-blue-300 text-blue-700 hover:bg-blue-50"
                        onClick={() => {
                          if (isImg) {
                            const imgIdx = lightboxImages.findIndex((img) => img.url === row.url)
                            if (imgIdx >= 0) {
                              setLightboxIndex(imgIdx)
                              return
                            }
                          }
                          window.open(row.url, "_blank")
                        }}
                      >
                        View
                      </Button>
                      {canDeleteRow(row) && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={deletingKey !== null}
                          className="h-7 px-2 text-red-600 hover:text-red-700 hover:bg-red-50"
                          onClick={() => handleDeleteRow(row)}
                          title="Delete attachment"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-6 py-3 border-t border-gray-200 bg-gray-50 flex items-center justify-between">
          <span className="text-xs text-gray-500">
            Showing {filteredRows.length} of {allUnified.length} total attachment(s)
          </span>
          <Button type="button" variant="outline" size="sm" onClick={onClose}>
            Close
          </Button>
        </div>
      </div>

      {lightboxIndex !== null && (
        <InlineImageLightbox
          images={lightboxImages}
          startIndex={lightboxIndex}
          onClose={() => setLightboxIndex(null)}
        />
      )}
    </div>
  )
}
