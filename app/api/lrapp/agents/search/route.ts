import { NextRequest, NextResponse } from "next/server"
import { createClient } from "@supabase/supabase-js"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const LRAPP_BASE_URL = "https://leuteriorealty.com/api/lrapp"
const tokenCache = new Map<string, string>()

export interface EmailContactSuggestion {
  id: string
  name: string
  email: string
  memberid?: number | string | null
  team?: string | null
  teamRole?: string | null
  subteam?: string | null
  status?: string | null
  photoUrl?: string | null
  source: "lrapp" | "staff"
  role?: string | null
}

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
    console.error("LRAPP agent search login error:", err)
    return null
  }
}

async function getLrappToken(
  candidateEmails: string[],
  password: string,
  staticToken: string,
  forceRefresh = false
): Promise<{ token: string; emailKey: string | null } | null> {
  if (password && candidateEmails.length > 0) {
    for (const email of candidateEmails) {
      const key = email.toLowerCase()
      if (!forceRefresh && tokenCache.has(key)) {
        return { token: tokenCache.get(key)!, emailKey: key }
      }
      tokenCache.delete(key)
      const token = await loginToLrapp(email, password)
      if (token) return { token, emailKey: key }
    }
  }
  if (staticToken) {
    return { token: staticToken, emailKey: null }
  }
  return null
}

async function callUpstreamAgentSearch(
  params: URLSearchParams,
  token: string
): Promise<Response> {
  return fetch(`${LRAPP_BASE_URL}/agents/search?${params.toString()}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    },
    cache: "no-store",
  })
}

function normalizeLrappAgents(raw: any): EmailContactSuggestion[] {
  const list = Array.isArray(raw?.agents)
    ? raw.agents
    : Array.isArray(raw?.data)
      ? raw.data
      : []

  const results: EmailContactSuggestion[] = []
  for (const a of list) {
    const email = String(a?.email || "").trim()
    if (!email || !email.includes("@")) continue
    const name =
      String(
        a?.name ||
          [a?.first_name, a?.middle_name, a?.last_name].filter(Boolean).join(" ") ||
          email
      ).trim()
    const teamName =
      typeof a?.team === "string" ? a.team : a?.team?.name || null
    const teamRole =
      typeof a?.team === "object" && a?.team ? a.team.role || null : null
    const subteamName =
      typeof a?.subteam === "string" ? a.subteam : a?.subteam?.name || null

    results.push({
      id: `lrapp-${a?.memberid ?? email.toLowerCase()}`,
      name,
      email,
      memberid: a?.memberid ?? null,
      team: teamName,
      teamRole,
      subteam: subteamName,
      status: a?.status || null,
      photoUrl: a?.photo_url || a?.photo || null,
      source: "lrapp",
    })
  }
  return results
}

async function searchInternalStaff(q: string): Promise<EmailContactSuggestion[]> {
  try {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL
    const key =
      process.env.SUPABASE_SERVICE_ROLE_KEY ||
      process.env.NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY ||
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
    if (!url || !key) return []

    const sb = createClient(url, key, { auth: { persistSession: false } })
    const safeQ = q.replace(/[%_,()]/g, " ").trim()
    if (!safeQ) return []

    const { data, error } = await sb
      .from("user_profiles")
      .select("id, full_name, email, role, assigned_area")
      .or(`full_name.ilike.%${safeQ}%,email.ilike.%${safeQ}%`)
      .limit(10)

    if (error || !data) return []

    return data
      .filter((u: any) => u?.email && String(u.email).includes("@"))
      .map((u: any) => ({
        id: `staff-${u.id || u.email}`,
        name: String(u.full_name || u.email).trim(),
        email: String(u.email).trim(),
        team: u.assigned_area ? `Staff • ${u.assigned_area}` : "Internal Staff",
        role: u.role || null,
        status: "active",
        source: "staff" as const,
      }))
  } catch (err) {
    console.warn("Internal staff search warning:", err)
    return []
  }
}

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url)
    const q = (searchParams.get("q") || "").trim()
    const team = (searchParams.get("team") || "").trim()
    const userEmail = (searchParams.get("userEmail") || "").trim()
    const perPage = Math.min(50, Math.max(5, Number(searchParams.get("per_page") || 20)))

    if (q.length < 2 && team.length < 2) {
      return NextResponse.json({ contacts: [], message: "Enter at least 2 characters to search." })
    }

    const staticToken = (process.env.LRAPP_API_TOKEN || "").trim()
    const password = (process.env.LRAPP_LOGIN_PASSWORD || "").trim()
    const fallbackEmail = (process.env.LRAPP_LOGIN_EMAIL || "").trim()

    const candidateEmails = Array.from(
      new Set([userEmail, fallbackEmail].filter(Boolean).map((e) => e.toLowerCase()))
    )

    // Run internal staff search in parallel with LRAPP search
    const staffPromise = q.length >= 2 ? searchInternalStaff(q) : Promise.resolve([])

    const lrappResults: EmailContactSuggestion[] = []
    let tokenInfo = await getLrappToken(candidateEmails, password, staticToken, false)

    const runLrappQueries = async (token: string): Promise<{ unauthorized: boolean; items: EmailContactSuggestion[] }> => {
      const queries: URLSearchParams[] = []

      if (team.length >= 2) {
        const p = new URLSearchParams({ team, per_page: String(perPage) })
        if (q.length >= 2) p.set("name", q)
        queries.push(p)
      } else if (q.length >= 2) {
        // 1. General q search (matches name, email, memberid)
        queries.push(new URLSearchParams({ q, per_page: String(perPage) }))

        // 2. Also search by team name in parallel when query doesn't look like an email or pure memberid
        if (!q.includes("@") && !/^\d+$/.test(q)) {
          queries.push(new URLSearchParams({ team: q, per_page: "15" }))
        }
      }

      const responses = await Promise.all(
        queries.map((p) => callUpstreamAgentSearch(p, token).catch(() => null))
      )

      if (responses.some((r) => r && r.status === 401)) {
        return { unauthorized: true, items: [] }
      }

      const collected: EmailContactSuggestion[] = []
      for (const res of responses) {
        if (res && res.ok) {
          const json = await res.json().catch(() => null)
          if (json) collected.push(...normalizeLrappAgents(json))
        }
      }
      return { unauthorized: false, items: collected }
    }

    if (tokenInfo) {
      let attempt = await runLrappQueries(tokenInfo.token)
      if (attempt.unauthorized) {
        tokenInfo = await getLrappToken(candidateEmails, password, staticToken, true)
        if (tokenInfo) {
          attempt = await runLrappQueries(tokenInfo.token)
        }
      }
      lrappResults.push(...attempt.items)
    }

    const staffResults = await staffPromise

    // Deduplicate by lowercase email (keep richer metadata; prefer team leaders & staff)
    const byEmail = new Map<string, EmailContactSuggestion>()
    for (const item of [...staffResults, ...lrappResults]) {
      const key = item.email.toLowerCase()
      const existing = byEmail.get(key)
      if (!existing) {
        byEmail.set(key, item)
      } else if (existing.source === "lrapp" && !existing.team && item.team) {
        byEmail.set(key, item)
      }
    }

    // Sort: staff first if exact/name match, then active LRAPP leaders, then active agents, then A-Z
    const contacts = Array.from(byEmail.values()).sort((a, b) => {
      const score = (c: EmailContactSuggestion) => {
        if (c.source === "staff") return 0
        const isLeader = String(c.teamRole || "").toLowerCase().includes("leader")
        const isActive = String(c.status || "").toLowerCase() === "active"
        if (isActive && isLeader) return 1
        if (isActive) return 2
        return 3
      }
      const diff = score(a) - score(b)
      if (diff !== 0) return diff
      return a.name.localeCompare(b.name)
    })

    return NextResponse.json({
      contacts: contacts.slice(0, 35),
      total: contacts.length,
    })
  } catch (err: any) {
    console.error("LRAPP agent search route error:", err)
    return NextResponse.json(
      { error: err?.message || "Failed to search contacts", contacts: [] },
      { status: 500 }
    )
  }
}
