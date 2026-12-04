import { NextRequest, NextResponse } from "next/server"
import { getAgentSession } from "@/lib/lrapp-agent-session"
import { resolveCommissionFollowUp } from "@/lib/commission-status-resolver"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

function parseSaleDate(raw?: string | null): Date | null {
  if (!raw) return null
  const d = new Date(String(raw).trim())
  return Number.isNaN(d.getTime()) ? null : d
}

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
    const reservationDate = body?.reservationDate ? String(body.reservationDate) : null
    const dateAdded = body?.dateAdded ? String(body.dateAdded) : null
    const isCancelled = Boolean(body?.isCancelled)
    const validationCode = body?.validationCode ? String(body.validationCode).toLowerCase().trim() : ""
    const validationLabel = body?.validationLabel ? String(body.validationLabel).trim() : ""
    const lrStatus = body?.lrStatus ? String(body.lrStatus).trim() : ""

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

    // No LRSync accounting record found — tailor Penny's reply based on sale status, validation, and age!
    const saleTag = lrsalesid ? ` (Sale #${lrsalesid})` : ""
    const targetDesc = clientName
      ? `client "${clientName}"${developerName ? ` — ${developerName}` : ""}${saleTag}`
      : `"${message}"`

    const saleDate = parseSaleDate(reservationDate) || parseSaleDate(dateAdded)
    const ageDays = saleDate ? Math.floor((Date.now() - saleDate.getTime()) / (1000 * 60 * 60 * 24)) : null
    const formattedDate = saleDate
      ? saleDate.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })
      : null

    const valLower = `${validationCode} ${validationLabel}`.toLowerCase()
    const isUnvalidatedOrInvalid =
      Boolean(valLower.trim()) &&
      (valLower.includes("invalid") ||
        valLower.includes("unvalid") ||
        valLower.includes("not valid") ||
        valLower.includes("unconfirm") ||
        valLower.includes("pending") ||
        valLower.includes("unverified"))
    const isValidated =
      Boolean(valLower.trim()) &&
      !isUnvalidatedOrInvalid &&
      (valLower.includes("valid") || valLower.includes("confirm") || valLower.includes("approved"))

    const lrStatusLower = lrStatus.toLowerCase()
    const isCancelledSale = isCancelled || lrStatusLower.includes("cancel")

    let reply = ""
    let suggestTicket = true

    if (isCancelledSale) {
      // Rule 3a: Cancelled sale -> contact LR Secretary in the area
      reply = `This sale for ${targetDesc} is currently marked as **Cancelled** in LR.\n\nPlease contact the **LR Secretary in your area** to verify or update the sale status first before Accounting can process any commission. If you believe this was cancelled in error and still need Accounting assistance, you may also click "Notify Accounting" below.`
    } else if (isUnvalidatedOrInvalid) {
      // Rule 3b: Unvalidated / invalid sale -> contact LR Secretary in the area
      reply = `This sale for ${targetDesc} is currently **not yet validated** (${validationLabel || "Unvalidated"}) in LR.\n\nPlease contact the **LR Secretary in your area** to have this sale validated and verified first — once validated, Accounting can include it for commission processing. If you still need to reach Accounting, you can open a ticket below.`
    } else if (ageDays !== null && ageDays >= 730) {
      // Rule 1: Sale is 2+ years old -> explain historical records aren't in the new system yet
      reply = `I checked our accounting system for ${targetDesc}${formattedDate ? ` (dated ${formattedDate})` : ""}, and no record came up yet.\n\nSince this sale is already **over 2 years old**, most historical sales records from 2+ years ago are not encoded in our new accounting system yet. If you still have an unclaimed balance or need Accounting to check archived records, click "Notify Accounting" below to open a follow-up thread!`
    } else if (ageDays !== null && ageDays <= 60) {
      // Rule 2: Recently added / validated sale
      reply = `Good news — your sale for ${targetDesc}${formattedDate ? ` (dated ${formattedDate})` : ""} was **just recently ${isValidated ? "validated" : "recorded"}**!\n\nIt hasn't appeared in a Commission Report yet because it is still in the queue for developer remittance and accounting processing. Feel free to check back soon, or click "Notify Accounting" below if you have questions or supporting documents to share.`
    } else {
      // Default: Validated sale (< 2 years old), no LRSync record yet
      reply = `Hmm, I checked all Commission Reports, Vouchers, and Releases under your account, and I couldn't find an accounting status yet for ${targetDesc}.\n\nThis usually means the developer remittance hasn't been logged yet or it's still pending encoding. Click "Notify Accounting" below to open a follow-up ticket thread so you can chat directly with Accounting!`
    }

    return NextResponse.json({
      found: false,
      suggestTicket,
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
      reply,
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
