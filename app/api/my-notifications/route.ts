import { NextRequest, NextResponse } from "next/server"
import { getAuthenticatedRequestUser, getSupabaseAdmin } from "@/lib/smtp-mailer"
import { EXPENSE_APPROVAL_NOTICE_ACTION } from "@/lib/expense-approval-notice"

export const dynamic = "force-dynamic"

/** Notification actions that are addressed to one person through meta.recipient_uuid. */
const ADDRESSED_ACTIONS = [EXPENSE_APPROVAL_NOTICE_ACTION]

/**
 * Notifications addressed to the signed-in user (for the header bell). Read on the server so every
 * role gets their own notices, whatever the notifications table's row-level security allows.
 */
export async function GET(request: NextRequest) {
  try {
    const authUser = await getAuthenticatedRequestUser(request)
    if (!authUser) return NextResponse.json({ error: "Please sign in again." }, { status: 401 })

    const { data, error } = await getSupabaseAdmin()
      .from("notifications")
      .select("id, action, description, user_name, created_at, meta")
      .in("action", ADDRESSED_ACTIONS)
      .eq("meta->>recipient_uuid", authUser.id)
      .order("id", { ascending: false })
      .limit(20)
    if (error) throw error

    return NextResponse.json({ notifications: data || [] })
  } catch (error: any) {
    console.error("GET /api/my-notifications error:", error)
    return NextResponse.json({ error: error?.message || "Failed to load notifications." }, { status: 500 })
  }
}
