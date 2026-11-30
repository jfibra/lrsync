import { NextRequest, NextResponse } from "next/server"
import { simpleParser } from "mailparser"
import {
  findSpecialFolder,
  requireWebmailAccount,
  withImapClient,
} from "@/lib/hostinger-webmail"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

function normalizeAddresses(addrObj: any): Array<{ name: string; address: string }> {
  if (!addrObj) return []
  const values = Array.isArray(addrObj)
    ? addrObj.flatMap((item) => item?.value || [])
    : addrObj.value || []
  return values
    .filter((v: any) => v && (v.address || v.name))
    .map((v: any) => ({
      name: (v.name || "").trim(),
      address: (v.address || "").trim(),
    }))
}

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
  if (!Number.isFinite(uid) || uid <= 0) {
    return NextResponse.json({ error: "Invalid message UID" }, { status: 400 })
  }

  const { searchParams } = new URL(request.url)
  const folder = (searchParams.get("folder") || "INBOX").trim()
  const markRead = searchParams.get("markRead") !== "false"

  try {
    const message = await withImapClient(auth.account, async (client) => {
      const lock = await client.getMailboxLock(folder)
      try {
        const fetched = await client.fetchOne(
          String(uid),
          { uid: true, flags: true, source: true, internalDate: true },
          { uid: true }
        )

        if (!fetched || !fetched.source) {
          return null
        }

        const flags = fetched.flags ? Array.from(fetched.flags) : []
        const wasSeen = flags.includes("\\Seen")

        if (markRead && !wasSeen) {
          try {
            await client.messageFlagsAdd(String(uid), ["\\Seen"], { uid: true })
          } catch {
            // ignore flag errors on read-only folders
          }
        }

        const parsed = await simpleParser(fetched.source)

        // Replace inline cid: images with data URIs so embedded logos/screenshots render cleanly
        let htmlBody = typeof parsed.html === "string" ? parsed.html : ""
        if (htmlBody && Array.isArray(parsed.attachments)) {
          for (const att of parsed.attachments) {
            if (att.cid && att.content) {
              const cleanCid = att.cid.replace(/^<|>$/g, "")
              const dataUri = `data:${att.contentType || "application/octet-stream"};base64,${att.content.toString("base64")}`
              htmlBody = htmlBody.replace(
                new RegExp(`cid:${cleanCid.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "gi"),
                dataUri
              )
            }
          }
        }

        const attachments = (parsed.attachments || []).map((att, index) => ({
          index,
          filename: att.filename || `attachment-${index + 1}`,
          contentType: att.contentType || "application/octet-stream",
          size: att.size || att.content?.length || 0,
          contentDisposition: att.contentDisposition || "attachment",
          cid: att.cid || null,
        }))

        return {
          uid,
          folder,
          messageId: parsed.messageId || "",
          inReplyTo: parsed.inReplyTo || "",
          references: Array.isArray(parsed.references)
            ? parsed.references.join(" ")
            : parsed.references || "",
          subject: parsed.subject || "(No subject)",
          from: normalizeAddresses(parsed.from),
          to: normalizeAddresses(parsed.to),
          cc: normalizeAddresses(parsed.cc),
          replyTo: normalizeAddresses(parsed.replyTo),
          date: (parsed.date || fetched.internalDate || new Date()).toISOString(),
          seen: markRead ? true : wasSeen,
          flagged: flags.includes("\\Flagged"),
          draft: flags.includes("\\Draft"),
          html: htmlBody,
          text: parsed.text || "",
          attachments,
        }
      } finally {
        lock.release()
      }
    })

    if (!message) {
      return NextResponse.json({ error: "Message not found" }, { status: 404 })
    }

    return NextResponse.json({ success: true, message })
  } catch (error: any) {
    console.error("GET /api/webmail/messages/[uid] error:", error)
    return NextResponse.json(
      { error: error?.message || "Failed to load email" },
      { status: 500 }
    )
  }
}

export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ uid: string }> }
) {
  const auth = await requireWebmailAccount(request)
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status })
  }

  const { uid: uidParam } = await context.params
  const uid = Number(uidParam)
  if (!Number.isFinite(uid) || uid <= 0) {
    return NextResponse.json({ error: "Invalid message UID" }, { status: 400 })
  }

  const body = await request.json().catch(() => null)
  const folder = String(body?.folder || "INBOX").trim()
  const action = String(body?.action || "").trim()

  if (!action) {
    return NextResponse.json({ error: "Missing action" }, { status: 400 })
  }

  try {
    await withImapClient(auth.account, async (client) => {
      const lock = await client.getMailboxLock(folder)
      try {
        if (action === "markRead") {
          await client.messageFlagsAdd(String(uid), ["\\Seen"], { uid: true })
        } else if (action === "markUnread") {
          await client.messageFlagsRemove(String(uid), ["\\Seen"], { uid: true })
        } else if (action === "star") {
          await client.messageFlagsAdd(String(uid), ["\\Flagged"], { uid: true })
        } else if (action === "unstar") {
          await client.messageFlagsRemove(String(uid), ["\\Flagged"], { uid: true })
        } else if (action === "move") {
          const targetFolder = String(body?.targetFolder || "").trim()
          if (!targetFolder) throw new Error("targetFolder is required")
          await client.messageMove(String(uid), targetFolder, { uid: true })
        } else if (action === "trash") {
          const trashFolder = await findSpecialFolder(client, "trash")
          if (trashFolder && trashFolder.toLowerCase() !== folder.toLowerCase()) {
            await client.messageMove(String(uid), trashFolder, { uid: true })
          } else {
            await client.messageDelete(String(uid), { uid: true })
          }
        } else if (action === "delete") {
          await client.messageDelete(String(uid), { uid: true })
        } else {
          throw new Error(`Unsupported action: ${action}`)
        }
      } finally {
        lock.release()
      }
    })

    return NextResponse.json({ success: true })
  } catch (error: any) {
    console.error("PATCH /api/webmail/messages/[uid] error:", error)
    return NextResponse.json(
      { error: error?.message || "Failed to update email" },
      { status: 500 }
    )
  }
}
