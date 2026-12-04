import { NextRequest, NextResponse } from "next/server"
import { createClient } from "@supabase/supabase-js"
import { getAgentSession } from "@/lib/lrapp-agent-session"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

function getAdminClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key =
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  if (!url || !key) throw new Error("Missing Supabase configuration")
  return createClient(url, key, { auth: { persistSession: false } })
}

async function getAuthenticatedStaffProfile(request: NextRequest) {
  const authHeader = request.headers.get("authorization") || ""
  const token = authHeader.toLowerCase().startsWith("bearer ")
    ? authHeader.slice(7).trim()
    : ""
  if (!token) return null

  const sb = getAdminClient()
  const { data: userRes, error: userErr } = await sb.auth.getUser(token)
  if (userErr || !userRes?.user) return null

  const { data: profile } = await sb
    .from("user_profiles")
    .select("id, auth_user_id, full_name, email, role, assigned_area")
    .or(`auth_user_id.eq.${userRes.user.id},id.eq.${userRes.user.id}`)
    .maybeSingle()

  if (!profile) return null
  const role = String(profile.role || "").toLowerCase()
  if (!["super_admin", "admin", "secretary", "accounting"].includes(role)) return null
  return profile
}

function generateTicketNumber(): string {
  const now = new Date()
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, "0")
  const d = String(now.getDate()).padStart(2, "0")
  const rand = Math.floor(1000 + Math.random() * 9000)
  return `CF-${y}${m}${d}-${rand}`
}

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url)
    const scope = searchParams.get("scope") || "agent"
    const statusFilter = searchParams.get("status") || "all"
    const sb = getAdminClient()

    if (scope === "accounting") {
      const staff = await getAuthenticatedStaffProfile(request)
      if (!staff) {
        return NextResponse.json({ error: "Unauthorized staff access" }, { status: 401 })
      }

      let query = sb
        .from("commission_support_tickets")
        .select("*")
        .order("updated_at", { ascending: false })
        .limit(200)

      if (statusFilter && statusFilter !== "all") {
        query = query.eq("status", statusFilter)
      }

      const { data, error } = await query
      if (error) {
        if (error.message?.includes("commission_support_tickets")) {
          return NextResponse.json({
            tickets: [],
            migrationRequired: true,
            error: "Please run scripts/41-create-commission-support-tickets.sql in Supabase SQL Editor.",
          })
        }
        throw error
      }
      return NextResponse.json({ tickets: data || [] })
    }

    // Default: Agent scope (strictly scoped to signed-in LR agent)
    const session = await getAgentSession()
    if (!session) {
      return NextResponse.json({ error: "Unauthorized. Please sign in with your LR account." }, { status: 401 })
    }

    let query = sb
      .from("commission_support_tickets")
      .select("*")
      .order("updated_at", { ascending: false })
      .limit(100)

    if (session.memberid) {
      query = query.or(
        `agent_memberid.eq.${session.memberid},agent_email.ilike.${session.email}`
      )
    } else {
      query = query.ilike("agent_email", session.email)
    }

    const { data, error } = await query
    if (error) {
      if (error.message?.includes("commission_support_tickets")) {
        return NextResponse.json({ tickets: [], migrationRequired: true })
      }
      throw error
    }

    return NextResponse.json({ tickets: data || [] })
  } catch (err: any) {
    console.error("Tickets GET error:", err)
    return NextResponse.json(
      { error: err?.message || "Failed to load tickets", tickets: [] },
      { status: 500 }
    )
  }
}

export async function POST(request: NextRequest) {
  try {
    const session = await getAgentSession()
    if (!session) {
      return NextResponse.json({ error: "Unauthorized. Please sign in with your LR account." }, { status: 401 })
    }

    const body = await request.json().catch(() => ({}))
    const subject = String(body?.subject || "").trim() || "Commission Follow-Up Inquiry"
    const message = String(body?.message || "").trim()
    const clientName = body?.clientName ? String(body.clientName).trim() : null
    const developerName = body?.developerName ? String(body.developerName).trim() : null
    const lrsalesid = body?.lrsalesid ? String(body.lrsalesid).trim() : null
    const reservationDate = body?.reservationDate ? String(body.reservationDate).trim() : null
    const saleAmount = body?.saleAmount != null && body.saleAmount !== "" ? Number(body.saleAmount) : null

    if (!message) {
      return NextResponse.json(
        { error: "Please enter a message for Accounting." },
        { status: 400 }
      )
    }

    const sb = getAdminClient()
    const ticketNumber = generateTicketNumber()
    const nowIso = new Date().toISOString()

    const { data: ticket, error: ticketErr } = await sb
      .from("commission_support_tickets")
      .insert({
        ticket_number: ticketNumber,
        agent_memberid: session.memberid,
        agent_name: session.name,
        agent_email: session.email,
        agent_photo_url: session.photoUrl,
        lrsalesid,
        client_name: clientName,
        developer_name: developerName,
        reservation_date: reservationDate,
        sale_amount: Number.isFinite(saleAmount) ? saleAmount : null,
        subject,
        status: "open",
        priority: "normal",
        last_message_preview: message.slice(0, 180),
        last_sender_role: "agent",
        unread_by_accounting: true,
        unread_by_agent: false,
        created_at: nowIso,
        updated_at: nowIso,
      })
      .select()
      .single()

    if (ticketErr) {
      if (ticketErr.message?.includes("commission_support_tickets")) {
        return NextResponse.json(
          {
            error:
              "Support tickets table is not created yet. Please run scripts/41-create-commission-support-tickets.sql in Supabase SQL Editor.",
          },
          { status: 500 }
        )
      }
      throw ticketErr
    }

    const { data: firstMsg, error: msgErr } = await sb
      .from("commission_support_messages")
      .insert({
        ticket_id: ticket.id,
        sender_role: "agent",
        sender_name: session.name,
        sender_email: session.email,
        message,
        created_at: nowIso,
      })
      .select()
      .single()

    if (msgErr) throw msgErr

    // Notify Accounting in LRSync notifications table
    await sb
      .from("notifications")
      .insert({
        action: "commission_support_ticket_created",
        description: `New Commission Follow-Up Ticket ${ticketNumber} from ${session.name}: ${subject}`,
        user_email: session.email,
        user_name: session.name,
        meta: JSON.stringify({
          ticket_id: ticket.id,
          ticket_number: ticketNumber,
          agent_memberid: session.memberid,
          agent_name: session.name,
          client_name: clientName,
          developer_name: developerName,
          lrsalesid,
        }),
      })
      .then(() => {})
      .catch(() => {})

    return NextResponse.json({
      ticket,
      initialMessage: firstMsg,
    })
  } catch (err: any) {
    console.error("Tickets POST error:", err)
    return NextResponse.json(
      { error: err?.message || "Failed to create support ticket" },
      { status: 500 }
    )
  }
}
