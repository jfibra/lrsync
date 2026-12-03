import { NextRequest, NextResponse } from "next/server"
import crypto from "crypto"
import {
  getAuthenticatedRequestUser,
  getSupabaseAdmin,
  getUserSmtpConfig,
  parseCcList,
  sendMailWithSmtp,
} from "@/lib/smtp-mailer"
import {
  buildRawMimeMessage,
  deriveImapConfig,
  findSpecialFolder,
  withImapClient,
} from "@/lib/hostinger-webmail"
import { formatS3Url } from "@/utils/s3-url"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

interface ExtraAttachmentInput {
  filename: string
  content: string // base64
  contentType?: string
}

interface RemoteAttachmentInput {
  url: string
  filename: string
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

function buildBrandedHtmlBody(params: {
  bodyText: string
  isBlank: boolean
  releaseTitle: string
  teamName?: string
  recipientName?: string
  voucherNumbers?: string[]
  totalGross?: number
  totalNet?: number
  statusLabel?: string
  senderName: string
}): string {
  const formattedParagraphs = escapeHtml(params.bodyText || "")
    .replace(/\r\n/g, "\n")
    .replace(/\n/g, "<br/>")

  if (params.isBlank) {
    return `<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; font-size: 14px; line-height: 1.6; color: #1e293b;">${formattedParagraphs}</div>`
  }

  const formatPhp = (n?: number) =>
    new Intl.NumberFormat("en-PH", { style: "currency", currency: "PHP" }).format(Number(n) || 0)

  const vouchersStr =
    Array.isArray(params.voucherNumbers) && params.voucherNumbers.length > 0
      ? params.voucherNumbers.map((v) => `#${v}`).join(", ")
      : "—"

  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8" /></head>
<body style="margin:0;padding:24px;background-color:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0f172a;">
  <div style="max-width:640px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden;">
    <div style="background:#001f3f;padding:20px 24px;color:#ffffff;">
      <div style="font-size:11px;letter-spacing:0.08em;text-transform:uppercase;color:#7dd3fc;font-weight:700;">
        LR Accounting · Commission Release Notice
      </div>
      <div style="font-size:19px;font-weight:700;margin-top:4px;">
        ${escapeHtml(params.releaseTitle || "Commission Release")}
      </div>
    </div>

    <div style="padding:24px;font-size:14px;line-height:1.65;color:#1e293b;">
      ${formattedParagraphs}

      <div style="margin-top:20px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:16px;">
        <div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#64748b;margin-bottom:10px;">
          Release Summary
        </div>
        <table style="width:100%;border-collapse:collapse;font-size:13px;">
          ${
            params.teamName
              ? `<tr><td style="padding:4px 0;color:#64748b;width:40%;">Team</td><td style="padding:4px 0;font-weight:600;color:#001f3f;">${escapeHtml(params.teamName)}</td></tr>`
              : ""
          }
          ${
            params.statusLabel
              ? `<tr><td style="padding:4px 0;color:#64748b;">Status</td><td style="padding:4px 0;font-weight:600;color:#0284c7;">${escapeHtml(params.statusLabel)}</td></tr>`
              : ""
          }
          <tr>
            <td style="padding:4px 0;color:#64748b;">Vouchers Included</td>
            <td style="padding:4px 0;font-weight:600;color:#001f3f;">${escapeHtml(vouchersStr)}</td>
          </tr>
          <tr>
            <td style="padding:4px 0;color:#64748b;">Total Gross Commission</td>
            <td style="padding:4px 0;font-weight:700;color:#001f3f;">${formatPhp(params.totalGross)}</td>
          </tr>
          <tr>
            <td style="padding:4px 0;color:#64748b;">Total Net Commission</td>
            <td style="padding:4px 0;font-weight:700;color:#047857;">${formatPhp(params.totalNet)}</td>
          </tr>
        </table>
      </div>
    </div>

    <div style="padding:14px 24px;background:#f1f5f9;border-top:1px solid #e2e8f0;font-size:12px;color:#64748b;">
      Sent via LRSync Accounting by <strong>${escapeHtml(params.senderName)}</strong>
    </div>
  </div>
</body>
</html>`
}

export async function POST(request: NextRequest) {
  try {
    const user = await getAuthenticatedRequestUser(request)
    if (!user) {
      return NextResponse.json({ error: "Unauthorized. Please sign in." }, { status: 401 })
    }

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "Invalid request payload." }, { status: 400 })
    }

    const releaseId = String(body.releaseId || "").trim()
    const toEmailRaw = String(body.toEmail || "").trim()
    const toName = String(body.toName || "").trim()
    const ccEmailsRaw = String(body.ccEmails || "").trim()
    const subject = String(body.subject || "").trim()
    const bodyText = String(body.bodyText || "")
    const templateId = String(body.templateId || "custom").trim()
    const remoteAttachments: RemoteAttachmentInput[] = Array.isArray(body.remoteAttachments)
      ? body.remoteAttachments
      : []
    const extraAttachments: ExtraAttachmentInput[] = Array.isArray(body.extraAttachments)
      ? body.extraAttachments
      : []

    if (!releaseId) {
      return NextResponse.json({ error: "releaseId is required." }, { status: 400 })
    }

    const toList = parseCcList(toEmailRaw)
    if (toList.length === 0) {
      return NextResponse.json({ error: "Please enter at least one valid recipient email." }, { status: 400 })
    }

    if (!subject) {
      return NextResponse.json({ error: "Email subject is required." }, { status: 400 })
    }

    const supabaseAdmin = getSupabaseAdmin()

    // Load release record & sender profile
    const [{ data: release, error: relErr }, { data: profile }] = await Promise.all([
      supabaseAdmin.from("commission_releases").select("*").eq("id", releaseId).single(),
      supabaseAdmin
        .from("user_profiles")
        .select("id, full_name, email, role")
        .or(`auth_user_id.eq.${user.id},id.eq.${user.id}`)
        .maybeSingle(),
    ])

    if (relErr || !release) {
      return NextResponse.json({ error: "Commission release record not found." }, { status: 404 })
    }

    // Load the user's configured SMTP account (falls back to system default if unconfigured)
    const { config: smtpConfig, isCustom } = await getUserSmtpConfig(user.id)
    const sentFromEmail = smtpConfig.mail_from || smtpConfig.mail_username
    const senderName =
      profile?.full_name || smtpConfig.mail_from_name || user.email || "Accounting"

    // Combine explicit CC emails (or user's default CC if provided in modal)
    const ccList = parseCcList(ccEmailsRaw)

    // Build nodemailer attachments from selected remote S3 files + extra uploaded files
    const nodemailerAttachments: Array<{
      filename: string
      content: Buffer
      contentType?: string
    }> = []
    const attachmentNamesSent: string[] = []

    const sanitizeFilename = (raw?: string | null, fallback = "attachment.pdf"): string => {
      if (!raw) return fallback
      let base = String(raw).split("?")[0].split("/").pop() || fallback
      try {
        base = decodeURIComponent(base)
      } catch {
        // ignore malformed URI sequences
      }
      base = base.replace(/[^\w.\- ()]/g, "_").trim()
      return base || fallback
    }

    for (const remote of remoteAttachments) {
      if (!remote?.url) continue
      try {
        const resolvedUrl = formatS3Url(remote.url)
        const res = await fetch(resolvedUrl)
        if (!res.ok) continue
        const arrBuf = await res.arrayBuffer()
        const filename = sanitizeFilename(remote.filename || resolvedUrl, "attachment.pdf")
        nodemailerAttachments.push({
          filename,
          content: Buffer.from(arrBuf),
          contentType: res.headers.get("content-type") || undefined,
        })
        attachmentNamesSent.push(filename)
      } catch (fetchErr) {
        console.warn("Skipped remote attachment fetch error:", remote.url, fetchErr)
      }
    }

    for (const extra of extraAttachments) {
      if (!extra?.filename || !extra?.content) continue
      const safeName = sanitizeFilename(extra.filename, "attachment")
      nodemailerAttachments.push({
        filename: safeName,
        content: Buffer.from(extra.content, "base64"),
        contentType: extra.contentType || undefined,
      })
      attachmentNamesSent.push(safeName)
    }

    const statusLabels: Record<string, string> = {
      for_invoice_issuance: "For Invoice Issuance",
      for_approval: "For Approval",
      approved: "Approved",
    }

    const html = buildBrandedHtmlBody({
      bodyText,
      isBlank: templateId === "blank",
      releaseTitle: release.title || "Commission Release",
      teamName: body.teamName || release.team_name || undefined,
      recipientName: toName || undefined,
      voucherNumbers: Array.isArray(release.voucher_numbers) ? release.voucher_numbers : [],
      totalGross: Number(release.total_gross_comm) || 0,
      totalNet: Number(release.total_net_comm) || 0,
      statusLabel: statusLabels[release.status || "for_invoice_issuance"] || release.status,
      senderName,
    })

    const sendResult = await sendMailWithSmtp(smtpConfig, {
      to: toList,
      subject,
      text: bodyText || subject,
      html,
      replyTo: sentFromEmail,
      attachments: nodemailerAttachments,
      ccOverride: ccList,
    })

    const acceptedEmails = (sendResult.accepted || []).map((a: any) => String(a))
    const rejectedEmails = (sendResult.rejected || []).map((r: any) => String(r))

    if (acceptedEmails.length === 0) {
      return NextResponse.json(
        {
          error: `Hostinger SMTP rejected all recipients (${rejectedEmails.join(", ") || "unknown"}).`,
        },
        { status: 502 }
      )
    }

    // Save a copy into the sender's Hostinger IMAP "Sent" folder so it appears in Hostinger Webmail
    let savedToHostingerSent = false
    if (isCustom && smtpConfig.mail_username && smtpConfig.mail_password) {
      try {
        const { host: imapHost, port: imapPort } = deriveImapConfig(smtpConfig)
        const rawMime = await buildRawMimeMessage(smtpConfig, {
          to: toList.join(", "),
          cc: ccList.length > 0 ? ccList.join(", ") : undefined,
          subject,
          text: bodyText || subject,
          html,
          attachments: nodemailerAttachments.map((att) => ({
            filename: att.filename,
            content: att.content.toString("base64"),
            contentType: att.contentType,
          })),
        })

        await withImapClient(
          {
            userId: user.id,
            userEmail: user.email || smtpConfig.mail_username,
            config: smtpConfig,
            imapHost,
            imapPort,
          },
          async (client) => {
            const sentFolder = await findSpecialFolder(client, "sent")
            if (sentFolder) {
              await client.append(sentFolder, rawMime, ["\\Seen"], new Date())
              savedToHostingerSent = true
            }
          }
        )
      } catch (imapErr) {
        console.warn("Could not append release email to Hostinger Sent folder:", imapErr)
      }
    }

    const historyEntry = {
      id: crypto.randomUUID(),
      sent_at: new Date().toISOString(),
      sender_user_uuid: profile?.id || user.id,
      sender_user_name: senderName,
      sender_user_email: profile?.email || user.email || "",
      sent_from_email: sentFromEmail,
      smtp_host: smtpConfig.mail_host,
      is_custom_smtp: isCustom,
      smtp_message_id: sendResult.messageId || null,
      smtp_response: sendResult.response || null,
      accepted_emails: acceptedEmails,
      rejected_emails: rejectedEmails,
      saved_to_sent: savedToHostingerSent,
      to_name: toName || null,
      to_emails: toList,
      cc_emails: ccList,
      subject,
      template_id: templateId,
      body_preview: bodyText.slice(0, 300),
      attachments_sent: attachmentNamesSent,
    }

    const existingEmailHistory = Array.isArray(release.email_history) ? release.email_history : []
    const updatedEmailHistory = [historyEntry, ...existingEmailHistory]

    // Persist email_history on commission_releases (non-fatal if migration hasn't been run yet)
    const { error: updateErr } = await supabaseAdmin
      .from("commission_releases")
      .update({ email_history: updatedEmailHistory })
      .eq("id", releaseId)

    if (updateErr && !/column .* does not exist/i.test(updateErr.message || "")) {
      console.warn("Could not save release email_history:", updateErr)
    }

    // Log to system-wide notifications audit trail
    await supabaseAdmin.from("notifications").insert([
      {
        action: "commission_release_email_sent",
        description: `Sent Commission Release "${release.title}" to ${toName ? `${toName} <${toList.join(", ")}>` : toList.join(", ")} via ${sentFromEmail} (${attachmentNamesSent.length} attachment(s))`,
        user_uuid: profile?.id || user.id,
        user_email: profile?.email || user.email || "",
        user_name: senderName,
        meta: historyEntry,
      },
    ])

    return NextResponse.json({
      success: true,
      historyEntry,
      emailHistory: updatedEmailHistory,
      sentFromEmail,
      isCustomSmtp: isCustom,
    })
  } catch (error: any) {
    console.error("POST /api/send-commission-release-email error:", error)
    return NextResponse.json(
      { error: error?.message || "Failed to send release email" },
      { status: 500 }
    )
  }
}
