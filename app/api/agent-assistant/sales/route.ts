import { NextRequest, NextResponse } from "next/server"
import { fetchExternalLrAgentSales, getAgentSession } from "@/lib/lrapp-agent-session"
import { getAgentSalesOverview } from "@/lib/commission-status-resolver"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(request: NextRequest) {
  try {
    const session = await getAgentSession()
    if (!session) {
      return NextResponse.json(
        { error: "Unauthorized. Please sign in with your LR account." },
        { status: 401 }
      )
    }

    const { searchParams } = new URL(request.url)
    const page = Math.max(1, Number(searchParams.get("page") || 1))

    const lrSales = await fetchExternalLrAgentSales(session, page)
    // Only include unmatched LRSync-only records on page 1 to avoid duplicates across pages
    const sales = await getAgentSalesOverview(session, lrSales.records, page === 1)

    return NextResponse.json({
      sales,
      pagination: lrSales.pagination,
      totals: lrSales.totals,
      externalApiConnected: true,
      agent: {
        memberid: session.memberid,
        name: session.name,
        email: session.email,
      },
    })
  } catch (err: any) {
    console.error("Agent assistant sales fetch error:", err)
    return NextResponse.json(
      { error: err?.message || "Failed to load your sales" },
      { status: 500 }
    )
  }
}
