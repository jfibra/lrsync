"use client"

import { supabase } from "@/lib/supabase/client"
import { buildAiInputFromStoredFile } from "@/lib/attachment-reader"
import { logNotification } from "@/utils/logNotification"
import type { CollectorTransaction } from "@/types/collector"
import {
  COLLECTOR_UPLOAD_FILES_TABLE,
  buildMergePayload,
  buildNewRecordPayload,
  getCategoryInfo,
  type CollectorReadResponse,
  type CollectorUploadFile,
  type GroupActor,
  type GroupDeveloper,
  type GroupDraft,
} from "@/lib/collector-uploads"

/**
 * Reads (or re-reads) one collector file with AI from this browser. The page images are prepared
 * here (PDF pages rendered, photos reduced); if the stored file cannot be downloaded in the browser,
 * a photo is sent by id only and the server downloads it. The server saves the result itself.
 */
export async function readCollectorUpload(
  file: Pick<CollectorUploadFile, "id" | "file_url" | "file_kind" | "file_name">,
  force = true
): Promise<CollectorReadResponse> {
  let images: string[] | undefined
  let pdfText: string | null = null
  try {
    const input = await buildAiInputFromStoredFile(file.file_url, file.file_kind, file.file_name)
    if (input.images.length > 0) {
      images = input.images
      pdfText = input.text
    }
  } catch (err) {
    if (file.file_kind === "pdf") {
      return { ok: false, error: err instanceof Error ? err.message : "Could not open the stored PDF" }
    }
    // a photo: let the server download it
  }

  const {
    data: { session },
  } = await supabase.auth.getSession()
  try {
    const res = await fetch("/api/collector-uploads/read", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {}),
      },
      body: JSON.stringify({ fileId: file.id, images, pdfText, force }),
    })
    const data = (await res.json().catch(() => null)) as CollectorReadResponse | null
    return data || { ok: false, error: `AI reading failed (HTTP ${res.status})` }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "AI reading failed" }
  }
}

export interface GroupLogUser {
  email: string
  name: string
  uuid: string
}

export interface GroupIntoRecordInput {
  files: CollectorUploadFile[]
  draft: GroupDraft
  actor: GroupActor
  developer: { developer_tin_id: string | null; developer_name: string | null }
  /** new: create a record · existing: add the files to `recordId` */
  mode: "new" | "existing"
  recordId?: string
  logAs: GroupLogUser
  /** made by Auto Sort (noted in the activity log) */
  auto?: boolean
}

export type GroupIntoRecordResult =
  | { ok: true; record: CollectorTransaction; linked: number }
  | { ok: false; error: string }

/**
 * Saves a group of pending collector files as ONE Cheque Verification record (new, or added to an open one),
 * then links the files to it. As the signed-in staff user (RLS applies).
 */
export async function groupFilesIntoRecord(input: GroupIntoRecordInput): Promise<GroupIntoRecordResult> {
  const { files, draft, actor, developer, mode, logAs } = input
  if (files.length === 0) return { ok: false, error: "No files to group." }
  const unsorted = files.filter((f) => !getCategoryInfo(f.doc_category)?.txColumn)
  if (unsorted.length > 0) {
    return { ok: false, error: `Choose what ${unsorted.length === 1 ? "this file is" : "these files are"} first: ${unsorted.map((f) => f.file_name).join(", ")}` }
  }
  if (mode === "existing" && !input.recordId) return { ok: false, error: "Choose the record to add these files to." }

  const ids = files.map((f) => f.id)
  const nowIso = new Date().toISOString()
  try {
    // Someone else may have grouped one of these files in the meantime
    const { data: fresh, error: freshErr } = await supabase.from(COLLECTOR_UPLOAD_FILES_TABLE).select("id, group_id, is_deleted").in("id", ids)
    if (freshErr) throw freshErr
    const taken = (fresh || []).filter((f: any) => f.group_id || f.is_deleted)
    if (taken.length > 0 || (fresh || []).length < ids.length) {
      return { ok: false, error: "Some of these files were just grouped or removed by someone else. Refresh and try again." }
    }

    let record: CollectorTransaction
    if (mode === "new") {
      const dev: GroupDeveloper = {
        developer_tin_id: developer.developer_tin_id,
        developer_name: developer.developer_name,
        developer_tin: null,
        developer_substreet_street_brgy: null,
        developer_district_city_zip: null,
      }
      if (developer.developer_tin_id) {
        const { data: listing } = await supabase
          .from("taxpayer_listings")
          .select("tin, registered_name, substreet_street_brgy, district_city_zip")
          .eq("id", developer.developer_tin_id)
          .maybeSingle()
        if (listing) {
          dev.developer_name = (listing as any).registered_name || dev.developer_name
          dev.developer_tin = (listing as any).tin || null
          dev.developer_substreet_street_brgy = (listing as any).substreet_street_brgy || null
          dev.developer_district_city_zip = (listing as any).district_city_zip || null
        }
      }
      const payload = buildNewRecordPayload({ draft, files, developer: dev, actor, nowIso })
      const { data, error } = await supabase.from("collector_transactions").insert([payload]).select("*").single()
      if (error) throw error
      record = data as CollectorTransaction
    } else {
      const { data: current, error: curErr } = await supabase.from("collector_transactions").select("*").eq("id", input.recordId!).single()
      if (curErr) throw curErr
      const tx = current as CollectorTransaction
      if (tx.workflow_status === "converted_to_sale" || tx.is_deleted) {
        return { ok: false, error: "That record was converted to a sale or deleted. Choose another one." }
      }
      const payload = buildMergePayload({ record: tx, draft, files, actor, nowIso })
      const { data, error } = await supabase.from("collector_transactions").update(payload).eq("id", tx.id).select("*").single()
      if (error) throw error
      record = data as CollectorTransaction
    }

    const { data: linked, error: linkErr } = await supabase
      .from(COLLECTOR_UPLOAD_FILES_TABLE)
      .update({ group_id: record.id, grouped_at: nowIso, grouped_by_uuid: actor.uuid || null, grouped_by_name: actor.name })
      .in("id", ids)
      .is("group_id", null)
      .select("id")
    if (linkErr) throw linkErr

    logNotification(supabase, {
      action: mode === "new" ? "collector_uploads_grouped" : "collector_uploads_added_to_record",
      description: `${mode === "new" ? "Grouped" : "Added"} ${ids.length} collector upload(s) ${mode === "new" ? "into a new" : "to a"} Cheque Verification record for ${record.developer_name || "developer"}${record.cheque_number ? ` (Check #${record.cheque_number})` : ""}${input.auto ? " (Auto Sort)" : ""}`,
      meta: JSON.stringify({
        collector_transaction_id: record.id,
        file_ids: ids,
        auto_sort: Boolean(input.auto),
        workflow_status: record.workflow_status,
        commission_amount: record.commission_amount,
        cheque_amount: record.cheque_amount,
        deposit_amount: record.deposit_amount,
      }),
      user_agent: typeof window !== "undefined" ? window.navigator.userAgent : "server",
      user_email: logAs.email,
      user_name: logAs.name,
      user_uuid: logAs.uuid,
    }).catch(() => {})

    return { ok: true, record, linked: (linked || []).length }
  } catch (err: any) {
    console.error("Group collector uploads failed:", err)
    return { ok: false, error: err?.message || "Could not group the files" }
  }
}
