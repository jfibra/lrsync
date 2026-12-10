import { NextRequest, NextResponse } from "next/server"
import {
  getAuthenticatedRequestUser,
  getSupabaseAdmin,
  getUserSmtpConfig,
  sendMailWithSmtp,
} from "@/lib/smtp-mailer"
import {
  EXPENSE_APPROVAL_NOTICE_ACTION,
  approvalNoticeLinkPath,
  approvalNoticeText,
  buildApprovalNoticeEmail,
  formatPeso,
  type ApprovalNoticeInput,
  type ApprovalNoticeLine,
} from "@/lib/expense-approval-notice"

export const dynamic = "force-dynamic"

/**
 * Tells the person who created an approved expense voucher (or approved itemized expense
 * requests) that it was approved: an email from the sender's mailbox plus a notification in
 * their LR Accounting bell.
 *
 * POST { invoiceId } or { requestIds: string[] }, optional { message }.
 * GET  → who was already notified, keyed by voucher id and by itemized request id.
 */

const STAFF_ROLES = ["super_admin", "admin"]
const APPROVED_STATUSES = ["approved", "converted"]
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type Admin = ReturnType<typeof getSupabaseAdmin>

interface ProfileRow {
  id: string
  auth_user_id: string | null
  full_name: string | null
  email: string | null
  role: string | null
}

const PROFILE_COLUMNS = "id, auth_user_id, full_name, email, role"

async function loadSender(admin: Admin, request: NextRequest) {
  const authUser = await getAuthenticatedRequestUser(request)
  if (!authUser) return { error: NextResponse.json({ error: "Please sign in again." }, { status: 401 }) }
  const { data: profile } = await admin
    .from("user_profiles")
    .select(PROFILE_COLUMNS)
    .eq("auth_user_id", authUser.id)
    .maybeSingle()
  if (!profile || !STAFF_ROLES.includes(String(profile.role))) {
    return {
      error: NextResponse.json({ error: "Only a Super Admin or Admin can send approval notices." }, { status: 403 }),
    }
  }
  return { authUser, profile: profile as ProfileRow }
}

/** Finds the creator's account: by stored id (auth or profile id), then by stored email. */
async function resolveRecipient(
  admin: Admin,
  stored: { uuid?: string | null; email?: string | null; name?: string | null }
) {
  let profile: ProfileRow | null = null
  const uuid = stored.uuid && UUID_RE.test(stored.uuid) ? stored.uuid : null
  const email = (stored.email || "").trim()

  if (uuid) {
    const { data } = await admin
      .from("user_profiles")
      .select(PROFILE_COLUMNS)
      .or(`auth_user_id.eq.${uuid},id.eq.${uuid}`)
      .limit(1)
    profile = (data?.[0] as ProfileRow) || null
  }
  if (!profile && email) {
    const { data } = await admin.from("user_profiles").select(PROFILE_COLUMNS).eq("email", email).limit(1)
    profile = (data?.[0] as ProfileRow) || null
  }

  return {
    uuid: profile?.auth_user_id || uuid,
    name: profile?.full_name || stored.name || "Requester",
    email: (profile?.email || email || "").trim() || null,
    role: profile?.role || null,
  }
}

const roundCentavos = (n: number) => Math.round((Number(n) || 0) * 100) / 100

const requestAmount = (r: any) => Number(r.total_actual_amount ?? r.amount ?? r.gross_taxable ?? 0) || 0

interface NoticeGroup {
  kind: "voucher" | "items"
  stored: { uuid?: string | null; email?: string | null; name?: string | null }
  invoiceId: string | null
  voucherNumber: string | null
  voucherDate: string | null
  purpose: string | null
  companyName: string | null
  approvedByName: string | null
  approvedAt: string | null
  status: string
  lines: ApprovalNoticeLine[]
  requestIds: string[]
  total: number
}

async function groupsForVoucher(admin: Admin, invoiceId: string): Promise<NoticeGroup[] | NextResponse> {
  const { data: inv } = await admin
    .from("expense_request_invoices")
    .select("*")
    .eq("id", invoiceId)
    .eq("is_deleted", false)
    .maybeSingle()
  if (!inv) return NextResponse.json({ error: "Expense voucher not found." }, { status: 404 })
  if (!APPROVED_STATUSES.includes(inv.status)) {
    return NextResponse.json(
      { error: `Voucher #${inv.invoice_number} is not approved yet, so there is nothing to notify.` },
      { status: 400 }
    )
  }

  const { data: linked } = await admin
    .from("expense_requests")
    .select("id")
    .eq("expense_invoice_id", inv.id)
    .eq("is_deleted", false)
  const requestIds = Array.from(
    new Set([...(Array.isArray(inv.expense_request_ids) ? inv.expense_request_ids : []), ...(linked || []).map((r: any) => r.id)])
  )

  const items = Array.isArray(inv.items) ? inv.items : []
  return [
    {
      kind: "voucher",
      stored: { uuid: inv.requested_by_uuid, email: inv.requested_by_email, name: inv.requested_by_name },
      invoiceId: inv.id,
      voucherNumber: inv.invoice_number,
      voucherDate: inv.invoice_date,
      purpose: inv.purpose,
      companyName: inv.company_name,
      approvedByName: inv.approved_by_name,
      approvedAt: inv.signed_at,
      status: inv.status,
      lines: items.map((it: any) => ({
        name: it.item_name || it.description || "Expense Item",
        payee: it.supplier_name || it.name || null,
        amount: Number(it.amount ?? it.total_actual_amount ?? it.gross_taxable ?? 0) || 0,
      })),
      requestIds,
      total: roundCentavos(Number(inv.total) || 0),
    },
  ]
}

async function groupsForRequests(admin: Admin, ids: string[]): Promise<NoticeGroup[] | NextResponse> {
  const { data: reqs } = await admin.from("expense_requests").select("*").in("id", ids).eq("is_deleted", false)
  if (!reqs || reqs.length === 0) {
    return NextResponse.json({ error: "Expense request not found." }, { status: 404 })
  }
  const notApproved = reqs.filter((r: any) => !APPROVED_STATUSES.includes(r.status))
  if (notApproved.length > 0) {
    return NextResponse.json(
      {
        error: `Only approved items can be notified. "${notApproved[0].item_name}" is ${notApproved[0].status || "pending"}.`,
      },
      { status: 400 }
    )
  }

  const invoiceIds = Array.from(new Set(reqs.map((r: any) => r.expense_invoice_id).filter(Boolean)))
  const invoiceById = new Map<string, any>()
  if (invoiceIds.length > 0) {
    const { data: invs } = await admin
      .from("expense_request_invoices")
      .select("id, invoice_number, invoice_date, approved_by_name, signed_at, purpose, company_name")
      .in("id", invoiceIds)
    for (const inv of invs || []) invoiceById.set(inv.id, inv)
  }

  // One notice per creator, listing all of their items.
  const byCreator = new Map<string, any[]>()
  for (const r of reqs) {
    const key = r.user_uuid || (r.user_email || "").toLowerCase() || r.user_full_name || "unknown"
    byCreator.set(key, [...(byCreator.get(key) || []), r])
  }

  return Array.from(byCreator.values()).map((rows) => {
    const voucherIds = Array.from(new Set(rows.map((r) => r.expense_invoice_id).filter(Boolean)))
    const sharedVoucher = voucherIds.length === 1 ? invoiceById.get(voucherIds[0]) : null
    const approvedAts = rows
      .map((r) => r.approved_at || invoiceById.get(r.expense_invoice_id)?.signed_at)
      .filter(Boolean)
      .sort()
    const first = rows[0]
    return {
      kind: "items" as const,
      stored: { uuid: first.user_uuid, email: first.user_email, name: first.user_full_name },
      invoiceId: sharedVoucher?.id || null,
      voucherNumber: sharedVoucher?.invoice_number || first.expense_invoice_number || null,
      voucherDate: sharedVoucher?.invoice_date || null,
      purpose: rows.length === 1 ? first.remarks || null : null,
      companyName: sharedVoucher?.company_name || null,
      approvedByName:
        rows.map((r) => r.approved_by).find(Boolean) || sharedVoucher?.approved_by_name || null,
      approvedAt: approvedAts[approvedAts.length - 1] || null,
      status: rows.every((r) => r.status === "converted") ? "converted" : "approved",
      lines: rows.map((r) => {
        const voucherNo = r.expense_invoice_number || invoiceById.get(r.expense_invoice_id)?.invoice_number
        return {
          name: !sharedVoucher && voucherNo ? `${r.item_name} (voucher #${voucherNo})` : r.item_name,
          payee: r.name && r.name !== r.item_name ? r.name : null,
          amount: requestAmount(r),
        }
      }),
      requestIds: rows.map((r) => r.id),
      total: roundCentavos(rows.reduce((sum, r) => sum + requestAmount(r), 0)),
    }
  })
}

function requestOrigin(request: NextRequest): string {
  const origin = request.headers.get("origin")
  if (origin) return origin
  const host = request.headers.get("x-forwarded-host") || request.headers.get("host")
  if (host) return `${request.headers.get("x-forwarded-proto") || "https"}://${host}`
  return request.nextUrl.origin
}

export async function POST(request: NextRequest) {
  try {
    const admin = getSupabaseAdmin()
    const sender = await loadSender(admin, request)
    if ("error" in sender) return sender.error

    const body = await request.json().catch(() => ({}))
    const invoiceId = typeof body?.invoiceId === "string" && UUID_RE.test(body.invoiceId) ? body.invoiceId : null
    const requestIds: string[] = Array.isArray(body?.requestIds)
      ? body.requestIds.filter((id: unknown) => typeof id === "string" && UUID_RE.test(id)).slice(0, 200)
      : []
    const message = typeof body?.message === "string" ? body.message.trim().slice(0, 2000) : ""

    if (!invoiceId && requestIds.length === 0) {
      return NextResponse.json({ error: "Choose a voucher or an expense request to notify." }, { status: 400 })
    }

    const groups = invoiceId ? await groupsForVoucher(admin, invoiceId) : await groupsForRequests(admin, requestIds)
    if (groups instanceof NextResponse) return groups

    const senderName = sender.profile.full_name || sender.authUser.email || "LR Accounting"
    const senderEmail = sender.profile.email || sender.authUser.email || ""
    const { config: smtpConfig } = await getUserSmtpConfig(sender.authUser.id)
    const origin = requestOrigin(request)

    const results = []
    for (const group of groups) {
      const recipient = await resolveRecipient(admin, group.stored)
      if (!recipient.email && !recipient.uuid) {
        results.push({
          recipientName: recipient.name,
          recipientEmail: null,
          emailSent: false,
          emailError: "No email address or LR Accounting account is on record for this person.",
          systemNotified: false,
        })
        continue
      }

      const input: ApprovalNoticeInput = {
        kind: group.kind,
        recipientName: recipient.name,
        recipientRole: recipient.role,
        voucherNumber: group.voucherNumber,
        voucherDate: group.voucherDate,
        total: group.total,
        approvedByName: group.approvedByName,
        approvedAt: group.approvedAt,
        status: group.status,
        lines: group.lines,
        purpose: group.purpose,
        senderName,
        message,
        origin,
        companyName: group.companyName,
      }

      let emailSent = false
      let emailError: string | null = null
      if (recipient.email) {
        try {
          const email = buildApprovalNoticeEmail(input)
          const sent = await sendMailWithSmtp(smtpConfig, {
            to: recipient.email,
            subject: email.subject,
            html: email.html,
            text: email.text,
            ...(senderEmail ? { replyTo: senderEmail } : {}),
          })
          emailSent = sent.rejected.length === 0
          if (!emailSent) emailError = `The mail server rejected ${recipient.email}.`
        } catch (err: any) {
          emailError = err?.message || "The email could not be sent."
        }
      } else {
        emailError = "No email address is on record for this person."
      }

      const what = group.voucherNumber
        ? `Expense Voucher #${group.voucherNumber}`
        : group.lines.length === 1
        ? `expense request "${group.lines[0].name}"`
        : `${group.lines.length} expense requests`
      const { error: notifyError } = await admin.from("notifications").insert([
        {
          action: EXPENSE_APPROVAL_NOTICE_ACTION,
          description: `Approval notice for ${what} (${formatPeso(group.total)}) sent to ${recipient.name}${
            recipient.email ? ` <${recipient.email}>` : ""
          }${emailSent ? "" : " (in-app only; email not sent)"}`,
          user_uuid: sender.authUser.id,
          user_name: senderName,
          user_email: senderEmail,
          meta: {
            kind: group.kind,
            recipient_uuid: recipient.uuid,
            recipient_name: recipient.name,
            recipient_email: recipient.email,
            recipient_text: approvalNoticeText(input),
            link_path: approvalNoticeLinkPath(input),
            invoice_id: group.invoiceId,
            invoice_number: group.voucherNumber,
            request_ids: group.requestIds,
            total: group.total,
            approved_by_name: group.approvedByName,
            approved_at: group.approvedAt,
            status: group.status,
            email_sent: emailSent,
            email_error: emailError,
            message: message || null,
          },
        },
      ])

      results.push({
        recipientName: recipient.name,
        recipientEmail: recipient.email,
        emailSent,
        emailError,
        systemNotified: !notifyError && Boolean(recipient.uuid),
        notifyError: notifyError?.message || null,
      })
    }

    return NextResponse.json({
      success: results.some((r) => r.emailSent || r.systemNotified),
      results,
    })
  } catch (error: any) {
    console.error("POST /api/expense-approval-notice error:", error)
    return NextResponse.json({ error: error?.message || "Failed to send the approval notice." }, { status: 500 })
  }
}

export async function GET(request: NextRequest) {
  try {
    const admin = getSupabaseAdmin()
    const sender = await loadSender(admin, request)
    if ("error" in sender) return sender.error

    const { data, error } = await admin
      .from("notifications")
      .select("id, created_at, user_name, meta")
      .eq("action", EXPENSE_APPROVAL_NOTICE_ACTION)
      .order("id", { ascending: false })
      .limit(2000)
    if (error) throw error

    const invoices: Record<string, any> = {}
    const requests: Record<string, any> = {}
    for (const row of data || []) {
      const meta = (typeof row.meta === "string" ? JSON.parse(row.meta) : row.meta) || {}
      const info = {
        sent_at: row.created_at,
        sent_by: row.user_name,
        recipient_name: meta.recipient_name || null,
        recipient_email: meta.recipient_email || null,
        email_sent: Boolean(meta.email_sent),
      }
      // Rows are newest first, so the first one seen per id is the latest notice.
      if (meta.kind === "voucher" && meta.invoice_id && !invoices[meta.invoice_id]) invoices[meta.invoice_id] = info
      for (const id of Array.isArray(meta.request_ids) ? meta.request_ids : []) {
        if (!requests[id]) requests[id] = info
      }
    }

    return NextResponse.json({ invoices, requests })
  } catch (error: any) {
    console.error("GET /api/expense-approval-notice error:", error)
    return NextResponse.json({ error: error?.message || "Failed to load approval notices." }, { status: 500 })
  }
}
