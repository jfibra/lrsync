import { NextRequest, NextResponse } from "next/server"

const LRAPP_BASE_URL = "https://leuteriorealty.com/api/lrapp"

// In-memory per-email Sanctum token cache (auto-refreshes on 401)
const tokenCache = new Map<string, string>()

async function loginToLrapp(email: string, password: string): Promise<string | null> {
  try {
    const body = new URLSearchParams({ email, password })
    const res = await fetch(`${LRAPP_BASE_URL}/login`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: body.toString(),
      cache: "no-store",
    })

    if (!res.ok) return null
    const data = await res.json().catch(() => ({}))
    const token = typeof data?.token === "string" ? data.token : null
    if (token) {
      tokenCache.set(email.toLowerCase(), token)
    }
    return token
  } catch (err) {
    console.error("LRAPP teams login error:", err)
    return null
  }
}

async function getTokenForEmail(
  email: string,
  password: string,
  forceRefresh = false
): Promise<string | null> {
  const key = email.toLowerCase()
  if (!forceRefresh && tokenCache.has(key)) {
    return tokenCache.get(key) || null
  }
  tokenCache.delete(key)
  return loginToLrapp(email, password)
}

async function fetchTeamsWithToken(q: string, token: string) {
  const upstreamUrl = q
    ? `${LRAPP_BASE_URL}/teams?q=${encodeURIComponent(q)}`
    : `${LRAPP_BASE_URL}/teams`
  return fetch(upstreamUrl, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    },
    cache: "no-store",
  })
}

function normalizeTeamsPayload(raw: any) {
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(raw?.teams)
      ? raw.teams
      : Array.isArray(raw?.data)
        ? raw.data
        : []

  return list.map((t: any, idx: number) => {
    const rawLeaders = Array.isArray(t?.leaders)
      ? t.leaders
      : t?.leader
        ? [t.leader]
        : []

    const leaders = rawLeaders
      .filter((l: any) => l && (l.name || l.full_name || l.email))
      .map((l: any) => ({
        id: l.id ?? null,
        name: String(l.name || l.full_name || "").trim(),
        email: String(l.email || "").trim(),
        photo: l.photo || l.avatar || null,
      }))

    return {
      id: t?.id ?? idx + 1,
      name: String(t?.name || "").trim(),
      logo: t?.logo || null,
      url: t?.url || t?.public_url || t?.link || null,
      year_established: t?.year_established ?? t?.established ?? null,
      members_count: t?.members_count ?? t?.member_count ?? null,
      subteams_count: t?.subteams_count ?? t?.sub_teams_count ?? t?.subteam_count ?? null,
      leaders,
    }
  })
}

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url)
    const q = (searchParams.get("q") || "").trim()
    const userEmail = (searchParams.get("userEmail") || "").trim()

    const staticToken = (process.env.LRAPP_API_TOKEN || "").trim()
    const password = (process.env.LRAPP_LOGIN_PASSWORD || "").trim()
    const fallbackEmail = (process.env.LRAPP_LOGIN_EMAIL || "").trim()

    const candidateEmails = Array.from(
      new Set([userEmail, fallbackEmail].filter(Boolean).map((e) => e.toLowerCase()))
    )

    // 1. Try per-user Sanctum login (with fallback email)
    if (password && candidateEmails.length > 0) {
      for (const email of candidateEmails) {
        let token = await getTokenForEmail(email, password, false)
        if (!token) continue

        let res = await fetchTeamsWithToken(q, token)

        if (res.status === 401) {
          token = await getTokenForEmail(email, password, true)
          if (!token) continue
          res = await fetchTeamsWithToken(q, token)
        }

        if (res.ok) {
          const data = await res.json().catch(() => ({}))
          return NextResponse.json(
            { success: true, teams: normalizeTeamsPayload(data) },
            { status: 200 }
          )
        }
      }
    }

    // 2. Fallback to static LRAPP_API_TOKEN if configured
    if (staticToken) {
      const res = await fetchTeamsWithToken(q, staticToken)
      const data = await res.json().catch(() => ({}))
      if (res.ok) {
        return NextResponse.json(
          { success: true, teams: normalizeTeamsPayload(data) },
          { status: 200 }
        )
      }
      return NextResponse.json(
        {
          success: false,
          message: data?.message || `Upstream teams fetch failed (${res.status})`,
          teams: [],
        },
        { status: res.status }
      )
    }

    return NextResponse.json(
      {
        success: false,
        configured: false,
        message:
          "Could not authenticate with LR API. Set LRAPP_LOGIN_PASSWORD (and optional LRAPP_LOGIN_EMAIL) in environment variables.",
        teams: [],
      },
      { status: 200 }
    )
  } catch (error: any) {
    console.error("Error proxying LRAPP teams:", error)
    return NextResponse.json(
      { success: false, message: error?.message || "Failed to load teams", teams: [] },
      { status: 500 }
    )
  }
}
