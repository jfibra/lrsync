import { NextRequest, NextResponse } from "next/server"
import { getAgentSession } from "@/lib/lrapp-agent-session"
import { resolveCommissionFollowUp } from "@/lib/commission-status-resolver"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(request: NextRequest) {
  try {
    const session = await getAgentSession()
    if (!session) {
      return NextResponse.json(
        { error: "Session expired. Please sign in again with your LR account." },
        { status: 401 }
      )
    }

    const body = await request.json().catch(() => ({}))
    const message = String(body?.message || "").trim()
    const breakdownUuid = body?.breakdownUuid ? String(body.breakdownUuid) : null
    const lrsalesid = body?.lrsalesid ? String(body.lrsalesid) : null
    const clientName = body?.clientName ? String(body.clientName) : null
    const developerName = body?.developerName ? String(body.developerName) : null

    if (!message && !breakdownUuid && !lrsalesid && !clientName) {
      return NextResponse.json({ error: "Please select a sale or type a question." }, { status: 400 })
    }

    // Check greetings / general help
    const lower = message.toLowerCase()
    if (
      !breakdownUuid &&
      !lrsalesid &&
      !clientName &&
      /^(hi|hello|hey|good morning|good afternoon|good evening|kumusta|kamusta|help|thanks|thank you|salamat)[!.?\s]*$/i.test(lower)
    ) {
      return NextResponse.json({
        found: false,
        suggestTicket: false,
        reply:
          lower.includes("thank") || lower.includes("salamat")
            ? `You're very welcome, ${session.name.split(" ")[0]}! Let me know if you want to check another sale, or click "I'm Done / Sign Out" whenever you're ready.`
            : `Hi ${session.name.split(" ")[0]}! I'm Penny, your LR Accounting Assistant. Click any of your sales on the left — or type a client name, developer, or report number here — and I'll check the latest commission status for you right away!`,
        matches: [],
      })
    }

    const result = await resolveCommissionFollowUp(session, {
      breakdownUuid,
      lrsalesid,
      clientName,
      developerName,
      query: message,
    })

    if (result.found && result.matches.length > 0) {
      const primary = result.matches[0]
      const reply =
        result.matches.length === 1
          ? `${primary.friendlyExplanation}\n\nNext step: ${primary.nextAction}`
          : `I found ${result.matches.length} matching commission records under your account! Here is the latest status for each one:`

      return NextResponse.json({
        found: true,
        suggestTicket: false,
        reply,
        matches: result.matches,
      })
    }

    // No status found in LRSync -> offer instant Support Ticket handoff to Accounting!
    const saleTag = lrsalesid ? ` (Sale #${lrsalesid})` : ""
    const targetDesc = clientName
      ? `client "${clientName}"${developerName ? ` — ${developerName}` : ""}${saleTag}`
      : `"${message}"`

    return NextResponse.json({
      found: false,
      suggestTicket: true,
      suggestedSale: {
        lrsalesid,
        clientName: clientName || "",
        developerName: developerName || "",
        subject: clientName
          ? `Commission Follow-Up: ${clientName}${developerName ? ` (${developerName})` : ""}${saleTag}`
          : `Commission Follow-Up: ${message.slice(0, 80)}`,
        initialMessage:
          clientName
            ? `Hi Accounting, I would like to follow up on the commission status for ${targetDesc}.`
            : message || `Hi Accounting, I would like to follow up on my commission status.`,
      },
      reply: `Hmm, I checked all Commission Reports, Vouchers, and Releases under your account, and I couldn't find an accounting status yet for ${targetDesc}.\n\nThis usually means the developer remittance hasn't been logged yet or it's still pending encoding. Click "Notify Accounting" below to open a follow-up ticket thread so you can chat directly with Accounting!`,
      matches: [],
    })
  } catch (err: any) {
    console.error("Agent assistant chat error:", err)
    return NextResponse.json(
      { error: err?.message || "Failed to check commission status" },
      { status: 500 }
    )
  }
}
