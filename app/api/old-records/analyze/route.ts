import { NextRequest, NextResponse, after } from "next/server"
import type { SupabaseClient } from "@supabase/supabase-js"
import { z } from "zod"
import { getUserClientFromRequest } from "@/lib/supabase/user-client-from-request"
import {
  buildOldRecordPrompt,
  getOldRecordConfig,
  normalizeOldRecordReading,
  oldReadingToColumns,
  type OldRecordAnalyzeResponse,
  type OldRecordKind,
} from "@/lib/old-records"
import { countAiAttempt, failedTryUpdate, readingSaveStatuses, writeReaderColumns } from "@/lib/reader-review"

// Old Received / Old Releases: reads ONE uploaded file (image, or the first pages of a PDF rendered
// as JPEG + its text layer) with Perplexity Vision and returns the structured reading.
//
// When `recordId` is sent, the SERVER saves the result to the kind's table (as the signed-in user,
// so RLS applies). `after()` keeps the function alive until that save is done, so a reading is
// stored once even if the browser tab is closed while the AI is still working.
//
// Each try is counted on the record (ai_attempts) before the AI is called. A file the AI says it
// cannot read, or that times out / gets no usable answer on repeated tries, is tagged "unreadable"
// so it is not read again automatically.

export const maxDuration = 60

const AI_TIMEOUT_MS = 52_000

const requestSchema = z.object({
  kind: z.enum(["received", "release"]),
  recordId: z.string().uuid().optional(),
  fileName: z.string().max(300).default("document"),
  fileKind: z.enum(["image", "pdf"]),
  pageCount: z.number().int().min(1).max(5000).default(1),
  images: z.array(z.string().min(50).max(3_500_000)).min(1).max(6),
  pdfText: z.string().max(20_000).nullable().optional(),
})

type ReadRequest = z.infer<typeof requestSchema>

/** Parses the model's JSON; if the long raw_text was cut off, keeps everything before it. */
function parseModelJson(content: string): Record<string, unknown> | null {
  const stripped = content.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim()
  const first = stripped.indexOf("{")
  if (first === -1) return null
  const last = stripped.lastIndexOf("}")
  if (last > first) {
    try {
      return JSON.parse(stripped.slice(first, last + 1))
    } catch {
      // fall through to the truncation repair below
    }
  }
  const rawTextAt = stripped.lastIndexOf('"raw_text"')
  if (rawTextAt > first) {
    const head = stripped.slice(first, rawTextAt).replace(/,\s*$/, "")
    try {
      return JSON.parse(`${head}}`)
    } catch {
      return null
    }
  }
  return null
}

async function readWithAi(input: ReadRequest): Promise<OldRecordAnalyzeResponse> {
  try {
    const { kind, fileName, fileKind, pageCount, images, pdfText } = input
    const apiKey = (process.env.PERPLEXITY_API_KEY || "").trim()
    const model = (process.env.PERPLEXITY_VISION_MODEL || "sonar-pro").trim()
    if (!apiKey) return { ok: false, error: "AI key is not configured (PERPLEXITY_API_KEY)." }

    const prompt = buildOldRecordPrompt(kind, fileName, fileKind, pageCount, images.length, pdfText ?? null)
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
          max_tokens: 6000,
          messages: [{ role: "user", content: [{ type: "text", text: prompt }, ...imageContents] }],
        }),
        signal: controller.signal,
      })
    } finally {
      clearTimeout(timeoutId)
    }

    if (!aiRes.ok) {
      const errText = await aiRes.text().catch(() => "")
      console.error(`Perplexity Vision (old ${kind}) error:`, aiRes.status, errText.slice(0, 300))
      return { ok: false, error: `AI request failed (HTTP ${aiRes.status}).` }
    }

    const completion = await aiRes.json().catch(() => null)
    const content: string = completion?.choices?.[0]?.message?.content || ""
    const extracted = parseModelJson(content)
    if (!extracted) return { ok: false, error: "AI did not return a readable result. Try Re-read.", fileProblem: true }

    const reading = normalizeOldRecordReading(kind, extracted)
    // No transcription from the AI: keep the PDF's own text so the record is still searchable
    if (!reading.raw_text && pdfText?.trim()) reading.raw_text = pdfText.trim().slice(0, 12000)

    return { ok: true, reading, model }
  } catch (error: any) {
    const timedOut = error?.name === "AbortError"
    console.error("Old records analyze error:", timedOut ? "Timeout" : error)
    return {
      ok: false,
      error: timedOut ? "AI reading timed out. Try Re-read." : "Unexpected error while reading the file.",
      fileProblem: timedOut,
    }
  }
}

/**
 * Saves the result on the record. A failure never overwrites a completed reading, and a new
 * "unreadable" answer never replaces one either.
 */
async function saveResult(
  db: SupabaseClient,
  kind: OldRecordKind,
  recordId: string,
  result: OldRecordAnalyzeResponse,
  attempts: number | null
): Promise<boolean> {
  const table = getOldRecordConfig(kind).table
  try {
    if (result.ok && result.reading) {
      const unreadable = Boolean(result.reading.unreadable_reason)
      const saved = await writeReaderColumns(
        db,
        table,
        recordId,
        oldReadingToColumns(kind, result.reading, result.model ?? null),
        readingSaveStatuses(unreadable)
      )
      if (!saved.ok) console.error(`Old ${kind} reading save failed:`, saved.error)
      return saved.ok && (saved.rows > 0 || unreadable)
    }
    const failure = failedTryUpdate(result.error || "AI reading failed", attempts, Boolean(result.fileProblem))
    const saved = await writeReaderColumns(db, table, recordId, failure.columns, failure.onlyStatuses)
    return saved.ok
  } catch (err) {
    console.error(`Old ${kind} reading save error:`, err)
    return false
  }
}

async function runReading(input: ReadRequest, db: SupabaseClient): Promise<OldRecordAnalyzeResponse> {
  const table = getOldRecordConfig(input.kind).table
  const attempts = input.recordId ? await countAiAttempt(db, table, input.recordId) : null
  const result = await readWithAi(input)
  if (input.recordId) result.saved = await saveResult(db, input.kind, input.recordId, result, attempts)
  return result
}

export async function POST(request: NextRequest) {
  try {
    const db = await getUserClientFromRequest(request)
    if (!db) {
      return NextResponse.json({ ok: false, error: "Unauthorized" } satisfies OldRecordAnalyzeResponse, { status: 401 })
    }

    const parsed = requestSchema.safeParse(await request.json().catch(() => null))
    if (!parsed.success) {
      return NextResponse.json({ ok: false, error: "Invalid request payload" } satisfies OldRecordAnalyzeResponse, {
        status: 400,
      })
    }

    const job = runReading(parsed.data, db)
    // Keep the function alive until the reading is saved, even if the browser disconnects.
    after(() => job.then(() => undefined, () => undefined))
    return NextResponse.json(await job)
  } catch (error) {
    console.error("Old records analyze route error:", error)
    return NextResponse.json({ ok: false, error: "Unexpected error while reading the file." } satisfies OldRecordAnalyzeResponse)
  }
}
