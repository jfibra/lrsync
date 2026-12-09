import { NextRequest, NextResponse, after } from "next/server"
import { z } from "zod"
import { getUserClientFromRequest } from "@/lib/supabase/user-client-from-request"
import { ATTACHMENT_READINGS_TABLE } from "@/lib/attachment-reading"
import { findLrSaleForReading, saleMatchToColumns, type SaleMatchResponse } from "@/lib/attachment-sale-match"

// Attachments Reader: links one reading to an agent's LR sale (agent name + LR sales ID)
// using its AI-read buyer name, unit, developer and TCP, and saves the link on the record.
// Manual confirmations are kept unless `force` is sent ("Find sale again").

export const maxDuration = 45

const requestSchema = z.object({
  recordId: z.string().uuid(),
  force: z.boolean().optional(),
})

function isMissingColumnError(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false
  return error.code === "PGRST204" || error.code === "42703" || /column .* does not exist|could not find the '.*' column/i.test(error.message || "")
}

async function matchRecord(db: any, recordId: string, force: boolean): Promise<SaleMatchResponse> {
  const { data: row, error } = await db
    .from(ATTACHMENT_READINGS_TABLE)
    .select("id, buyer_name, developer_name, property_details, tcp, broker_share, sale_match_method")
    .eq("id", recordId)
    .maybeSingle()
  if (error) {
    if (isMissingColumnError(error)) return { ok: false, migrationMissing: true, error: "Sale-link columns are not set up yet." }
    return { ok: false, error: error.message }
  }
  if (!row) return { ok: false, error: "Attachment not found." }
  if (row.sale_match_method === "manual" && !force) return { ok: true, skipped: true }

  const match = await findLrSaleForReading({
    buyer_name: row.buyer_name,
    developer_name: row.developer_name,
    property_details: row.property_details,
    tcp: row.tcp !== null ? Number(row.tcp) : null,
    broker_share: row.broker_share !== null ? Number(row.broker_share) : null,
  })

  const { error: saveError } = await db
    .from(ATTACHMENT_READINGS_TABLE)
    .update(saleMatchToColumns(match, "auto"))
    .eq("id", recordId)
  if (saveError) {
    if (isMissingColumnError(saveError)) return { ok: false, migrationMissing: true, error: "Sale-link columns are not set up yet." }
    return { ok: false, error: saveError.message, match }
  }
  return { ok: true, match }
}

export async function POST(request: NextRequest) {
  try {
    const db = await getUserClientFromRequest(request)
    if (!db) return NextResponse.json({ ok: false, error: "Unauthorized" } satisfies SaleMatchResponse, { status: 401 })

    const parsed = requestSchema.safeParse(await request.json().catch(() => null))
    if (!parsed.success) {
      return NextResponse.json({ ok: false, error: "Invalid request payload" } satisfies SaleMatchResponse, { status: 400 })
    }

    const job = matchRecord(db, parsed.data.recordId, Boolean(parsed.data.force))
    // Finish saving even if the browser disconnects
    after(() => job.then(() => undefined, () => undefined))
    return NextResponse.json(await job)
  } catch (error: any) {
    console.error("Attachment sale match error:", error)
    return NextResponse.json({ ok: false, error: "Unexpected error while matching the sale." } satisfies SaleMatchResponse)
  }
}
