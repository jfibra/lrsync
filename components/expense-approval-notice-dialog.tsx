"use client"

import React, { useEffect, useState } from "react"
import { format } from "date-fns"
import { BellRing, CheckCircle2, AlertTriangle, Loader2 } from "lucide-react"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { supabase } from "@/lib/supabase/client"
import type { ExpenseInvoiceRecord } from "@/components/expense-invoice-document"
import type { ExpenseRequestRecord } from "@/components/add-expense-request-modal"

export type ApprovalNoticeTarget =
  | { kind: "voucher"; invoice: ExpenseInvoiceRecord }
  | { kind: "items"; requests: ExpenseRequestRecord[] }

export interface ApprovalNoticeInfo {
  sent_at: string
  sent_by?: string | null
  recipient_name?: string | null
  recipient_email?: string | null
  email_sent?: boolean
}

export interface ApprovalNoticeLog {
  invoices: Record<string, ApprovalNoticeInfo>
  requests: Record<string, ApprovalNoticeInfo>
}

interface NoticeResult {
  recipientName: string
  recipientEmail: string | null
  emailSent: boolean
  emailError?: string | null
  systemNotified: boolean
  notifyError?: string | null
}

async function authHeaders(): Promise<Record<string, string>> {
  const {
    data: { session },
  } = await supabase.auth.getSession()
  return session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {}
}

/** Who was already sent an approval notice, by voucher id and by itemized request id. */
export async function fetchApprovalNoticeLog(): Promise<ApprovalNoticeLog> {
  const res = await fetch("/api/expense-approval-notice", { headers: await authHeaders(), cache: "no-store" })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data?.error || "Failed to load approval notices")
  return { invoices: data.invoices || {}, requests: data.requests || {} }
}

const peso = (n: number) =>
  new Intl.NumberFormat("en-PH", { style: "currency", currency: "PHP" }).format(Number(n) || 0)

const requestAmount = (r: ExpenseRequestRecord) =>
  Number((r as any).total_actual_amount ?? r.amount ?? (r as any).gross_taxable ?? 0) || 0

function describeTarget(target: ApprovalNoticeTarget) {
  if (target.kind === "voucher") {
    const inv = target.invoice
    return {
      heading: `Expense Voucher #${inv.invoice_number}`,
      recipientName: inv.requested_by_name || "Requester",
      recipientEmail: inv.requested_by_email || null,
      total: Number(inv.total) || 0,
      itemCount: Array.isArray(inv.items) ? inv.items.length : 0,
      approvedBy: inv.approved_by_name || null,
      approvedAt: inv.signed_at || null,
    }
  }
  const reqs = target.requests
  const first = reqs[0]
  const creators = new Set(reqs.map((r) => r.user_uuid || r.user_full_name))
  return {
    heading:
      reqs.length === 1
        ? `${first.item_name}${first.expense_invoice_number ? ` (voucher #${first.expense_invoice_number})` : ""}`
        : `${reqs.length} expense requests`,
    recipientName: creators.size > 1 ? `${creators.size} people (each gets their own items)` : first.user_full_name || "Requester",
    recipientEmail: creators.size > 1 ? null : first.user_email || null,
    total: reqs.reduce((sum, r) => sum + requestAmount(r), 0),
    itemCount: reqs.length,
    approvedBy: (first as any).approved_by || null,
    approvedAt: (first as any).approved_at || null,
  }
}

interface ExpenseApprovalNoticeDialogProps {
  target: ApprovalNoticeTarget | null
  /** The last notice already sent for this voucher/item, if any. */
  lastNotice?: ApprovalNoticeInfo | null
  onClose: () => void
  /** Called after at least one notice went out, so the caller can refresh "Notified". */
  onSent: () => void
}

/**
 * Sends the "your expense was approved" notice (email + bell notification) to whoever created the
 * voucher or itemized request. Used on both tabs of the Expense Request page.
 */
export function ExpenseApprovalNoticeDialog({ target, lastNotice, onClose, onSent }: ExpenseApprovalNoticeDialogProps) {
  const [message, setMessage] = useState("")
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [results, setResults] = useState<NoticeResult[] | null>(null)

  useEffect(() => {
    setMessage("")
    setError(null)
    setResults(null)
    setSending(false)
  }, [target])

  if (!target) return null
  const info = describeTarget(target)

  const handleSend = async () => {
    setSending(true)
    setError(null)
    try {
      const res = await fetch("/api/expense-approval-notice", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(await authHeaders()) },
        body: JSON.stringify({
          ...(target.kind === "voucher"
            ? { invoiceId: target.invoice.id }
            : { requestIds: target.requests.map((r) => r.id) }),
          message,
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data?.error || "Failed to send the approval notice")
      const list: NoticeResult[] = Array.isArray(data.results) ? data.results : []
      setResults(list)
      if (list.some((r) => r.emailSent || r.systemNotified)) onSent()
    } catch (err: any) {
      setError(err?.message || "Failed to send the approval notice")
    } finally {
      setSending(false)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !sending && onClose()}>
      <DialogContent className="max-w-lg grid-cols-1">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-[#001f3f]">
            <BellRing className="h-5 w-5 text-emerald-600" />
            Notify requester: approved
          </DialogTitle>
          <DialogDescription>
            Sends an email and an LR Accounting notification telling them this was approved.
          </DialogDescription>
        </DialogHeader>

        {results ? (
          <div className="space-y-2">
            {results.map((r, i) => {
              const full = r.emailSent && r.systemNotified
              const none = !r.emailSent && !r.systemNotified
              return (
                <div
                  key={i}
                  className={`rounded-lg border p-3 text-sm ${
                    full
                      ? "border-emerald-300 bg-emerald-50 text-emerald-900"
                      : none
                      ? "border-red-300 bg-red-50 text-red-900"
                      : "border-amber-300 bg-amber-50 text-amber-900"
                  }`}
                >
                  <div className="flex items-center gap-2 font-semibold">
                    {full ? <CheckCircle2 className="h-4 w-4" /> : <AlertTriangle className="h-4 w-4" />}
                    {r.recipientName}
                    {r.recipientEmail ? <span className="font-normal">&lt;{r.recipientEmail}&gt;</span> : null}
                  </div>
                  <ul className="mt-1 list-disc pl-6 text-xs">
                    <li>{r.emailSent ? "Email sent." : `Email not sent: ${r.emailError || "unknown error"}`}</li>
                    <li>
                      {r.systemNotified
                        ? "Notification added to their LR Accounting bell."
                        : `No in-app notification${r.notifyError ? `: ${r.notifyError}` : " (no LR Accounting account found)"}.`}
                    </li>
                  </ul>
                </div>
              )
            })}
          </div>
        ) : (
          <div className="min-w-0 space-y-3">
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm">
              <div className="truncate font-bold text-[#001f3f]" title={info.heading}>
                {info.heading}
              </div>
              <div className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs text-slate-600">
                <span>To</span>
                <span className="min-w-0 truncate font-semibold text-slate-900">
                  {info.recipientName}
                  {info.recipientEmail ? ` <${info.recipientEmail}>` : ""}
                </span>
                <span>Amount</span>
                <span className="font-semibold text-slate-900">
                  {peso(info.total)}
                  {info.itemCount > 1 ? ` (${info.itemCount} items)` : ""}
                </span>
                {info.approvedBy && (
                  <>
                    <span>Approved by</span>
                    <span className="text-slate-900">
                      {info.approvedBy}
                      {info.approvedAt ? `, ${format(new Date(info.approvedAt), "MMM dd, yyyy")}` : ""}
                    </span>
                  </>
                )}
              </div>
              {!info.recipientEmail && target.kind === "voucher" && (
                <p className="mt-2 text-xs text-slate-500">The email address is taken from their LR Accounting account.</p>
              )}
            </div>

            {lastNotice && (
              <div className="rounded-lg border border-sky-200 bg-sky-50 p-2.5 text-xs text-sky-900">
                Already notified {format(new Date(lastNotice.sent_at), "MMM dd, yyyy h:mm a")}
                {lastNotice.sent_by ? ` by ${lastNotice.sent_by}` : ""}. Sending again sends another email and notification.
              </div>
            )}

            <div className="space-y-1.5">
              <Label htmlFor="approval-notice-message" className="text-xs font-semibold text-slate-700">
                Message (optional)
              </Label>
              <Textarea
                id="approval-notice-message"
                value={message}
                onChange={(e) => setMessage(e.target.value)}
                maxLength={2000}
                rows={3}
                placeholder="e.g. Please coordinate with Accounting for the release."
              />
            </div>

            {error && (
              <div className="rounded-lg border border-red-300 bg-red-50 p-2.5 text-xs text-red-800">{error}</div>
            )}
          </div>
        )}

        <DialogFooter>
          {results ? (
            <Button onClick={onClose} className="bg-[#001f3f] text-white hover:bg-[#0f3460]">
              Done
            </Button>
          ) : (
            <>
              <Button variant="outline" onClick={onClose} disabled={sending}>
                Cancel
              </Button>
              <Button
                onClick={handleSend}
                disabled={sending}
                className="bg-emerald-600 text-white hover:bg-emerald-700"
              >
                {sending ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : <BellRing className="mr-1.5 h-4 w-4" />}
                {sending ? "Sending..." : lastNotice ? "Send Again" : "Send Notice"}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
