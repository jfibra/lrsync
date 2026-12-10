import { NextRequest, NextResponse } from "next/server"
import { getAuthenticatedRequestUser, getSupabaseAdmin } from "@/lib/smtp-mailer"
import { lrappAdminGet } from "@/lib/lrapp-admin"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/**
 * Split commission records from LR App (Admin endpoints), for the Split Commissions page.
 *
 * GET ?status=&id=&sale_id=&user_id=&agentid=&buyer=&date_field=&date_from=&date_to=&page=&per_page=
 *   Uses LR App's search endpoint when any filter besides status is given, otherwise the list.
 * GET ?mode=counts → number of records per status.
 */

const STAFF_ROLES = ["super_admin", "admin", "secretary"]
const SPLIT_STATUSES = ["Forwarded", "Filed", "Not updated"] as const
const INT_PARAMS = ["id", "sale_id", "user_id", "agentid"] as const
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

let countsCache: { at: number; body: any } | null = null

async function requireStaff(request: NextRequest): Promise<NextResponse | null> {
  const authUser = await getAuthenticatedRequestUser(request)
  if (!authUser) return NextResponse.json({ success: false, message: "Please sign in again." }, { status: 401 })
  const { data: profile } = await getSupabaseAdmin()
    .from("user_profiles")
    .select("role, status")
    .eq("auth_user_id", authUser.id)
    .maybeSingle()
  if (!profile || !STAFF_ROLES.includes(String(profile.role)) || String(profile.status) !== "active") {
    return NextResponse.json({ success: false, message: "You do not have access to split commissions." }, { status: 403 })
  }
  return null
}

function normalizeStatus(value: string): string | null {
  const v = value.trim().toLowerCase()
  return SPLIT_STATUSES.find((s) => s.toLowerCase() === v) || null
}

async function statusCounts() {
  if (countsCache && Date.now() - countsCache.at < 60_000) return countsCache.body
  const one = (path: string, params: Record<string, string>) =>
    lrappAdminGet(path, new URLSearchParams({ ...params, per_page: "1" }))
  const [all, ...byStatus] = await Promise.all([
    one("/admin/split-commissions", {}),
    ...SPLIT_STATUSES.map((s) => one("/admin/split-commissions/search", { status: s })),
  ])
  if (all.status !== 200) return null
  const body = {
    success: true,
    total: all.body?.pagination?.total ?? 0,
    counts: Object.fromEntries(
      SPLIT_STATUSES.map((s, i) => [s, byStatus[i].status === 200 ? byStatus[i].body?.pagination?.total ?? 0 : null])
    ),
  }
  countsCache = { at: Date.now(), body }
  return body
}

export async function GET(request: NextRequest) {
  try {
    const denied = await requireStaff(request)
    if (denied) return denied

    const sp = request.nextUrl.searchParams

    if (sp.get("mode") === "counts") {
      const body = await statusCounts()
      return body
        ? NextResponse.json(body)
        : NextResponse.json({ success: false, message: "Could not load the totals from LR App." }, { status: 502 })
    }

    const params = new URLSearchParams()
    let isSearch = false

    for (const key of INT_PARAMS) {
      const raw = (sp.get(key) || "").trim()
      if (!raw) continue
      if (!/^\d{1,12}$/.test(raw)) {
        return NextResponse.json({ success: false, message: `"${key}" must be a number.` }, { status: 422 })
      }
      params.set(key, raw)
      isSearch = true
    }

    const buyer = (sp.get("buyer") || "").trim().slice(0, 100)
    if (buyer) {
      params.set("buyer", buyer)
      isSearch = true
    }

    for (const key of ["date_from", "date_to"] as const) {
      const raw = (sp.get(key) || "").trim()
      if (!raw) continue
      if (!DATE_RE.test(raw)) {
        return NextResponse.json({ success: false, message: `"${key}" must be a date (YYYY-MM-DD).` }, { status: 422 })
      }
      params.set(key, raw)
      isSearch = true
    }
    if (params.has("date_from") || params.has("date_to")) {
      params.set("date_field", sp.get("date_field") === "updated_at" ? "updated_at" : "created_at")
    }

    const statusRaw = (sp.get("status") || "").trim()
    if (statusRaw && statusRaw !== "all") {
      const status = normalizeStatus(statusRaw)
      if (!status) {
        return NextResponse.json(
          { success: false, message: `"status" must be one of: ${SPLIT_STATUSES.join(", ")}.` },
          { status: 422 }
        )
      }
      params.set("status", status)
    }

    const page = Math.max(1, Math.min(100000, Number(sp.get("page")) || 1))
    const perPage = Math.max(10, Math.min(50, Number(sp.get("per_page")) || 25))
    params.set("page", String(page))
    params.set("per_page", String(perPage))

    const upstream = await lrappAdminGet(
      isSearch ? "/admin/split-commissions/search" : "/admin/split-commissions",
      params
    )
    if (upstream.status !== 200) {
      return NextResponse.json(
        {
          success: false,
          message: upstream.body?.message || `LR App returned an error (${upstream.status}).`,
        },
        { status: upstream.status === 422 ? 422 : 502 }
      )
    }

    return NextResponse.json({
      success: true,
      records: Array.isArray(upstream.body?.records) ? upstream.body.records : [],
      pagination: upstream.body?.pagination || { current_page: page, per_page: perPage, total: 0, last_page: 1 },
      filters: upstream.body?.filters || null,
    })
  } catch (error: any) {
    console.error("GET /api/lrapp/split-commissions error:", error)
    return NextResponse.json(
      { success: false, message: error?.message || "Failed to load split commissions." },
      { status: 500 }
    )
  }
}
