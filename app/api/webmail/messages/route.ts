import { NextRequest, NextResponse } from "next/server"
import {
  formatEnvelopeAddresses,
  hasAttachmentsInStructure,
  requireWebmailAccount,
  withImapClient,
} from "@/lib/hostinger-webmail"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(request: NextRequest) {
  const auth = await requireWebmailAccount(request)
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status })
  }

  const { searchParams } = new URL(request.url)
  const folder = (searchParams.get("folder") || "INBOX").trim()
  const page = Math.max(1, Number(searchParams.get("page") || "1") || 1)
  const limit = Math.min(50, Math.max(5, Number(searchParams.get("limit") || "25") || 25))
  const q = (searchParams.get("q") || "").trim()
  const unreadOnly = searchParams.get("unreadOnly") === "true"

  try {
    const result = await withImapClient(auth.account, async (client) => {
      const lock = await client.getMailboxLock(folder)
      try {
        const mailbox = client.mailbox
        const totalInFolder = mailbox && typeof mailbox === "object" ? mailbox.exists || 0 : 0

        if (totalInFolder === 0) {
          return { messages: [], total: 0, page, limit, totalPages: 1 }
        }

        // Determine matching UIDs (newest first)
        let uids: number[] = []
        if (q || unreadOnly) {
          const criteria: any = {}
          if (unreadOnly) criteria.seen = false
          if (q) {
            criteria.or = [
              { subject: q },
              { from: q },
              { to: q },
              { body: q },
            ]
          }
          const matched = await client.search(criteria, { uid: true })
          uids = Array.isArray(matched) ? [...matched].sort((a, b) => b - a) : []
        } else {
          // Fast sequence slice for newest-first pagination
          const endSeq = Math.max(1, totalInFolder - (page - 1) * limit)
          const startSeq = Math.max(1, endSeq - limit + 1)

          if ((page - 1) * limit >= totalInFolder) {
            return {
              messages: [],
              total: totalInFolder,
              page,
              limit,
              totalPages: Math.max(1, Math.ceil(totalInFolder / limit)),
            }
          }

          const items: any[] = []
          for await (const msg of client.fetch(`${startSeq}:${endSeq}`, {
            uid: true,
            envelope: true,
            flags: true,
            size: true,
            bodyStructure: true,
            internalDate: true,
          })) {
            const flags = msg.flags ? Array.from(msg.flags) : []
            items.push({
              uid: msg.uid,
              subject: msg.envelope?.subject || "(No subject)",
              from: formatEnvelopeAddresses(msg.envelope?.from),
              to: formatEnvelopeAddresses(msg.envelope?.to),
              date: (msg.envelope?.date || msg.internalDate || new Date()).toISOString(),
              seen: flags.includes("\\Seen"),
              flagged: flags.includes("\\Flagged"),
              answered: flags.includes("\\Answered"),
              draft: flags.includes("\\Draft"),
              size: msg.size || 0,
              hasAttachments: hasAttachmentsInStructure(msg.bodyStructure),
            })
          }

          items.sort((a, b) => b.uid - a.uid)
          return {
            messages: items,
            total: totalInFolder,
            page,
            limit,
            totalPages: Math.max(1, Math.ceil(totalInFolder / limit)),
          }
        }

        const total = uids.length
        const totalPages = Math.max(1, Math.ceil(total / limit))
        const slice = uids.slice((page - 1) * limit, page * limit)

        if (slice.length === 0) {
          return { messages: [], total, page, limit, totalPages }
        }

        const items: any[] = []
        for await (const msg of client.fetch(
          slice.join(","),
          {
            uid: true,
            envelope: true,
            flags: true,
            size: true,
            bodyStructure: true,
            internalDate: true,
          },
          { uid: true }
        )) {
          const flags = msg.flags ? Array.from(msg.flags) : []
          items.push({
            uid: msg.uid,
            subject: msg.envelope?.subject || "(No subject)",
            from: formatEnvelopeAddresses(msg.envelope?.from),
            to: formatEnvelopeAddresses(msg.envelope?.to),
            date: (msg.envelope?.date || msg.internalDate || new Date()).toISOString(),
            seen: flags.includes("\\Seen"),
            flagged: flags.includes("\\Flagged"),
            answered: flags.includes("\\Answered"),
            draft: flags.includes("\\Draft"),
            size: msg.size || 0,
            hasAttachments: hasAttachmentsInStructure(msg.bodyStructure),
          })
        }

        items.sort((a, b) => b.uid - a.uid)
        return { messages: items, total, page, limit, totalPages }
      } finally {
        lock.release()
      }
    })

    return NextResponse.json({
      success: true,
      folder,
      ...result,
    })
  } catch (error: any) {
    console.error("GET /api/webmail/messages error:", error)
    return NextResponse.json(
      { error: error?.message || "Failed to fetch emails" },
      { status: 500 }
    )
  }
}
