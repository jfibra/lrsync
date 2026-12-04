import { NextRequest, NextResponse } from "next/server"
import {
  AGENT_SESSION_MAX_AGE_SECONDS,
  LRAPP_LOGIN_WITH_SALES_URL,
  attachAgentSessionCookie,
  clearAgentSessionCookie,
  getAgentSession,
  normalizeLrSalesPayload,
  type LrAgentSession,
} from "@/lib/lrapp-agent-session"
import { getAgentSalesOverview } from "@/lib/commission-status-resolver"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET() {
  const session = await getAgentSession()
  if (!session) {
    return NextResponse.json({ authenticated: false, user: null })
  }
  return NextResponse.json({
    authenticated: true,
    user: {
      memberid: session.memberid,
      userId: session.userId,
      name: session.name,
      email: session.email,
      photoUrl: session.photoUrl,
      role: session.role,
    },
    expiresAt: session.exp,
  })
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json().catch(() => ({}))
    const email = String(body?.email || "").trim()
    const password = String(body?.password || "")
    const page = Math.max(1, Number(body?.page || 1))

    if (!email || !password) {
      return NextResponse.json(
        { error: "Please enter both your LR email and password." },
        { status: 400 }
      )
    }

    const upstream = await fetch(LRAPP_LOGIN_WITH_SALES_URL, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ email, password, page }),
      cache: "no-store",
    })

    const data = await upstream.json().catch(() => ({}))

    if (!upstream.ok || !data?.token) {
      const status = upstream.status === 403 ? 403 : upstream.status === 422 ? 422 : 401
      return NextResponse.json(
        {
          error:
            data?.message ||
            data?.error ||
            "Invalid LR account credentials. Please check your email and password.",
        },
        { status }
      )
    }

    const u = data.user || data.member || {}
    const now = Date.now()
    const session: LrAgentSession = {
      memberid: u.memberid != null ? String(u.memberid) : null,
      userId: u.id ?? null,
      name: String(u.name || u.full_name || email.split("@")[0]).replace(/\s+/g, " ").trim(),
      email: String(u.email || email).trim().toLowerCase(),
      photoUrl: u.photo_url || u.photo || null,
      role: u.role || u.membertype || "AGENT",
      lrToken: String(data.token),
      iat: now,
      exp: now + AGENT_SESSION_MAX_AGE_SECONDS * 1000,
    }

    // Normalize & enrich initial page of LR sales with LRSync accounting statuses right away!
    const normalized = normalizeLrSalesPayload(data.sales)
    const initialSales = await getAgentSalesOverview(session, normalized.records, true)

    const res = NextResponse.json({
      authenticated: true,
      user: {
        memberid: session.memberid,
        userId: session.userId,
        name: session.name,
        email: session.email,
        photoUrl: session.photoUrl,
        role: session.role,
      },
      initialSales,
      pagination: normalized.pagination,
      totals: normalized.totals,
      expiresAt: session.exp,
    })

    attachAgentSessionCookie(res, session)
    return res
  } catch (err: any) {
    console.error("Agent assistant LR login-with-sales error:", err)
    return NextResponse.json(
      { error: "Unable to connect to Leuterio Realty login right now. Please try again." },
      { status: 500 }
    )
  }
}

export async function DELETE() {
  const res = NextResponse.json({ authenticated: false, loggedOut: true })
  clearAgentSessionCookie(res)
  return res
}
