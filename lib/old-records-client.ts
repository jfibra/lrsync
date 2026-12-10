"use client"

import { supabase } from "@/lib/supabase/client"
import type { ReaderFileKind } from "@/lib/attachment-reader"
import type { OldRecordAnalyzeResponse, OldRecordKind, OldRecordReading } from "@/lib/old-records"

export class OldRecordReadError extends Error {
  /** true when the server already stored this failure on the record */
  savedByServer: boolean
  constructor(message: string, savedByServer: boolean) {
    super(message)
    this.savedByServer = savedByServer
  }
}

/**
 * Reads one Old Received / Old Releases file with AI. Pass `recordId` so the server saves the
 * result itself (stored even if this tab closes mid-request).
 */
export async function readOldRecordWithAi(
  kind: OldRecordKind,
  input: {
    recordId?: string
    fileName: string
    fileKind: ReaderFileKind
    pageCount: number
    images: string[]
    pdfText: string | null
  }
): Promise<{ reading: OldRecordReading; model: string | null; saved: boolean }> {
  if (input.images.length === 0) throw new OldRecordReadError("Nothing readable in this file", false)
  const {
    data: { session },
  } = await supabase.auth.getSession()
  const res = await fetch("/api/old-records/analyze", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {}),
    },
    body: JSON.stringify({
      kind,
      recordId: input.recordId,
      fileName: input.fileName,
      fileKind: input.fileKind,
      pageCount: Math.max(1, input.pageCount),
      images: input.images,
      pdfText: input.pdfText,
    }),
  })
  const data = (await res.json().catch(() => null)) as OldRecordAnalyzeResponse | null
  if (!res.ok || !data?.ok || !data.reading) {
    throw new OldRecordReadError(data?.error || `AI reading failed (HTTP ${res.status})`, Boolean(data?.saved))
  }
  return { reading: data.reading, model: data.model || null, saved: Boolean(data.saved) }
}
