import { NextRequest, NextResponse } from "next/server"
import { createClient } from "@supabase/supabase-js"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const DEFAULT_LABELS = [
  { name: "Commission", color: "blue" },
  { name: "For Invoice", color: "amber" },
  { name: "BIR 2307", color: "purple" },
  { name: "Urgent", color: "rose" },
  { name: "Done", color: "emerald" },
]

function getAdminClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key =
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  if (!url || !key) throw new Error("Missing Supabase configuration")
  return createClient(url, key, { auth: { persistSession: false } })
}

async function getAuthenticatedUserId(request: NextRequest): Promise<string | null> {
  const authHeader = request.headers.get("authorization") || ""
  const token = authHeader.toLowerCase().startsWith("bearer ")
    ? authHeader.slice(7).trim()
    : ""
  if (!token) return null
  const sb = getAdminClient()
  const { data, error } = await sb.auth.getUser(token)
  if (error || !data?.user?.id) return null
  return data.user.id
}

export async function GET(request: NextRequest) {
  try {
    const userId = await getAuthenticatedUserId(request)
    if (!userId) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const sb = getAdminClient()
    let { data: labels, error: labelsErr } = await sb
      .from("webmail_labels")
      .select("*")
      .eq("user_uuid", userId)
      .order("created_at", { ascending: true })

    if (labelsErr) {
      if (labelsErr.message?.includes("webmail_labels")) {
        return NextResponse.json({
          labels: [],
          assignments: [],
          migrationRequired: true,
        })
      }
      throw labelsErr
    }

    // Seed starter accounting labels on first visit
    if (!labels || labels.length === 0) {
      const seedPayload = DEFAULT_LABELS.map((l) => ({
        user_uuid: userId,
        name: l.name,
        color: l.color,
      }))
      const { data: seeded } = await sb
        .from("webmail_labels")
        .insert(seedPayload)
        .select("*")
      labels = seeded || []
    }

    const { data: assignments, error: assignErr } = await sb
      .from("webmail_message_labels")
      .select("id, folder, uid, label_id")
      .eq("user_uuid", userId)

    if (assignErr) throw assignErr

    return NextResponse.json({
      labels: labels || [],
      assignments: assignments || [],
    })
  } catch (err: any) {
    console.error("Webmail labels GET error:", err)
    return NextResponse.json(
      { error: err?.message || "Failed to load labels", labels: [], assignments: [] },
      { status: 500 }
    )
  }
}

export async function POST(request: NextRequest) {
  try {
    const userId = await getAuthenticatedUserId(request)
    if (!userId) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const body = await request.json().catch(() => ({}))
    const action = String(body?.action || "")
    const sb = getAdminClient()

    if (action === "create_label") {
      const name = String(body?.name || "").trim()
      const color = String(body?.color || "blue").trim()
      if (!name) {
        return NextResponse.json({ error: "Label name is required" }, { status: 400 })
      }
      const { data, error } = await sb
        .from("webmail_labels")
        .insert({ user_uuid: userId, name: name.slice(0, 40), color })
        .select("*")
        .single()

      if (error) throw error
      return NextResponse.json({ label: data })
    }

    if (action === "toggle_message_label") {
      const folder = String(body?.folder || "").trim()
      const uid = Number(body?.uid)
      const labelId = String(body?.labelId || "").trim()
      if (!folder || !Number.isFinite(uid) || !labelId) {
        return NextResponse.json({ error: "Missing folder, uid, or labelId" }, { status: 400 })
      }

      const { data: existing } = await sb
        .from("webmail_message_labels")
        .select("id")
        .eq("user_uuid", userId)
        .eq("folder", folder)
        .eq("uid", uid)
        .eq("label_id", labelId)
        .maybeSingle()

      if (existing?.id) {
        const { error } = await sb
          .from("webmail_message_labels")
          .delete()
          .eq("id", existing.id)
        if (error) throw error
        return NextResponse.json({ added: false, folder, uid, labelId })
      } else {
        const { data, error } = await sb
          .from("webmail_message_labels")
          .insert({ user_uuid: userId, folder, uid, label_id: labelId })
          .select("id, folder, uid, label_id")
          .single()
        if (error) throw error
        return NextResponse.json({ added: true, assignment: data })
      }
    }

    return NextResponse.json({ error: "Unsupported action" }, { status: 400 })
  } catch (err: any) {
    console.error("Webmail labels POST error:", err)
    return NextResponse.json(
      { error: err?.message || "Failed to update labels" },
      { status: 500 }
    )
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const userId = await getAuthenticatedUserId(request)
    if (!userId) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const { searchParams } = new URL(request.url)
    const id = String(searchParams.get("id") || "").trim()
    if (!id) {
      return NextResponse.json({ error: "Missing label id" }, { status: 400 })
    }

    const sb = getAdminClient()
    const { error } = await sb
      .from("webmail_labels")
      .delete()
      .eq("id", id)
      .eq("user_uuid", userId)

    if (error) throw error
    return NextResponse.json({ deleted: true, id })
  } catch (err: any) {
    console.error("Webmail labels DELETE error:", err)
    return NextResponse.json({ error: err?.message || "Failed to delete label" }, { status: 500 })
  }
}
