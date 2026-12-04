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
    .select("id, auth_user_id, full_name, email, role")
    .or(`auth_user_id.eq.${userRes.user.id},id.eq.${userRes.user.id}`)
    .maybeSingle()

  if (!profile) return null
  const role = String(profile.role || "").toLowerCase()
  if (!["super_admin", "admin", "secretary", "accounting"].includes(role)) return null
  return profile
}

function agentOwnsTicket(session: { memberid: string | null; email: string }, ticket: any): boolean {
  if (session.memberid && ticket.agent_memberid && String(ticket.agent_memberid) === String(session.memberid)) {
    return true
  }
  return String(ticket.agent_email || "").toLowerCase() === String(session.email || "").toLowerCase()
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id: ticketId } = await context.params
    const sb = getAdminClient()

    const { data: ticket, error: tErr } = await sb
      .from("commission_support_tickets")
      .select("*")
      .eq("id", ticketId)
      .single()

    if (tErr || !ticket) {
      return NextResponse.json({ error: "Ticket not found" }, { status: 404 })
    }

    const staff = await getAuthenticatedStaffProfile(request)
    const agentSession = staff ? null : await getAgentSession()

    if (!staff && (!agentSession || !agentOwnsTicket(agentSession, ticket))) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const { data: messages, error: mErr } = await sb
      .from("commission_support_messages")
      .select("*")
      .eq("ticket_id", ticketId)
      .order("created_at", { ascending: true })

    if (mErr) throw mErr

    // Clear unread flag for the viewer
    if (staff && ticket.unread_by_accounting) {
      await sb
        .from("commission_support_tickets")
        .update({ unread_by_accounting: false })
        .eq("id", ticketId)
    } else if (agentSession && ticket.unread_by_agent) {
      await sb
        .from("commission_support_tickets")
        .update({ unread_by_agent: false })
        .eq("id", ticketId)
    }

    return NextResponse.json({
      ticket,
      messages: messages || [],
    })
  } catch (err: any) {
    console.error("Ticket messages GET error:", err)
    return NextResponse.json({ error: err?.message || "Failed to load thread" }, { status: 500 })
  }
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id: ticketId } = await context.params
    const body = await request.json().catch(() => ({}))
    const message = String(body?.message || "").trim()

    if (!message) {
      return NextResponse.json({ error: "Message cannot be empty." }, { status: 400 })
    }

    const sb = getAdminClient()
    const { data: ticket, error: tErr } = await sb
      .from("commission_support_tickets")
      .select("*")
      .eq("id", ticketId)
      .single()

    if (tErr || !ticket) {
      return NextResponse.json({ error: "Ticket not found" }, { status: 404 })
    }

    const staff = await getAuthenticatedStaffProfile(request)
    const agentSession = staff ? null : await getAgentSession()

    if (!staff && (!agentSession || !agentOwnsTicket(agentSession, ticket))) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const senderRole = staff ? "accounting" : "agent"
    const senderName = staff
      ? staff.full_name || staff.email || "Accounting"
      : agentSession!.name
    const senderEmail = staff ? staff.email : agentSession!.email
    const nowIso = new Date().toISOString()

    const { data: createdMsg, error: msgErr } = await sb
      .from("commission_support_messages")
      .insert({
        ticket_id: ticketId,
        sender_role: senderRole,
        sender_name: senderName,
        sender_email: senderEmail,
        message,
        created_at: nowIso,
      })
      .select()
      .single()

    if (msgErr) throw msgErr

    const nextStatus =
      senderRole === "accounting"
        ? ticket.status === "open"
          ? "in_progress"
          : ticket.status
        : ticket.status === "waiting_agent" || ticket.status === "resolved"
          ? "open"
          : ticket.status

    const { data: updatedTicket, error: updErr } = await sb
      .from("commission_support_tickets")
      .update({
        status: nextStatus,
        last_message_preview: message.slice(0, 180),
        last_sender_role: senderRole,
        unread_by_accounting: senderRole === "agent",
        unread_by_agent: senderRole === "accounting",
        updated_at: nowIso,
      })
      .eq("id", ticketId)
      .select()
      .single()

    if (updErr) throw updErr

    return NextResponse.json({
      message: createdMsg,
      ticket: updatedTicket,
    })
  } catch (err: any) {
    console.error("Ticket message POST error:", err)
    return NextResponse.json({ error: err?.message || "Failed to send reply" }, { status: 500 })
  }
}

export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id: ticketId } = await context.params
    const staff = await getAuthenticatedStaffProfile(request)
    if (!staff) {
      return NextResponse.json({ error: "Unauthorized staff access" }, { status: 401 })
    }

    const body = await request.json().catch(() => ({}))
    const status = String(body?.status || "").trim()
    const allowed = ["open", "in_progress", "waiting_agent", "resolved", "closed"]
    if (!allowed.includes(status)) {
      return NextResponse.json({ error: "Invalid status value" }, { status: 400 })
    }

    const sb = getAdminClient()
    const nowIso = new Date().toISOString()
    const patchPayload: Record<string, any> = {
      status,
      updated_at: nowIso,
    }
    if (status === "resolved" || status === "closed") {
      patchPayload.resolved_by = staff.full_name || staff.email || "Accounting"
      patchPayload.resolved_at = nowIso
    }

    const { data: updatedTicket, error } = await sb
      .from("commission_support_tickets")
      .update(patchPayload)
      .eq("id", ticketId)
      .select()
      .single()

    if (error) throw error

    return NextResponse.json({ ticket: updatedTicket })
  } catch (err: any) {
    console.error("Ticket PATCH error:", err)
    return NextResponse.json({ error: err?.message || "Failed to update ticket" }, { status: 500 })
  }
}
