import { NextRequest, NextResponse } from "next/server"
import {
  buildRawMimeMessage,
  findSpecialFolder,
  requireWebmailAccount,
  sendWebmailSmtp,
  withImapClient,
} from "@/lib/hostinger-webmail"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(request: NextRequest) {
  const auth = await requireWebmailAccount(request)
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status })
  }

  const body = await request.json().catch(() => null)
  if (!body || typeof body !== "object") {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 })
  }

  const to = String(body.to || "").trim()
  const cc = String(body.cc || "").trim()
  const bcc = String(body.bcc || "").trim()
  const subject = String(body.subject || "").trim()
  const html = typeof body.html === "string" ? body.html : undefined
  const text = typeof body.text === "string" ? body.text : undefined
  const inReplyTo = typeof body.inReplyTo === "string" ? body.inReplyTo.trim() : undefined
  const references = typeof body.references === "string" ? body.references.trim() : undefined
  const draftUid = body.draftUid ? Number(body.draftUid) : null
  const draftFolder = typeof body.draftFolder === "string" ? body.draftFolder.trim() : null
  const attachments = Array.isArray(body.attachments) ? body.attachments : []

  if (!to) {
    return NextResponse.json({ error: "Recipient (To) is required." }, { status: 400 })
  }

  const payload = {
    to,
    cc: cc || undefined,
    bcc: bcc || undefined,
    subject: subject || "(No subject)",
    html,
    text,
    inReplyTo,
    references,
    attachments,
  }

  try {
    // 1. Send via the user's Hostinger SMTP server
    const info = await sendWebmailSmtp(auth.account.config, payload)

    // 2. Append a copy to Hostinger's Sent folder + remove draft if sent from Drafts
    try {
      const rawMime = await buildRawMimeMessage(auth.account.config, payload)
      await withImapClient(auth.account, async (client) => {
        const sentFolder = await findSpecialFolder(client, "sent")
        if (sentFolder) {
          await client.append(sentFolder, rawMime, ["\\Seen"], new Date())
        }

        if (draftUid && Number.isFinite(draftUid)) {
          const targetDraftFolder = draftFolder || (await findSpecialFolder(client, "drafts"))
          if (targetDraftFolder) {
            const lock = await client.getMailboxLock(targetDraftFolder)
            try {
              await client.messageDelete(String(draftUid), { uid: true })
            } finally {
              lock.release()
            }
          }
        }
      })
    } catch (imapErr) {
      // Email was already sent via SMTP; don't fail the response if IMAP Sent append had a hiccup
      console.warn("Post-send IMAP Sent/Draft sync warning:", imapErr)
    }

    return NextResponse.json({
      success: true,
      messageId: info.messageId,
    })
  } catch (error: any) {
    console.error("POST /api/webmail/send error:", error)
    return NextResponse.json(
      { error: error?.message || "Failed to send email" },
      { status: 500 }
    )
  }
}
