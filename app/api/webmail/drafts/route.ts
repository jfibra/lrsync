import { NextRequest, NextResponse } from "next/server"
import {
  buildRawMimeMessage,
  findSpecialFolder,
  requireWebmailAccount,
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

  const existingDraftUid = body.draftUid ? Number(body.draftUid) : null
  const existingDraftFolder = typeof body.draftFolder === "string" ? body.draftFolder.trim() : null

  const payload = {
    to: String(body.to || "").trim() || undefined,
    cc: String(body.cc || "").trim() || undefined,
    bcc: String(body.bcc || "").trim() || undefined,
    subject: String(body.subject || "").trim(),
    html: typeof body.html === "string" ? body.html : undefined,
    text: typeof body.text === "string" ? body.text : undefined,
    inReplyTo: typeof body.inReplyTo === "string" ? body.inReplyTo.trim() : undefined,
    references: typeof body.references === "string" ? body.references.trim() : undefined,
    attachments: Array.isArray(body.attachments) ? body.attachments : [],
  }

  try {
    const rawMime = await buildRawMimeMessage(auth.account.config, payload)

    const saved = await withImapClient(auth.account, async (client) => {
      const draftsFolder =
        existingDraftFolder || (await findSpecialFolder(client, "drafts")) || "Drafts"

      // Replace existing draft if updating
      if (existingDraftUid && Number.isFinite(existingDraftUid)) {
        try {
          const lock = await client.getMailboxLock(draftsFolder)
          try {
            await client.messageDelete(String(existingDraftUid), { uid: true })
          } finally {
            lock.release()
          }
        } catch {
          // ignore if already removed
        }
      }

      const appended = await client.append(
        draftsFolder,
        rawMime,
        ["\\Draft", "\\Seen"],
        new Date()
      )

      return {
        folder: draftsFolder,
        uid: appended && typeof appended === "object" ? appended.uid ?? null : null,
      }
    })

    return NextResponse.json({
      success: true,
      ...saved,
    })
  } catch (error: any) {
    console.error("POST /api/webmail/drafts error:", error)
    return NextResponse.json(
      { error: error?.message || "Failed to save draft" },
      { status: 500 }
    )
  }
}
