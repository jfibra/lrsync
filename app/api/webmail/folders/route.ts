import { NextRequest, NextResponse } from "next/server"
import { requireWebmailAccount, withImapClient } from "@/lib/hostinger-webmail"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

function classifyFolder(path: string, name: string, specialUse?: string) {
  const su = (specialUse || "").toLowerCase()
  const lower = path.toLowerCase()
  const nameLower = name.toLowerCase()

  if (lower === "inbox" || su === "\\inbox") {
    return { role: "inbox", label: "Inbox", order: 1 }
  }
  if (su === "\\drafts" || /^(inbox\.)?(drafts|draft)$/i.test(lower) || nameLower === "drafts") {
    return { role: "drafts", label: "Drafts", order: 2 }
  }
  if (
    su === "\\sent" ||
    /^(inbox\.)?(sent|sent items|sent messages|sent mail)$/i.test(lower) ||
    nameLower === "sent"
  ) {
    return { role: "sent", label: "Sent", order: 3 }
  }
  if (
    su === "\\junk" ||
    /^(inbox\.)?(junk|spam|junk e-mail)$/i.test(lower) ||
    nameLower === "spam" ||
    nameLower === "junk"
  ) {
    return { role: "junk", label: "Spam", order: 4 }
  }
  if (
    su === "\\trash" ||
    /^(inbox\.)?(trash|deleted|deleted items|bin)$/i.test(lower) ||
    nameLower === "trash"
  ) {
    return { role: "trash", label: "Trash", order: 5 }
  }
  return { role: "custom", label: name || path, order: 10 }
}

export async function GET(request: NextRequest) {
  const auth = await requireWebmailAccount(request)
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status })
  }

  try {
    const folders = await withImapClient(auth.account, async (client) => {
      const list = await client.list({
        statusQuery: { messages: true, unseen: true },
      })

      return list
        .filter((mb) => !mb.flags?.has("\\Noselect"))
        .map((mb) => {
          const meta = classifyFolder(mb.path, mb.name, mb.specialUse)
          return {
            path: mb.path,
            name: mb.name,
            label: meta.label,
            role: meta.role,
            order: meta.order,
            total: mb.status?.messages ?? 0,
            unseen: mb.status?.unseen ?? 0,
          }
        })
        .sort((a, b) => a.order - b.order || a.label.localeCompare(b.label))
    })

    return NextResponse.json({
      success: true,
      email: auth.account.config.mail_from || auth.account.config.mail_username,
      displayName: auth.account.config.mail_from_name || auth.account.config.mail_username,
      folders,
    })
  } catch (error: any) {
    console.error("GET /api/webmail/folders error:", error)
    return NextResponse.json(
      { error: error?.message || "Failed to connect to Hostinger IMAP server" },
      { status: 500 }
    )
  }
}
