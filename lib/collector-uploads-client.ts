"use client"

import { supabase } from "@/lib/supabase/client"
import { buildAiInputFromStoredFile } from "@/lib/attachment-reader"
import type { CollectorReadResponse, CollectorUploadFile } from "@/lib/collector-uploads"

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
