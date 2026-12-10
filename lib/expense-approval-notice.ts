/**
 * Builds the "your expense was credited" notice that goes to the person who created an expense
 * voucher or itemized expense request: the email (subject, HTML, text) and the short line shown in
 * their notification bell. No I/O here; the API route loads the records and sends.
 */

export const EXPENSE_APPROVAL_NOTICE_ACTION = "expense_approval_notice"

export interface ApprovalNoticeLine {
  name: string
  payee?: string | null
  amount: number
  status?: string | null
}

export interface ApprovalNoticeInput {
  kind: "voucher" | "items"
  recipientName: string
  /** Recipient's role, to link them to their own Expense Request page. */
  recipientRole?: string | null
  voucherNumber?: string | null
  voucherDate?: string | null
  total: number
  approvedByName?: string | null
  approvedAt?: string | null
  /** "approved" or "converted" (recorded as a purchase). */
  status: string
  lines: ApprovalNoticeLine[]
  purpose?: string | null
  senderName: string
  message?: string | null
  origin: string
  companyName?: string | null
}

const MANILA = "Asia/Manila"

export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

export function formatPeso(value: number): string {
  return new Intl.NumberFormat("en-PH", { style: "currency", currency: "PHP" }).format(Number(value) || 0)
}

/** Formats a timestamp in Philippine time (the server runs in UTC). */
export function formatManilaDate(value?: string | null, withTime = true): string {
  if (!value) return ""
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return ""
  return d.toLocaleString("en-US", {
    timeZone: MANILA,
    year: "numeric",
    month: "long",
    day: "numeric",
    ...(withTime ? { hour: "numeric", minute: "2-digit" } : {}),
  })
}

/** The recipient's Expense Request page, opened on the right tab and searched for this voucher/item. */
export function approvalNoticeLinkPath(input: Pick<ApprovalNoticeInput, "kind" | "recipientRole" | "voucherNumber" | "lines">): string {
  const slug = input.recipientRole === "super_admin" ? "super-admin" : "secretary"
  const q = input.voucherNumber || input.lines[0]?.name || ""
  const params = new URLSearchParams({ tab: input.kind === "voucher" ? "invoices" : "items" })
  if (q) params.set("q", q)
  return `/dashboard/${slug}/expense-request?${params.toString()}`
}

function subjectFor(input: ApprovalNoticeInput): string {
  const amount = formatPeso(input.total)
  if (input.kind === "voucher" && input.voucherNumber) {
    return `[Credited] Expense Voucher #${input.voucherNumber} - ${amount}`
  }
  if (input.lines.length === 1) {
    return `[Credited] Expense Request: ${input.lines[0].name} - ${amount}`
  }
  return `[Credited] ${input.lines.length} Expense Requests - ${amount}`
}

/** One sentence for the bell, written to the recipient. */
export function approvalNoticeText(input: ApprovalNoticeInput): string {
  const amount = formatPeso(input.total)
  const what =
    input.kind === "voucher" && input.voucherNumber
      ? `Your Expense Voucher #${input.voucherNumber} (${amount})`
      : input.lines.length === 1
      ? `Your expense request "${input.lines[0].name}" (${amount})${input.voucherNumber ? ` on voucher #${input.voucherNumber}` : ""}`
      : `Your ${input.lines.length} expense requests (${amount})${input.voucherNumber ? ` on voucher #${input.voucherNumber}` : ""}`
  const plural = input.kind === "items" && input.lines.length > 1
  // Sir Anthony still approved it; only the notice itself says "credited".
  const by = input.approvedByName ? ` by ${input.approvedByName}` : ""
  const when = input.approvedAt ? ` on ${formatManilaDate(input.approvedAt, false)}` : ""
  const approved = by || when ? ` Approved${by}${when}.` : ""
  const converted =
    input.status === "converted" ? (plural ? " They have been recorded as a purchase." : " It has been recorded as a purchase.") : ""
  return `${what} ${plural ? "have" : "has"} been credited.${approved}${converted}`
}

export function buildApprovalNoticeEmail(input: ApprovalNoticeInput): { subject: string; html: string; text: string } {
  const subject = subjectFor(input)
  const link = `${input.origin.replace(/\/$/, "")}${approvalNoticeLinkPath(input)}`
  const sentence = approvalNoticeText(input)
  const approvedAt = formatManilaDate(input.approvedAt)
  const statusLabel = input.status === "converted" ? "Credited &amp; recorded as a purchase" : "Credited"

  const rows: Array<[string, string]> = []
  if (input.voucherNumber) rows.push(["Voucher Number", `#${escapeHtml(input.voucherNumber)}`])
  if (input.voucherDate) rows.push(["Voucher Date", escapeHtml(formatManilaDate(input.voucherDate, false))])
  rows.push(["Status", statusLabel])
  if (input.approvedByName) rows.push(["Approved By", escapeHtml(input.approvedByName)])
  if (approvedAt) rows.push(["Approved On", escapeHtml(approvedAt)])
  if (input.purpose) rows.push(["Purpose / Remarks", escapeHtml(input.purpose)])

  const summaryRows = rows
    .map(
      ([label, value]) => `
        <tr>
          <td style="padding: 4px 0; font-size: 13px; color: #64748b; width: 40%;">${label}:</td>
          <td style="padding: 4px 0; font-size: 14px; color: #0f172a; font-weight: 600;">${value}</td>
        </tr>`
    )
    .join("")

  const itemRows = input.lines
    .map(
      (line, idx) => `
        <tr style="border-bottom: 1px solid #e2e8f0;">
          <td style="padding: 10px 14px; font-size: 13px; color: #334155;">${idx + 1}</td>
          <td style="padding: 10px 14px; font-size: 14px; color: #0f172a; font-weight: 600;">
            ${escapeHtml(line.name)}
            ${line.payee ? `<div style="font-size: 12px; color: #64748b; font-weight: 400; margin-top: 2px;">Payee/Supplier: ${escapeHtml(line.payee)}</div>` : ""}
          </td>
          <td style="padding: 10px 14px; font-size: 14px; color: #0f172a; font-weight: 700; text-align: right;">${escapeHtml(formatPeso(line.amount))}</td>
        </tr>`
    )
    .join("")

  const messageBlock = input.message?.trim()
    ? `<div style="background-color: #f0f9ff; border-left: 4px solid #0284c7; border-radius: 6px; padding: 12px 16px; margin-bottom: 24px; font-size: 14px; color: #0f172a; line-height: 1.5; white-space: pre-wrap;"><div style="font-size: 12px; color: #0369a1; font-weight: 700; margin-bottom: 4px;">Message from ${escapeHtml(input.senderName)}</div>${escapeHtml(input.message.trim())}</div>`
    : ""

  const html = `
<!DOCTYPE html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${escapeHtml(subject)}</title>
  </head>
  <body style="margin: 0; padding: 0; background-color: #f1f5f9; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
    <div style="max-width: 680px; margin: 32px auto; background-color: #ffffff; border-radius: 12px; overflow: hidden; border: 1px solid #e2e8f0;">
      <div style="background: linear-gradient(135deg, #065f46 0%, #047857 100%); padding: 28px 32px; color: #ffffff;">
        <div style="font-size: 11px; text-transform: uppercase; letter-spacing: 1.5px; color: #a7f3d0; font-weight: 700; margin-bottom: 6px;">
          ${escapeHtml(input.companyName || "LEUTERIO REALTY & BROKERAGE")}
        </div>
        <h1 style="margin: 0; font-size: 24px; font-weight: 800;">EXPENSE CREDITED</h1>
        <p style="margin: 6px 0 0 0; font-size: 14px; color: #d1fae5;">
          ${input.voucherNumber ? `Voucher #<strong>${escapeHtml(input.voucherNumber)}</strong> &bull; ` : ""}${escapeHtml(formatPeso(input.total))}
        </p>
      </div>
      <div style="padding: 32px;">
        <p style="margin: 0 0 16px 0; font-size: 15px; color: #334155; line-height: 1.6;">
          Dear <strong>${escapeHtml(input.recipientName)}</strong>,
        </p>
        <p style="margin: 0 0 24px 0; font-size: 15px; color: #334155; line-height: 1.6;">
          ${escapeHtml(sentence)}
        </p>
        ${messageBlock}
        <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 18px 20px; margin-bottom: 24px;">
          <table style="width: 100%; border-collapse: collapse;">
            ${summaryRows}
            <tr>
              <td style="padding: 8px 0 4px 0; font-size: 14px; color: #0f172a; font-weight: 700;">Total Amount:</td>
              <td style="padding: 8px 0 4px 0; font-size: 18px; color: #047857; font-weight: 800;">${escapeHtml(formatPeso(input.total))}</td>
            </tr>
          </table>
        </div>
        ${
          input.lines.length > 0
            ? `<h3 style="margin: 0 0 12px 0; font-size: 14px; text-transform: uppercase; letter-spacing: 0.8px; color: #475569;">
          Credited Items (${input.lines.length})
        </h3>
        <table style="width: 100%; border-collapse: collapse; border: 1px solid #e2e8f0; margin-bottom: 28px;">
          <thead>
            <tr style="background-color: #001f3f; color: #ffffff;">
              <th style="padding: 10px 14px; font-size: 12px; text-align: left;">#</th>
              <th style="padding: 10px 14px; font-size: 12px; text-align: left;">ITEM / PARTICULARS</th>
              <th style="padding: 10px 14px; font-size: 12px; text-align: right;">AMOUNT</th>
            </tr>
          </thead>
          <tbody>${itemRows}</tbody>
        </table>`
            : ""
        }
        <div style="text-align: center; margin: 24px 0;">
          <a href="${escapeHtml(link)}" target="_blank" style="display: inline-block; background-color: #047857; color: #ffffff; text-decoration: none; padding: 14px 32px; border-radius: 8px; font-size: 15px; font-weight: 700;">
            Open in LR Accounting &rarr;
          </a>
        </div>
      </div>
      <div style="background-color: #f8fafc; border-top: 1px solid #e2e8f0; padding: 16px 32px; text-align: center; font-size: 12px; color: #94a3b8;">
        Sent by ${escapeHtml(input.senderName)} via LR Accounting &bull; Expense Credit Notice
      </div>
    </div>
  </body>
</html>`

  const text = [
    `Dear ${input.recipientName},`,
    "",
    sentence,
    ...(input.message?.trim() ? ["", `Message from ${input.senderName}:`, input.message.trim()] : []),
    "",
    ...input.lines.map((l, i) => `${i + 1}. ${l.name}${l.payee ? ` (${l.payee})` : ""}: ${formatPeso(l.amount)}`),
    `Total: ${formatPeso(input.total)}`,
    "",
    `Open in LR Accounting: ${link}`,
  ].join("\n")

  return { subject, html, text }
}
