import { NextRequest, NextResponse } from "next/server"
import { simpleParser } from "mailparser"
import { requireWebmailAccount, withImapClient } from "@/lib/hostinger-webmail"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ uid: string }> }
) {
  const auth = await requireWebmailAccount(request)
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status })
  }

  const { uid: uidParam } = await context.params
  const uid = Number(uidParam)
  const { searchParams } = new URL(request.url)
  const folder = (searchParams.get("folder") || "INBOX").trim()
  const index = Number(searchParams.get("index") || "0")

  if (!Number.isFinite(uid) || uid <= 0 || !Number.isFinite(index) || index < 0) {
    return NextResponse.json({ error: "Invalid attachment request" }, { status: 400 })
  }

  try {
    const attachment = await withImapClient(auth.account, async (client) => {
      const lock = await client.getMailboxLock(folder)
      try {
        const fetched = await client.fetchOne(
          String(uid),
          { uid: true, source: true },
          { uid: true }
        )
        if (!fetched?.source) return null
        const parsed = await simpleParser(fetched.source)
        return parsed.attachments?.[index] || null
      } finally {
        lock.release()
      }
    })

    if (!attachment || !attachment.content) {
      return NextResponse.json({ error: "Attachment not found" }, { status: 404 })
    }

    const safeFilename = (attachment.filename || `attachment-${index + 1}`).replace(/["\r\n]/g, "")
    return new NextResponse(new Uint8Array(attachment.content), {
      status: 200,
      headers: {
        "Content-Type": attachment.contentType || "application/octet-stream",
        "Content-Disposition": `attachment; filename="${safeFilename}"`,
        "Cache-Control": "private, no-store",
      },
    })
  } catch (error: any) {
    console.error("GET /api/webmail/messages/[uid]/attachment error:", error)
    return NextResponse.json(
      { error: error?.message || "Failed to download attachment" },
      { status: 500 }
    )
  }
}
