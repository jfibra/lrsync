"use client"

import { useEffect, useRef, useState } from "react"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { Badge } from "@/components/ui/badge"
import { Checkbox } from "@/components/ui/checkbox"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import {
  Mail,
  Send,
  Paperclip,
  Loader2,
  X,
  FileText,
  History,
  CheckCircle2,
  Sparkles,
} from "lucide-react"
import { toast } from "sonner"
import { supabase } from "@/lib/supabase/client"
import {
  ATTACHMENT_ACCEPT,
  isSupportedAttachmentFile,
} from "@/lib/attachment-types"
import { EmailTagInput } from "@/components/email-tag-input"

export interface ReleaseEmailHistoryItem {
  id: string
  sent_at: string
  sender_user_name: string
  sender_user_email: string
  sent_from_email: string
  is_custom_smtp?: boolean
  smtp_message_id?: string | null
  smtp_response?: string | null
  accepted_emails?: string[]
  rejected_emails?: string[]
  saved_to_sent?: boolean
  to_name?: string | null
  to_emails: string[]
  cc_emails?: string[]
  subject: string
  template_id?: string
  body_preview?: string
  attachments_sent?: string[]
}

export type ReleaseTemplateId =
  | "team_leader_notice"
  | "for_invoice_issuance"
  | "for_approval"
  | "pot_confirmation"
  | "blank"

const RELEASE_EMAIL_TEMPLATES: Array<{
  id: ReleaseTemplateId
  label: string
  description: string
}> = [
  {
    id: "team_leader_notice",
    label: "Team Leader Notice",
    description: "Inform team leader of commission release documents",
  },
  {
    id: "for_invoice_issuance",
    label: "For Invoice Issuance",
    description: "Request official invoice / BIR 2307 submission",
  },
  {
    id: "for_approval",
    label: "For Approval",
    description: "Send summary & documents for approval sign-off",
  },
  {
    id: "pot_confirmation",
    label: "POT / Released",
    description: "Confirm transfer with Proof of Transfer attached",
  },
  {
    id: "blank",
    label: "Blank Template",
    description: "Write your own custom email with release files attached",
  },
]

function formatPhp(n: number) {
  return new Intl.NumberFormat("en-PH", { style: "currency", currency: "PHP" }).format(Number(n) || 0)
}

function generateTemplateContent(
  templateId: ReleaseTemplateId,
  release: any,
  recipientName: string
): { subject: string; body: string } {
  const title = release?.title || "Commission Release"
  const team = release?.team_name ? ` (${release.team_name})` : ""
  const greetingName = recipientName?.trim() || release?.team_leader_name || "Team Leader"
  const vouchersList = Array.isArray(release?.voucher_numbers) && release.voucher_numbers.length > 0
    ? release.voucher_numbers.map((v: string) => `#${v}`).join(", ")
    : "attached vouchers"
  const netStr = formatPhp(release?.total_net_comm || 0)

  switch (templateId) {
    case "team_leader_notice":
      return {
        subject: `Commission Release Notice: ${title}${team}`,
        body: `Dear ${greetingName},\n\nGood day!\n\nPlease find attached the Commission Release documents for "${title}" covering vouchers ${vouchersList} with a total net commission of ${netStr}.\n\nKindly review the attached files and let us know if you have any questions or clarifications.\n\nThank you,\nAccounting Department`,
      }
    case "for_invoice_issuance":
      return {
        subject: `For Invoice Issuance: ${title}${team}`,
        body: `Dear ${greetingName},\n\nGood day!\n\nThe commission release "${title}" (${vouchersList}) totaling ${netStr} (Net) is now marked For Invoice Issuance.\n\nPlease find the attached commission voucher summary and kindly prepare/submit the corresponding Official Sales Invoice and BIR Form 2307 at your earliest convenience so we can proceed with processing.\n\nThank you,\nAccounting Department`,
      }
    case "for_approval":
      return {
        subject: `For Approval: Commission Release — ${title}${team}`,
        body: `Dear ${greetingName},\n\nGood day!\n\nKindly review the attached Commission Release package for "${title}" (${vouchersList}) with a total net commission of ${netStr} for your approval and sign-off.\n\nAll supporting vouchers and attachments are included in this email.\n\nThank you,\nAccounting Department`,
      }
    case "pot_confirmation":
      return {
        subject: `Commission Released & Proof of Transfer: ${title}${team}`,
        body: `Dear ${greetingName},\n\nGood day!\n\nWe are pleased to inform you that Commission Release "${title}" (${vouchersList}) totaling ${netStr} (Net) has been approved and processed.\n\nAttached are the Combined Release PDF and the Proof of Transfer (POT) for your reference and records.\n\nThank you,\nAccounting Department`,
      }
    case "blank":
    default:
      return {
        subject: "",
        body: "",
      }
  }
}

interface ExtraFileStaged {
  filename: string
  content: string // base64
  contentType: string
  size: number
}

interface SendCommissionReleaseEmailModalProps {
  open: boolean
  release: any | null
  onClose: () => void
  onEmailSent: (releaseId: string, updatedHistory: ReleaseEmailHistoryItem[]) => void
}

export function SendCommissionReleaseEmailModal({
  open,
  release,
  onClose,
  onEmailSent,
}: SendCommissionReleaseEmailModalProps) {
  const [activeTab, setActiveTab] = useState<"compose" | "history">("compose")
  const [templateId, setTemplateId] = useState<ReleaseTemplateId>("team_leader_notice")

  // Sender SMTP info
  const [senderEmail, setSenderEmail] = useState("")
  const [isCustomSmtp, setIsCustomSmtp] = useState(false)
  const [defaultCc, setDefaultCc] = useState("")

  // Form fields
  const [toName, setToName] = useState("")
  const [toEmail, setToEmail] = useState("")
  const [ccEmails, setCcEmails] = useState("")
  const [subject, setSubject] = useState("")
  const [bodyText, setBodyText] = useState("")

  // Attachments toggles
  const [includeCombinedPdf, setIncludeCombinedPdf] = useState(true)
  const [selectedPotIds, setSelectedPotIds] = useState<string[]>([])
  const [extraFiles, setExtraFiles] = useState<ExtraFileStaged[]>([])
  const [sending, setSending] = useState(false)
  const extraInputRef = useRef<HTMLInputElement | null>(null)

  // Hydrate when modal opens
  useEffect(() => {
    if (!open || !release) return
    setActiveTab("compose")

    const initialName = release.team_leader_name || ""
    const initialEmail = release.team_leader_email || ""
    setToName(initialName)
    setToEmail(initialEmail)
    setIncludeCombinedPdf(Boolean(release.combined_pdf_url))
    setSelectedPotIds(
      Array.isArray(release.pot_files) ? release.pot_files.map((p: any) => p.id) : []
    )
    setExtraFiles([])

    // Pick a smart default template based on release status
    const defaultTpl: ReleaseTemplateId =
      release.status === "approved"
        ? "pot_confirmation"
        : release.status === "for_approval"
          ? "for_approval"
          : release.status === "for_invoice_issuance"
            ? "for_invoice_issuance"
            : "team_leader_notice"

    setTemplateId(defaultTpl)
    const generated = generateTemplateContent(defaultTpl, release, initialName)
    setSubject(generated.subject)
    setBodyText(generated.body)

    // Load the signed-in user's configured SMTP info
    const loadSmtp = async () => {
      try {
        const {
          data: { session },
        } = await supabase.auth.getSession()
        const headers: Record<string, string> = {}
        if (session?.access_token) {
          headers.Authorization = `Bearer ${session.access_token}`
        }
        const res = await fetch("/api/smtp-settings", { headers })
        const data = await res.json().catch(() => ({}))
        if (data?.settings) {
          setSenderEmail(data.settings.mail_from || data.settings.mail_username || "")
          setIsCustomSmtp(Boolean(data.isCustom))
          const cc = data.settings.mail_cc || ""
          setDefaultCc(cc)
          setCcEmails(cc)
        }
      } catch {
        // ignore
      }
    }
    loadSmtp()
  }, [open, release])

  const handleSelectTemplate = (nextId: ReleaseTemplateId) => {
    setTemplateId(nextId)
    if (!release) return
    const generated = generateTemplateContent(nextId, release, toName)
    setSubject(generated.subject)
    setBodyText(generated.body)
  }

  const handleExtraFilesPick = async (files: FileList | null) => {
    if (!files || files.length === 0) return
    const valid = Array.from(files).filter((f) => isSupportedAttachmentFile(f))
    if (valid.length !== files.length) {
      toast.error("Only Images, PDF, Excel (.xlsx/.xls), and CSV files are allowed.")
    }

    const next: ExtraFileStaged[] = []
    for (const file of valid) {
      if (file.size > 10 * 1024 * 1024) {
        toast.error(`${file.name} exceeds 10 MB limit`)
        continue
      }
      const base64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => {
          const result = String(reader.result || "")
          const idx = result.indexOf(",")
          resolve(idx >= 0 ? result.slice(idx + 1) : result)
        }
        reader.onerror = reject
        reader.readAsDataURL(file)
      })
      next.push({
        filename: file.name,
        content: base64,
        contentType: file.type || "application/octet-stream",
        size: file.size,
      })
    }

    setExtraFiles((prev) => [...prev, ...next])
    if (extraInputRef.current) extraInputRef.current.value = ""
  }

  const handleSend = async () => {
    if (!release) return
    if (!toEmail.trim()) {
      toast.error("Please enter at least one recipient email in To.")
      return
    }
    if (!subject.trim()) {
      toast.error("Please enter an email subject.")
      return
    }

    setSending(true)
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession()

      const remoteAttachments: Array<{ url: string; filename: string }> = []
      if (includeCombinedPdf && release.combined_pdf_url) {
        const safeTitle = String(release.title || "Commission_Release").replace(/[^\w\-]+/g, "_")
        remoteAttachments.push({
          url: release.combined_pdf_url,
          filename: `${safeTitle}_Combined.pdf`,
        })
      }

      if (Array.isArray(release.pot_files)) {
        for (const pf of release.pot_files) {
          if (selectedPotIds.includes(pf.id) && pf.url) {
            const rawName = pf.filename || pf.url
            const cleanName = decodeURIComponent(
              String(rawName).split("?")[0].split("/").pop() || "POT_Attachment.pdf"
            )
            remoteAttachments.push({
              url: pf.url,
              filename: cleanName,
            })
          }
        }
      }

      const headers: Record<string, string> = { "Content-Type": "application/json" }
      if (session?.access_token) {
        headers.Authorization = `Bearer ${session.access_token}`
      }

      const res = await fetch("/api/send-commission-release-email", {
        method: "POST",
        headers,
        body: JSON.stringify({
          releaseId: release.id,
          teamName: release.team_name || undefined,
          toName: toName.trim(),
          toEmail: toEmail.trim(),
          ccEmails: ccEmails.trim(),
          subject: subject.trim(),
          bodyText,
          templateId,
          remoteAttachments,
          extraAttachments: extraFiles.map((f) => ({
            filename: f.filename,
            content: f.content,
            contentType: f.contentType,
          })),
        }),
      })

      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        throw new Error(data.error || "Failed to send email")
      }

      toast.success(`Release email sent via ${data.sentFromEmail || senderEmail || "SMTP"}`)
      onEmailSent(release.id, data.emailHistory || [])
      onClose()
    } catch (err: any) {
      console.error("Send release email error:", err)
      toast.error(err?.message || "Failed to send email")
    } finally {
      setSending(false)
    }
  }

  const emailHistory: ReleaseEmailHistoryItem[] = Array.isArray(release?.email_history)
    ? release.email_history
    : []

  const potFiles = Array.isArray(release?.pot_files) ? release.pot_files : []

  return (
    <Dialog open={open} onOpenChange={(o) => !o && !sending && onClose()}>
      <DialogContent className="max-w-3xl max-h-[92vh] overflow-y-auto bg-white text-[#001f3f] p-0 gap-0">
        <DialogHeader className="px-6 pt-5 pb-3 border-b border-slate-200 bg-slate-50/70">
          <DialogTitle className="text-lg font-bold text-[#001f3f] flex items-center gap-2">
            <Mail className="w-5 h-5 text-[#3c8dbc]" />
            Send Commission Release via Email
          </DialogTitle>
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs">
            <span className="text-slate-600">
              Release: <strong className="text-[#001f3f]">{release?.title}</strong>
              {release?.team_name ? ` · Team: ${release.team_name}` : ""}
            </span>
            {senderEmail && (
              <Badge
                variant="outline"
                className="text-[11px] border-emerald-200 bg-emerald-50 text-emerald-800 font-medium"
              >
                <CheckCircle2 className="w-3 h-3 mr-1" />
                Sending from: {senderEmail} {isCustomSmtp ? "(Your Account)" : "(Default)"}
              </Badge>
            )}
          </div>
        </DialogHeader>

        <Tabs
          value={activeTab}
          onValueChange={(v) => setActiveTab(v as "compose" | "history")}
          className="w-full"
        >
          <div className="px-6 pt-3 border-b border-slate-100">
            <TabsList className="grid grid-cols-2 w-full max-w-xs">
              <TabsTrigger value="compose" className="text-xs">
                <Send className="w-3.5 h-3.5 mr-1.5" />
                Compose Email
              </TabsTrigger>
              <TabsTrigger value="history" className="text-xs">
                <History className="w-3.5 h-3.5 mr-1.5" />
                Email History ({emailHistory.length})
              </TabsTrigger>
            </TabsList>
          </div>

          <TabsContent value="compose" className="px-6 py-4 space-y-4 mt-0">
            {/* Template Selector */}
            <div className="space-y-1.5">
              <Label className="text-xs font-semibold text-[#001f3f] flex items-center gap-1.5">
                <Sparkles className="w-3.5 h-3.5 text-[#3c8dbc]" />
                Email Template
              </Label>
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-1.5">
                {RELEASE_EMAIL_TEMPLATES.map((tpl) => (
                  <button
                    key={tpl.id}
                    type="button"
                    disabled={sending}
                    onClick={() => handleSelectTemplate(tpl.id)}
                    title={tpl.description}
                    className={`px-2.5 py-2 rounded-lg text-xs font-semibold border transition text-left ${
                      templateId === tpl.id
                        ? "bg-[#001f3f] text-white border-[#001f3f] shadow-sm"
                        : "bg-white text-slate-700 border-slate-200 hover:bg-slate-50"
                    }`}
                  >
                    {tpl.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Recipient Name, Email, CC */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label className="text-xs font-medium text-slate-700">Recipient Name</Label>
                <Input
                  value={toName}
                  onChange={(e) => setToName(e.target.value)}
                  placeholder="e.g. Team Leader / Recipient Name"
                  className="h-9 text-sm bg-white"
                />
              </div>
              <div className="space-y-1">
                <Label className="text-xs font-medium text-slate-700">
                  Recipient Email (To) <span className="text-red-500">*</span>
                </Label>
                <EmailTagInput
                  value={toEmail}
                  onChange={setToEmail}
                  onSelectContact={(contact) => {
                    if (!toName.trim() && contact.name) {
                      setToName(contact.name)
                    }
                  }}
                  userEmail={senderEmail || undefined}
                  disabled={sending}
                  placeholder="Search team, name, or type email..."
                />
              </div>
            </div>

            <div className="space-y-1">
              <Label className="text-xs font-medium text-slate-700">
                CC Emails (Optional)
              </Label>
              <EmailTagInput
                value={ccEmails}
                onChange={setCcEmails}
                userEmail={senderEmail || undefined}
                disabled={sending}
                placeholder={defaultCc || "Search team, name, or type CC email..."}
              />
            </div>

            <div className="space-y-1">
              <Label className="text-xs font-medium text-slate-700">
                Subject <span className="text-red-500">*</span>
              </Label>
              <Input
                value={subject}
                onChange={(e) => setSubject(e.target.value)}
                placeholder="Enter email subject..."
                className="h-9 text-sm bg-white font-medium"
              />
            </div>

            <div className="space-y-1">
              <Label className="text-xs font-medium text-slate-700">
                Message {templateId !== "blank" && <span className="text-slate-400 font-normal">(Release summary table is automatically included below your message)</span>}
              </Label>
              <Textarea
                rows={7}
                value={bodyText}
                onChange={(e) => setBodyText(e.target.value)}
                placeholder="Write your email message..."
                className="text-sm bg-white resize-y"
              />
            </div>

            {/* Release Documents & Additional Attachments */}
            <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3.5 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <Label className="text-xs font-semibold text-[#001f3f] flex items-center gap-1.5">
                  <Paperclip className="w-3.5 h-3.5 text-[#3c8dbc]" />
                  Email Attachments
                </Label>
                <div>
                  <input
                    ref={extraInputRef}
                    type="file"
                    multiple
                    accept={ATTACHMENT_ACCEPT}
                    className="hidden"
                    onChange={(e) => handleExtraFilesPick(e.target.files)}
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => extraInputRef.current?.click()}
                    disabled={sending}
                    className="h-7 text-xs bg-white border-slate-300"
                  >
                    <Paperclip className="w-3.5 h-3.5 mr-1" />
                    Add Extra Files (or Ctrl+V)
                  </Button>
                </div>
              </div>

              <div className="space-y-1.5">
                {release?.combined_pdf_url && (
                  <label className="flex items-center gap-2 text-xs text-slate-800 bg-white border border-slate-200 rounded px-2.5 py-1.5 cursor-pointer">
                    <Checkbox
                      checked={includeCombinedPdf}
                      onCheckedChange={(v) => setIncludeCombinedPdf(Boolean(v))}
                    />
                    <FileText className="w-3.5 h-3.5 text-rose-600 shrink-0" />
                    <span className="font-medium truncate">
                      Combined Release PDF ({release.title})
                    </span>
                    <Badge variant="outline" className="ml-auto text-[10px] bg-rose-50 text-rose-700 border-rose-200">
                      Release PDF
                    </Badge>
                  </label>
                )}

                {potFiles.map((pf: any) => {
                  const checked = selectedPotIds.includes(pf.id)
                  return (
                    <label
                      key={pf.id}
                      className="flex items-center gap-2 text-xs text-slate-800 bg-white border border-slate-200 rounded px-2.5 py-1.5 cursor-pointer"
                    >
                      <Checkbox
                        checked={checked}
                        onCheckedChange={(v) => {
                          if (v) setSelectedPotIds((prev) => [...prev, pf.id])
                          else setSelectedPotIds((prev) => prev.filter((id) => id !== pf.id))
                        }}
                      />
                      <FileText className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                      <span className="truncate">
                        {(() => {
                          const raw = pf.filename || pf.url || "POT Attachment"
                          try {
                            return decodeURIComponent(String(raw).split("?")[0].split("/").pop() || raw)
                          } catch {
                            return String(raw).split("?")[0].split("/").pop() || raw
                          }
                        })()}
                      </span>
                      <Badge variant="outline" className="ml-auto text-[10px] bg-emerald-50 text-emerald-700 border-emerald-200">
                        POT File
                      </Badge>
                    </label>
                  )
                })}

                {extraFiles.map((ef, idx) => (
                  <div
                    key={`${ef.filename}-${idx}`}
                    className="flex items-center justify-between gap-2 text-xs text-slate-800 bg-sky-50 border border-sky-200 rounded px-2.5 py-1.5"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <Paperclip className="w-3.5 h-3.5 text-sky-600 shrink-0" />
                      <span className="truncate font-medium">{ef.filename}</span>
                      <span className="text-slate-400 shrink-0">
                        ({(ef.size / 1024).toFixed(0)} KB)
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setExtraFiles((prev) => prev.filter((_, i) => i !== idx))}
                      className="text-slate-400 hover:text-red-600"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}

                {!release?.combined_pdf_url && potFiles.length === 0 && extraFiles.length === 0 && (
                  <p className="text-xs text-slate-400">No files attached yet.</p>
                )}
              </div>
            </div>
          </TabsContent>

          <TabsContent value="history" className="px-6 py-4 mt-0">
            {emailHistory.length === 0 ? (
              <div className="py-10 text-center text-sm text-slate-400">
                No emails have been sent for this release yet.
              </div>
            ) : (
              <div className="space-y-3 max-h-[55vh] overflow-y-auto">
                {emailHistory.map((item) => (
                  <div
                    key={item.id}
                    className="rounded-lg border border-slate-200 bg-slate-50/70 p-3.5 text-xs space-y-1.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-bold text-[#001f3f]">{item.subject}</span>
                      <span className="text-[11px] text-slate-500">
                        {item.sent_at ? new Date(item.sent_at).toLocaleString() : ""}
                      </span>
                    </div>
                    <div className="text-slate-700">
                      <span className="font-semibold">Sent By:</span> {item.sender_user_name}{" "}
                      <span className="text-slate-500">
                        (via <strong className="text-emerald-700">{item.sent_from_email}</strong>)
                      </span>
                    </div>
                    <div className="text-slate-700">
                      <span className="font-semibold">To:</span>{" "}
                      {item.to_name ? `${item.to_name} ` : ""}
                      &lt;{(item.to_emails || []).join(", ")}&gt;
                    </div>
                    {item.cc_emails && item.cc_emails.length > 0 && (
                      <div className="text-slate-600">
                        <span className="font-semibold">CC:</span> {item.cc_emails.join(", ")}
                      </div>
                    )}
                    <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                      {item.accepted_emails && item.accepted_emails.length > 0 && (
                        <Badge
                          variant="outline"
                          className="text-[10px] bg-emerald-50 border-emerald-200 text-emerald-800"
                        >
                          <CheckCircle2 className="w-2.5 h-2.5 mr-1" />
                          SMTP Accepted ({item.accepted_emails.length})
                        </Badge>
                      )}
                      {item.saved_to_sent && (
                        <Badge
                          variant="outline"
                          className="text-[10px] bg-sky-50 border-sky-200 text-sky-800"
                        >
                          Saved to Hostinger Sent
                        </Badge>
                      )}
                      {item.rejected_emails && item.rejected_emails.length > 0 && (
                        <Badge
                          variant="outline"
                          className="text-[10px] bg-red-50 border-red-200 text-red-700"
                        >
                          Rejected: {item.rejected_emails.join(", ")}
                        </Badge>
                      )}
                    </div>
                    {item.attachments_sent && item.attachments_sent.length > 0 && (
                      <div className="flex flex-wrap gap-1 pt-1">
                        {item.attachments_sent.map((att, idx) => (
                          <Badge
                            key={`${att}-${idx}`}
                            variant="outline"
                            className="text-[10px] bg-white border-slate-300 text-slate-700"
                          >
                            <Paperclip className="w-2.5 h-2.5 mr-1" />
                            {att}
                          </Badge>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </TabsContent>
        </Tabs>

        <DialogFooter className="px-6 py-3.5 border-t border-slate-200 bg-slate-50/70 flex flex-row items-center justify-end gap-2">
          <Button type="button" variant="outline" onClick={onClose} disabled={sending}>
            Close
          </Button>
          {activeTab === "compose" && (
            <Button
              type="button"
              onClick={handleSend}
              disabled={sending}
              className="bg-[#001f3f] hover:bg-[#003366] text-white font-semibold"
            >
              {sending ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin mr-1.5" />
                  Sending Email...
                </>
              ) : (
                <>
                  <Send className="w-4 h-4 mr-1.5" />
                  Send Release Email
                </>
              )}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
