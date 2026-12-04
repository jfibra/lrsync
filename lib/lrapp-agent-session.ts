import crypto from "crypto"
import { cookies } from "next/headers"
import { NextResponse } from "next/server"

export const AGENT_SESSION_COOKIE = "lrsync_lr_agent_session"
export const AGENT_SESSION_MAX_AGE_SECONDS = 60 * 60 * 2 // 2 hours server-side hard cap

export const LRAPP_LOGIN_WITH_SALES_URL =
  (process.env.LRAPP_LOGIN_WITH_SALES_URL || "").trim() ||
  "https://leuteriorealty.com/api/lrapp/login-with-sales"

export const LRAPP_SALES_URL =
  (process.env.LRAPP_AGENT_SALES_URL || "").trim() ||
  "https://leuteriorealty.com/api/lrapp/sales"

export interface LrAgentSession {
  memberid: string | null
  userId: number | string | null
  name: string
  email: string
  photoUrl: string | null
  role: string | null
  lrToken: string
  iat: number
  exp: number
}

export interface ExternalLrSale {
  lrsalesid: string
  client: string
  developer: string
  project?: string | null
  reservation_date?: string | null
  date_added?: string | null
  unit_num?: string | null
  tcp?: number | null
  commission?: number | null
  status?: string | null
  is_cancelled?: boolean
  validation_code?: string | null
  validation_label?: string | null
  remarks?: string | null
  pot_url?: string | null
  source: "lrapp"
}

export interface LrSalesPagination {
  current_page: number
  per_page: number
  total: number
  last_page: number
}

function getSigningSecret(): string {
  return (
    process.env.AGENT_SESSION_SECRET ||
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY ||
    process.env.LRAPP_LOGIN_PASSWORD ||
    "lrsync-agent-session-fallback-secret"
  )
}

function signPayload(encoded: string): string {
  return crypto
    .createHmac("sha256", getSigningSecret())
    .update(encoded)
    .digest("base64url")
}

export function encodeAgentSession(session: LrAgentSession): string {
  const encoded = Buffer.from(JSON.stringify(session), "utf8").toString("base64url")
  const sig = signPayload(encoded)
  return `${encoded}.${sig}`
}

export function decodeAgentSession(token: string | undefined | null): LrAgentSession | null {
  if (!token || !token.includes(".")) return null
  const [encoded, sig] = token.split(".")
  if (!encoded || !sig) return null

  const expected = signPayload(encoded)
  try {
    const a = Buffer.from(sig, "utf8")
    const b = Buffer.from(expected, "utf8")
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null
  } catch {
    return null
  }

  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as LrAgentSession
    if (!parsed || !parsed.email || !parsed.exp) return null
    if (Date.now() > parsed.exp) return null
    return parsed
  } catch {
    return null
  }
}

export async function getAgentSession(): Promise<LrAgentSession | null> {
  const cookieStore = await cookies()
  const raw = cookieStore.get(AGENT_SESSION_COOKIE)?.value
  return decodeAgentSession(raw)
}

export function attachAgentSessionCookie(res: NextResponse, session: LrAgentSession): void {
  res.cookies.set(AGENT_SESSION_COOKIE, encodeAgentSession(session), {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: AGENT_SESSION_MAX_AGE_SECONDS,
  })
}

export function clearAgentSessionCookie(res: NextResponse): void {
  res.cookies.set(AGENT_SESSION_COOKIE, "", {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 0,
  })
}

export function isRentalOrBrokerageDeveloper(developer?: string | null): boolean {
  const d = String(developer || "").trim().toLowerCase()
  if (!d) return false
  return d === "rental" || /\brental\b/.test(d) || d.includes("brokerage")
}

export function normalizeLrSalesPayload(rawSales: any): {
  records: ExternalLrSale[]
  pagination: LrSalesPagination
  totals: any
} {
  const list = Array.isArray(rawSales?.records)
    ? rawSales.records
    : Array.isArray(rawSales?.data)
      ? rawSales.data
      : Array.isArray(rawSales)
        ? rawSales
        : []

  const records: ExternalLrSale[] = list
    .filter((r: any) => {
      if (!r || !(r.id || r.lrsalesid || r.client_name || r.client)) return false
      const dev = String(r.developer || r.developer_name || "").trim()
      return !isRentalOrBrokerageDeveloper(dev)
    })
    .map((r: any) => ({
      lrsalesid: String(r.id ?? r.lrsalesid ?? ""),
      client: String(r.client_name || r.client || r.clientfamilyname || "Unknown Client")
        .replace(/\s+/g, " ")
        .trim(),
      developer: String(r.developer || r.developer_name || "Unknown Developer")
        .replace(/\s+/g, " ")
        .trim(),
      project: r.project || r.projectname || null,
      reservation_date: r.reservation_date || r.reservationdate || r.date_added || null,
      date_added: r.date_added || r.dateadded || null,
      unit_num: r.unit_number || r.unitnum || null,
      tcp:
        r.total_contract_price != null
          ? Number(r.total_contract_price)
          : r.tcprice != null
            ? Number(r.tcprice)
            : null,
      commission: r.commission != null ? Number(r.commission) : null,
      status: r.status || null,
      is_cancelled: Boolean(r.is_cancelled),
      validation_code: r.validation?.code || null,
      validation_label: r.validation?.label || null,
      remarks: r.remarks || null,
      pot_url: r.pot_url || null,
      source: "lrapp" as const,
    }))

  const p = rawSales?.pagination || {}
  const pagination: LrSalesPagination = {
    current_page: Number(p.current_page) || 1,
    per_page: Number(p.per_page) || 30,
    total: Number(p.total) || records.length,
    last_page: Number(p.last_page) || 1,
  }

  return {
    records,
    pagination,
    totals: rawSales?.totals || null,
  }
}

export async function fetchExternalLrAgentSales(
  session: LrAgentSession,
  page = 1
): Promise<{
  records: ExternalLrSale[]
  pagination: LrSalesPagination
  totals: any
}> {
  if (!session.lrToken) {
    return {
      records: [],
      pagination: { current_page: 1, per_page: 30, total: 0, last_page: 1 },
      totals: null,
    }
  }

  try {
    const sep = LRAPP_SALES_URL.includes("?") ? "&" : "?"
    const res = await fetch(`${LRAPP_SALES_URL}${sep}page=${page}`, {
      headers: {
        Authorization: `Bearer ${session.lrToken}`,
        Accept: "application/json",
      },
      cache: "no-store",
    })
    if (!res.ok) {
      return {
        records: [],
        pagination: { current_page: page, per_page: 30, total: 0, last_page: page },
        totals: null,
      }
    }
    const data = await res.json().catch(() => null)
    const salesObj = data?.sales ?? data
    return normalizeLrSalesPayload(salesObj)
  } catch (err) {
    console.warn("LRAPP /api/lrapp/sales fetch warning:", err)
    return {
      records: [],
      pagination: { current_page: page, per_page: 30, total: 0, last_page: page },
      totals: null,
    }
  }
}
