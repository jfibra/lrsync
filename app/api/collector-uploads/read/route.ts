import { NextRequest, NextResponse, after } from "next/server"
import type { SupabaseClient } from "@supabase/supabase-js"
import { z } from "zod"
import { getUserClientFromRequest } from "@/lib/supabase/user-client-from-request"
import { formatS3Url } from "@/utils/s3-url"
import { countAiAttempt, failedTryUpdate, readingSaveStatuses, writeReaderColumns } from "@/lib/reader-review"
import {
  COLLECTOR_UPLOAD_FILES_TABLE,
  COLLECTOR_UPLOADS_SQL_SCRIPT,
  buildCollectorReadPrompt,
  collectorReadingToColumns,
  normalizeCollectorReading,
  parseModelJson,
  type CollectorReadResponse,
} from "@/lib/collector-uploads"

// Collector Uploads: reads ONE uploaded collector file with Perplexity Vision, sorts it into a
// category (Sales Invoice, Check Voucher, Check, Deposit Slip, BIR 2307, Other) and saves what it
// found on the collector_upload_files row.
//
// Called by the Collector app right after each upload (cross-origin, `Authorization: Bearer
// <supabase access token>`), and by Cheque Verification > Collector Uploads for "Read again".
//
//   POST { fileId, images?, pdfText?, force? }
//   - images: base64 JPEGs of the file (max 6). Required for PDFs (render the first pages).
//     For photos it may be left out: the server then downloads the stored photo itself.
//   - force: read again even when the file was already read.
//
// The save runs as the signed-in user, so RLS decides who may read which file (collectors: their own
// files that are not grouped yet; accounting: all). `after()` keeps the function alive until the
// reading is saved, even if the phone loses the connection.
//
// Cross-origin callers: set COLLECTOR_APP_ORIGINS (comma-separated, e.g. https://collector.example.com)
// to allow only those sites. When it is not set, any site may call (the bearer token is still required).

export const maxDuration = 60

const AI_TIMEOUT_MS = 50_000
const MAX_IMAGE_BASE64_CHARS = 3_400_000
const ALLOWED_FILE_HOST_SUFFIXES = [".amazonaws.com", ".cloudfront.net", "leuteriorealty.com"]

const requestSchema = z.object({
  fileId: z.string().uuid(),
  images: z.array(z.string().min(50).max(3_500_000)).min(1).max(6).optional(),
  pdfText: z.string().max(20_000).nullable().optional(),
  force: z.boolean().optional(),
})

interface FileRow {
  id: string
  file_url: string
  file_kind: "image" | "pdf"
  file_name: string
  page_count: number | null
  status: string
  category_source: string | null
  doc_category: string | null
  developer_name: string | null
  is_deleted: boolean
}

function corsHeaders(request: NextRequest): Record<string, string> {
  const headers: Record<string, string> = {
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  }
  const origin = request.headers.get("origin")
  if (!origin) return headers
  const allowed = (process.env.COLLECTOR_APP_ORIGINS || "")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean)
  if (allowed.length === 0 || allowed.includes(origin)) headers["Access-Control-Allow-Origin"] = origin
  return headers
}

function reply(request: NextRequest, body: CollectorReadResponse, status = 200) {
  return NextResponse.json(body, { status, headers: corsHeaders(request) })
}

export async function OPTIONS(request: NextRequest) {
  return new NextResponse(null, { status: 204, headers: corsHeaders(request) })
}

function isAllowedFileUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== "https:") return false
    const publicBase = (process.env.S3_PUBLIC_URL || "").trim()
    if (publicBase) {
      try {
        if (parsed.hostname === new URL(publicBase).hostname) return true
      } catch {
        // ignore a malformed env value
      }
    }
    return ALLOWED_FILE_HOST_SUFFIXES.some((suffix) => parsed.hostname === suffix.replace(/^\./, "") || parsed.hostname.endsWith(suffix))
  } catch {
    return false
  }
}

async function downloadStoredImage(fileUrl: string): Promise<{ base64: string; error: null } | { base64: null; error: string }> {
  if (!isAllowedFileUrl(formatS3Url(fileUrl))) return { base64: null, error: "The stored file is not on the company file storage." }
  try {
    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), 15_000)
    let res: Response
    try {
      res = await fetch(formatS3Url(fileUrl), { cache: "no-store", signal: controller.signal })
    } finally {
      clearTimeout(timeoutId)
    }
    if (!res.ok) return { base64: null, error: `Could not download the stored photo (HTTP ${res.status}).` }
    const base64 = Buffer.from(await res.arrayBuffer()).toString("base64")
    if (base64.length > MAX_IMAGE_BASE64_CHARS) {
      return { base64: null, error: "The photo is too large to read. Upload a smaller copy (max about 2.5 MB) or send the images." }
    }
    return { base64, error: null }
  } catch (error: any) {
    return { base64: null, error: error?.name === "AbortError" ? "Downloading the stored photo timed out." : "Could not download the stored photo." }
  }
}

async function readWithAi(row: FileRow, images: string[], pdfText: string | null): Promise<CollectorReadResponse> {
  try {
    const apiKey = (process.env.PERPLEXITY_API_KEY || "").trim()
    const model = (process.env.PERPLEXITY_VISION_MODEL || "sonar-pro").trim()
    if (!apiKey) return { ok: false, error: "AI key is not configured (PERPLEXITY_API_KEY)." }

    const prompt = buildCollectorReadPrompt({
      fileName: row.file_name,
      fileKind: row.file_kind,
      pageCount: Math.max(1, row.page_count || 1),
      imageCount: images.length,
      pdfText,
      developerName: row.developer_name,
    })
    const imageContents = images.map((b64) => ({
      type: "image_url",
      image_url: { url: `data:image/jpeg;base64,${b64.replace(/^data:[^;]+;base64,/, "").trim()}` },
    }))

    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), AI_TIMEOUT_MS)
    let aiRes: Response
    try {
      aiRes = await fetch("https://api.perplexity.ai/chat/completions", {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model,
          temperature: 0.1,
          max_tokens: 5000,
          messages: [{ role: "user", content: [{ type: "text", text: prompt }, ...imageContents] }],
        }),
        signal: controller.signal,
      })
    } finally {
      clearTimeout(timeoutId)
    }

    if (!aiRes.ok) {
      const errText = await aiRes.text().catch(() => "")
      console.error("Perplexity Vision (collector upload) error:", aiRes.status, errText.slice(0, 300))
      return { ok: false, error: `AI request failed (HTTP ${aiRes.status}).` }
    }

    const completion = await aiRes.json().catch(() => null)
    const content: string = completion?.choices?.[0]?.message?.content || ""
    const extracted = parseModelJson(content)
    if (!extracted) return { ok: false, error: "AI did not return a readable result. Try Read again.", fileProblem: true }

    const reading = normalizeCollectorReading(extracted)
    if (!reading.raw_text && pdfText?.trim()) reading.raw_text = pdfText.trim().slice(0, 12000)
    return { ok: true, reading, model }
  } catch (error: any) {
    const timedOut = error?.name === "AbortError"
    console.error("Collector upload read error:", timedOut ? "Timeout" : error)
    return {
      ok: false,
      error: timedOut ? "AI reading timed out. Try Read again." : "Unexpected error while reading the file.",
      fileProblem: timedOut,
    }
  }
}

async function saveResult(
  db: SupabaseClient,
  row: FileRow,
  result: CollectorReadResponse,
  attempts: number | null
): Promise<CollectorReadResponse> {
  try {
    if (result.ok && result.reading) {
      const unreadable = Boolean(result.reading.unreadable_reason)
      const keepCategory = row.category_source === "manual" || row.category_source === "collector"
      const columns = collectorReadingToColumns(result.reading, result.model ?? null, keepCategory)
      const saved = await writeReaderColumns(db, COLLECTOR_UPLOAD_FILES_TABLE, row.id, columns, readingSaveStatuses(unreadable))
      if (!saved.ok) console.error("Collector upload reading save failed:", saved.error)
      return {
        ...result,
        saved: saved.ok && (saved.rows > 0 || unreadable),
        status: unreadable ? "unreadable" : "completed",
        category: keepCategory ? ((row.doc_category as CollectorReadResponse["category"]) ?? null) : (columns.doc_category as CollectorReadResponse["category"]),
      }
    }
    const failure = failedTryUpdate(result.error || "AI reading failed", attempts, Boolean(result.fileProblem))
    const saved = await writeReaderColumns(db, COLLECTOR_UPLOAD_FILES_TABLE, row.id, failure.columns, failure.onlyStatuses)
    return { ...result, saved: saved.ok, status: failure.columns.status as CollectorReadResponse["status"] }
  } catch (err) {
    console.error("Collector upload reading save error:", err)
    return { ...result, saved: false }
  }
}

async function runReading(db: SupabaseClient, row: FileRow, images: string[], pdfText: string | null): Promise<CollectorReadResponse> {
  const attempts = await countAiAttempt(db, COLLECTOR_UPLOAD_FILES_TABLE, row.id)
  const result = await readWithAi(row, images, pdfText)
  return saveResult(db, row, result, attempts)
}

export async function POST(request: NextRequest) {
  try {
    const db = await getUserClientFromRequest(request)
    if (!db) return reply(request, { ok: false, error: "Unauthorized" }, 401)

    const parsed = requestSchema.safeParse(await request.json().catch(() => null))
    if (!parsed.success) return reply(request, { ok: false, error: "Invalid request payload" }, 400)
    const { fileId, images: sentImages, pdfText, force } = parsed.data

    const { data, error } = await db
      .from(COLLECTOR_UPLOAD_FILES_TABLE)
      .select("id, file_url, file_kind, file_name, page_count, status, category_source, doc_category, developer_name, is_deleted")
      .eq("id", fileId)
      .maybeSingle()
    if (error) {
      const missing = error.code === "42P01" || error.code === "PGRST205" || /does not exist|schema cache/i.test(error.message || "")
      return reply(
        request,
        { ok: false, error: missing ? `Collector Uploads is not set up yet: run ${COLLECTOR_UPLOADS_SQL_SCRIPT}.` : error.message },
        missing ? 503 : 500
      )
    }
    const row = data as FileRow | null
    if (!row || row.is_deleted) return reply(request, { ok: false, error: "File not found" }, 404)
    if (row.status === "completed" && !force) {
      return reply(request, {
        ok: true,
        alreadyRead: true,
        status: "completed",
        category: (row.doc_category as CollectorReadResponse["category"]) ?? null,
      })
    }

    let images = sentImages
    if (!images) {
      if (row.file_kind === "pdf") {
        return reply(request, { ok: false, error: "For a PDF, send `images`: the first pages rendered as JPEG." }, 400)
      }
      const downloaded = await downloadStoredImage(row.file_url)
      if (downloaded.base64 === null) {
        const failure = failedTryUpdate(downloaded.error || "Could not download the stored photo.", null, false)
        await writeReaderColumns(db, COLLECTOR_UPLOAD_FILES_TABLE, row.id, failure.columns, failure.onlyStatuses)
        return reply(request, { ok: false, error: downloaded.error, saved: true, status: "failed" })
      }
      images = [downloaded.base64 as string]
    }

    const job = runReading(db, row, images, pdfText ?? null)
    // Keep the function alive until the reading is saved, even if the caller disconnects.
    after(() => job.then(() => undefined, () => undefined))
    return reply(request, await job)
  } catch (error) {
    console.error("Collector upload read route error:", error)
    return reply(request, { ok: false, error: "Unexpected error while reading the file." })
  }
}
