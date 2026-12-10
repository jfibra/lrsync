"use client"

import React, { useState } from "react"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { CheckCircle2, Loader2, ShieldCheck, Upload, X } from "lucide-react"
import { useAuth } from "@/contexts/auth-context"
import { formatS3Url } from "@/utils/s3-url"
import type { ExpenseInvoiceRecord } from "@/components/expense-invoice-document"

interface ExpenseManualApprovalPanelProps {
  invoice: ExpenseInvoiceRecord
  /** Called after the voucher was approved. */
  onApproved: () => void
}

/**
 * Super Admin manual approval: upload the signed copy / approval proof, then approve the expense
 * voucher. The voucher and its itemized requests are recorded as approved, the same as when
 * Sir Anthony signs from the email link. Used in the voucher View dialog and on the
 * Expense Vouchers & Approvals tab.
 */
export function ExpenseManualApprovalPanel({ invoice, onApproved }: ExpenseManualApprovalPanelProps) {
  const { profile } = useAuth()
  const [uploadedProofUrls, setUploadedProofUrls] = useState<{ url: string; name: string }[]>([])
  const [manualApprovalRemarks, setManualApprovalRemarks] = useState("")
  const [uploadingProof, setUploadingProof] = useState(false)
  const [submittingManualApproval, setSubmittingManualApproval] = useState(false)

  const handleUploadProofFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return
    setUploadingProof(true)
    try {
      const newlyUploaded: { url: string; name: string }[] = []
      for (const file of Array.from(files)) {
        const presignedRes = await fetch("/api/get-s3-upload-url", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            fileName: file.name,
            fileType: file.type || "application/octet-stream",
            category: "expense-invoice",
            reportNumber: invoice.invoice_number || "ExpenseVoucher",
            tinName: invoice.payee_name || "Expense",
            assignedArea: invoice.assigned_area || profile?.assigned_area || "Cebu",
            userFullName: profile?.full_name || "Super Admin",
          }),
        })
        if (!presignedRes.ok) {
          throw new Error(`Failed to get S3 upload authorization for ${file.name}`)
        }
        const { uploadUrl, publicUrl } = await presignedRes.json()
        const putRes = await fetch(uploadUrl, {
          method: "PUT",
          headers: { "Content-Type": file.type || "application/octet-stream" },
          body: file,
        })
        if (!putRes.ok) {
          throw new Error(`S3 upload failed for ${file.name} (${putRes.status})`)
        }
        newlyUploaded.push({ url: formatS3Url(publicUrl), name: file.name })
      }
      setUploadedProofUrls((prev) => [...prev, ...newlyUploaded])
    } catch (err: any) {
      alert("Error uploading attachment: " + (err?.message || "Please try again."))
    } finally {
      setUploadingProof(false)
    }
  }

  const handleManualApproveWithAttachment = async () => {
    if (!invoice.id) return
    if (uploadedProofUrls.length === 0) {
      alert("Please upload at least one signed/proof attachment before approving.")
      return
    }
    if (
      !window.confirm(
        `Approve Expense Voucher #${invoice.invoice_number} using the ${uploadedProofUrls.length} uploaded proof attachment(s)?`
      )
    ) {
      return
    }
    setSubmittingManualApproval(true)
    try {
      const uploaderName = profile?.full_name || profile?.email || "Super Admin"
      const res = await fetch("/api/expense-invoice-public", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          invoiceId: invoice.id,
          action: "approve",
          signedVia: "super_admin_attachment",
          approvalAttachments: uploadedProofUrls.map((f) => f.url),
          approvedByName: "ANTHONY GERARD LEUTERIO",
          approvedByEmail: "mindworth@gmail.com",
          uploadedByName: uploaderName,
          uploadedByEmail: profile?.email || "",
          approvalRemarks: manualApprovalRemarks.trim(),
        }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || "Failed to approve expense voucher")

      alert(
        `Expense Voucher #${invoice.invoice_number} has been approved with the uploaded proof attachment! You can now convert it to a Purchase record.`
      )
      setUploadedProofUrls([])
      setManualApprovalRemarks("")
      onApproved()
    } catch (err: any) {
      alert("Error approving voucher: " + (err?.message || "Please try again."))
    } finally {
      setSubmittingManualApproval(false)
    }
  }

  return (
    <div className="bg-amber-50/70 border-2 border-amber-300 rounded-xl p-5 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-base font-bold text-[#001f3f] flex items-center gap-2">
            <ShieldCheck className="w-5 h-5 text-amber-600" />
            Super Admin Manual Approval (Signed / Proof Attachment Required)
          </h3>
          <p className="text-xs text-slate-600 mt-0.5">
            If Boss Ton signed offline or approved via chat/paper, upload the signed copy or approval proof below to
            approve this expense voucher directly. <strong>At least 1 attachment is required.</strong>
          </p>
        </div>
        <label className="cursor-pointer inline-flex items-center gap-1.5 bg-[#001f3f] hover:bg-[#001f3f]/90 text-white text-xs font-semibold px-3.5 py-2 rounded-lg shadow-sm shrink-0">
          {uploadingProof ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Upload className="w-3.5 h-3.5" />}
          <span>{uploadingProof ? "Uploading..." : "Upload Approval Attachment"}</span>
          <input
            type="file"
            multiple
            accept="image/*,application/pdf,.xls,.xlsx,.csv,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv"
            className="hidden"
            disabled={uploadingProof || submittingManualApproval}
            onChange={(e) => {
              handleUploadProofFiles(e.target.files)
              e.target.value = ""
            }}
          />
        </label>
      </div>

      {uploadedProofUrls.length > 0 ? (
        <div className="space-y-2">
          <div className="text-xs font-semibold text-emerald-800">Uploaded Proof Files ({uploadedProofUrls.length}):</div>
          <div className="flex flex-wrap gap-2">
            {uploadedProofUrls.map((file, idx) => (
              <div
                key={`${file.url}-${idx}`}
                className="inline-flex items-center gap-2 bg-white border border-emerald-200 rounded-lg px-3 py-1.5 text-xs"
              >
                <a
                  href={file.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-sky-700 hover:underline font-medium max-w-[200px] truncate"
                >
                  {file.name}
                </a>
                <button
                  type="button"
                  onClick={() => setUploadedProofUrls((prev) => prev.filter((_, i) => i !== idx))}
                  className="text-slate-400 hover:text-red-600"
                  title="Remove file"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>
        </div>
      ) : (
        <div className="text-xs text-amber-900/80 bg-white/80 border border-dashed border-amber-300 rounded-lg px-3 py-2.5">
          No attachment uploaded yet. Upload a signed voucher photo, screenshot, or PDF to enable manual approval.
        </div>
      )}

      <div className="space-y-1.5">
        <Label className="text-xs font-semibold text-amber-950">Approval Remarks (Optional)</Label>
        <Input
          value={manualApprovalRemarks}
          onChange={(e) => setManualApprovalRemarks(e.target.value)}
          placeholder="e.g. Approved via Messenger / Signed hard copy attached..."
          disabled={submittingManualApproval}
          className="bg-white border-amber-300 text-slate-900 text-xs"
        />
      </div>

      <div className="flex justify-end pt-1">
        <Button
          type="button"
          onClick={handleManualApproveWithAttachment}
          disabled={uploadedProofUrls.length === 0 || uploadingProof || submittingManualApproval}
          className="bg-emerald-600 hover:bg-emerald-700 text-white font-bold px-5"
        >
          {submittingManualApproval ? (
            <>
              <Loader2 className="w-4 h-4 mr-1.5 animate-spin" />
              Approving Voucher...
            </>
          ) : (
            <>
              <CheckCircle2 className="w-4 h-4 mr-1.5" />
              Approve Expense Voucher with Attachment
            </>
          )}
        </Button>
      </div>
    </div>
  )
}

interface ExpenseApprovalAttachmentDialogProps {
  invoice: ExpenseInvoiceRecord | null
  onClose: () => void
  onApproved: () => void
}

/** The manual approval panel in its own dialog, for the Expense Vouchers & Approvals tab. */
export function ExpenseApprovalAttachmentDialog({ invoice, onClose, onApproved }: ExpenseApprovalAttachmentDialogProps) {
  const items = Array.isArray(invoice?.items) ? invoice!.items : []
  const total = new Intl.NumberFormat("en-PH", { style: "currency", currency: "PHP" }).format(Number(invoice?.total) || 0)
  return (
    <Dialog open={Boolean(invoice)} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-2xl grid-cols-1 bg-white text-[#0f172a] max-h-[92vh] overflow-y-auto">
        {invoice && (
          <>
            <DialogHeader>
              <DialogTitle className="text-[#001f3f]">Approval Attachment: #{invoice.invoice_number}</DialogTitle>
              <DialogDescription>
                {invoice.payee_name ? `${invoice.payee_name} · ` : ""}
                {items.length} item{items.length === 1 ? "" : "s"} · {total}
                {invoice.requested_by_name ? ` · Requested by ${invoice.requested_by_name}` : ""}
              </DialogDescription>
            </DialogHeader>
            <ExpenseManualApprovalPanel key={invoice.id} invoice={invoice} onApproved={onApproved} />
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
