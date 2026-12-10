import { NextRequest, NextResponse, after } from "next/server"
import type { SupabaseClient } from "@supabase/supabase-js"
import { z } from "zod"
import { getUserClientFromRequest } from "@/lib/supabase/user-client-from-request"
import {
  ATTACHMENT_READINGS_TABLE,
  readingToColumns,
  type AnalyzeAttachmentResponse,
  type AttachmentKeyField,
  type AttachmentReading,
} from "@/lib/attachment-reading"
import {
  countAiAttempt,
  failedTryUpdate,
  readingSaveStatuses,
  UNREADABLE_PROMPT_RULE,
  writeReaderColumns,
} from "@/lib/reader-review"

// Attachments Reader: reads ONE uploaded attachment (image, or up to the first few
// pages of a PDF rendered as JPEG + its text layer) with Perplexity Vision and
// returns a structured summary (buyer, developer, TCP, amount, broker share, ...).
//
// When `recordId` is sent, the SERVER saves the result to sales_attachment_readings
// (as the signed-in user, so RLS still applies). `after()` keeps the function alive
// until that save is done, so a reading is stored exactly once even if the browser
// tab is closed or refreshed while the AI is still working.
//
// Each try is counted on the record (ai_attempts) before the AI is called. A file the AI says it
// cannot read, or that times out / gets no usable answer on repeated tries, is tagged "unreadable"
// so it is not read again automatically.

export const maxDuration = 60

// Bump when the extraction rules change, so older readings can be identified.
const READER_VERSION = 3

// Leuterio Realty & Brokerage's own TIN (printed as the PAYEE TIN on developer vouchers).
// It is never the developer / payor TIN we want to record.
const LEUTERIO_TIN_DIGITS = "180422431"

// Broker share must be explicitly labeled on the document, e.g. "TCP: 2,685,789.55 (broker's share)".
const BROKER_SHARE_LABEL = /broker(?:age)?\s*['’`]?\s*s?\s+share|share\s+of\s+(?:the\s+)?broker/i

const AI_TIMEOUT_MS = 45_000

const requestSchema = z.object({
  recordId: z.string().uuid().optional(),
  fileName: z.string().max(300).default("attachment"),
  fileKind: z.enum(["image", "pdf"]),
  pageCount: z.number().int().min(1).max(5000).default(1),
  images: z.array(z.string().min(50).max(3_500_000)).min(1).max(6),
  pdfText: z.string().max(20_000).nullable().optional(),
})

type ReadRequest = z.infer<typeof requestSchema>

function toNumberOrNull(val: unknown): number | null {
  if (val === null || val === undefined || val === "") return null
  if (typeof val === "number") return Number.isFinite(val) && val > 0 ? Math.round(val * 100) / 100 : null
  const cleaned = String(val).replace(/[^0-9.\-]/g, "")
  if (!cleaned) return null
  const n = Number.parseFloat(cleaned)
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null
}

function toStringOrNull(val: unknown, maxLen = 500): string | null {
  if (val === null || val === undefined) return null
  const s = String(val).trim()
  if (!s) return null
  const lower = s.toLowerCase()
  if (lower === "null" || lower === "n/a" || lower === "none" || lower === "unknown") return null
  return s.slice(0, maxLen)
}

function toIsoDateOrNull(val: unknown): string | null {
  const s = toStringOrNull(val)
  if (!s) return null
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s
  const d = new Date(s)
  if (Number.isNaN(d.getTime())) return null
  const y = d.getFullYear()
  if (y < 1990 || y > 2100) return null
  return `${y}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
}

function toRateOrNull(val: unknown): number | null {
  const n = toNumberOrNull(val)
  if (n === null || n >= 100) return null
  return n
}

function toKeyFields(val: unknown): AttachmentKeyField[] {
  if (!Array.isArray(val)) return []
  const out: AttachmentKeyField[] = []
  for (const entry of val) {
    if (!entry || typeof entry !== "object") continue
    const label = toStringOrNull((entry as any).label, 80)
    const value = toStringOrNull((entry as any).value, 300)
    if (label && value) out.push({ label, value })
    if (out.length >= 20) break
  }
  return out
}

function buildPrompt(fileName: string, fileKind: "image" | "pdf", pageCount: number, imageCount: number, pdfText: string | null) {
  const textBlock = pdfText && pdfText.trim()
    ? `\n\nText layer extracted from the PDF (may be partial or empty for scanned pages; prefer it for exact spelling and numbers):\n"""\n${pdfText.trim()}\n"""`
    : ""

  return `You are a Philippine real estate sales & accounting document reader for Leuterio Realty & Brokerage (the BROKER).
Read the attached document and summarize it.

File: "${fileName}" (${fileKind === "pdf" ? `PDF, ${pageCount} page${pageCount === 1 ? "" : "s"}; the first ${imageCount} page image${imageCount === 1 ? " is" : "s are"} attached` : "image"}).${textBlock}

Return ONLY valid JSON (no markdown fences, no commentary) with exactly this shape:
{
  "readable": true,
  "unreadable_reason": "string | null",
  "document_type": "Reservation Agreement | Contract to Sell | Deed of Sale | Buyer Information Sheet | Official Receipt | Acknowledgement Receipt | Sales Invoice | Commission Billing / Statement | Commission Computation | Statement of Account | Cheque | Deposit Slip | Check Voucher | BIR 2307 | Valid ID | Other",
  "buyer_name": "string | null",
  "developer_name": "string | null",
  "project_name": "string | null",
  "property_details": "string | null",
  "agent_name": "string | null",
  "tcp": 0,
  "amount": 0,
  "broker_share": 0,
  "broker_share_label": "string | null",
  "commission_rate": 0,
  "reference_number": "string | null",
  "document_date": "YYYY-MM-DD | null",
  "tin": "string | null",
  "bank_name": "string | null",
  "summary": "1-3 plain sentences: what the document is, who it is for, and the key amounts.",
  "key_fields": [{ "label": "string", "value": "string" }]
}

Field rules:
- buyer_name: the buyer / client / purchaser. On developer check vouchers and commission releases, the person named after "fao" / "for account of" in the payment description is the BUYER (e.g. "1st partial release (25%) of 5% commission fao Gey Mark S. Cantal - RHT607" -> buyer "Gey Mark S. Cantal"). Never Leuterio Realty & Brokerage.
- agent_name: ONLY a person explicitly labeled as sales agent / salesperson / seller / account executive / sales manager. Never repeat the buyer's name here; use null if no agent is labeled.
- developer_name: the real estate developer / payor company (e.g. "PrimaryHomes Inc.", "Cebu Landmasters Inc."). Never Leuterio Realty & Brokerage.
- project_name: the project / development name, only if printed. property_details: tower, unit, floor, block, lot, phase or model. On vouchers the code right after the buyer's name is the unit (e.g. "fao Edilberto B Calipes - ROPA2705A" -> "ROPA2705A").
- tcp: the amount labeled TCP / Total Contract Price (or Total Selling Price / List Price if no TCP is stated).
- amount: the main money amount the document is about (cheque / voucher amount, amount paid or received, deposit amount, invoice or billing total).
- broker_share: ONLY an amount the document explicitly labels as "broker's share" / "broker share" / "brokerage share" (e.g. "TCP: 2,685,789.55 (broker's share)" -> 2685789.55). If no amount carries that label, broker_share MUST be null. Commission figures that are NOT labeled broker's share (a "Brokers Commission" expense debit, a commission release amount, a computed commission) are NOT broker_share: put them in key_fields instead.
- broker_share_label: the exact words printed next to the broker_share amount (e.g. "TCP: 2,685,789.55 (broker's share)"); null when broker_share is null.
- commission_rate: the stated commission percent as a number (e.g. "of 5% commission" -> 5).
- reference_number: the main document number (CV / OR / AR / invoice / cheque / voucher / contract / reservation number).
- document_date: the date printed on the document (e.g. CV Date / Check Date / OR Date).
- tin: the developer's / payor's TIN, digits and dashes only. Leuterio Realty & Brokerage's own TIN (180-422-431-000, shown as the Payee TIN) is NOT this: use null if that is the only TIN.
- bank_name: the bank on a cheque / deposit slip / "Cash in Bank - <bank>" line, if any.
- key_fields: up to 15 OTHER important facts not covered above, using the document's own labels, e.g. Release (1st partial release 25%), Brokers Commission (debit), Withholding Tax, Input Tax / VAT, Sales Voucher Cert No., Reservation Fee, Downpayment, Monthly Amortization, Payment Terms, Discount, Net Selling Price, Cheque No., Account No., Mode of Payment, Due Date.
- All money as plain numbers (no commas, no currency symbols). All dates as YYYY-MM-DD.
- Read only what is visible. Use null for anything not on the document. Do not guess or invent values.
${UNREADABLE_PROMPT_RULE}`
}

async function readWithAi(input: ReadRequest): Promise<AnalyzeAttachmentResponse> {
  try {
    const { fileName, fileKind, pageCount, images, pdfText } = input
    const apiKey = (process.env.PERPLEXITY_API_KEY || "").trim()
    const model = (process.env.PERPLEXITY_VISION_MODEL || "sonar-pro").trim()
    if (!apiKey) {
      return { ok: false, error: "AI key is not configured (PERPLEXITY_API_KEY)." }
    }

    const prompt = buildPrompt(fileName, fileKind, pageCount, images.length, pdfText ?? null)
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
          messages: [{ role: "user", content: [{ type: "text", text: prompt }, ...imageContents] }],
        }),
        signal: controller.signal,
      })
    } finally {
      clearTimeout(timeoutId)
    }

    if (!aiRes.ok) {
      const errText = await aiRes.text().catch(() => "")
      console.error("Perplexity Vision (attachment reader) error:", aiRes.status, errText.slice(0, 300))
      return { ok: false, error: `AI request failed (HTTP ${aiRes.status}).` }
    }

    const completion = await aiRes.json().catch(() => null)
    const rawContent: string = completion?.choices?.[0]?.message?.content || ""
    const stripped = rawContent.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim()
    const firstBrace = stripped.indexOf("{")
    const lastBrace = stripped.lastIndexOf("}")
    if (firstBrace === -1 || lastBrace <= firstBrace) {
      return { ok: false, error: "AI did not return a readable result.", fileProblem: true }
    }

    let extracted: Record<string, unknown>
    try {
      extracted = JSON.parse(stripped.slice(firstBrace, lastBrace + 1))
    } catch {
      return { ok: false, error: "AI returned invalid JSON.", fileProblem: true }
    }

    const buyerName = toStringOrNull(extracted.buyer_name, 200)
    let agentName = toStringOrNull(extracted.agent_name, 200)
    if (agentName && buyerName && agentName.toLowerCase().replace(/\s+/g, " ") === buyerName.toLowerCase().replace(/\s+/g, " ")) {
      agentName = null
    }

    let tin = toStringOrNull(extracted.tin, 40)
    if (tin && tin.replace(/\D/g, "").startsWith(LEUTERIO_TIN_DIGITS)) tin = null

    // Broker share only when the document itself labels an amount as broker's share.
    let brokerShare = toNumberOrNull(extracted.broker_share)
    let brokerShareLabel = toStringOrNull(extracted.broker_share_label, 300)
    const pdfTextHasLabel = pdfText ? BROKER_SHARE_LABEL.test(pdfText) : null
    if (
      brokerShare !== null &&
      (!brokerShareLabel || !BROKER_SHARE_LABEL.test(brokerShareLabel) || pdfTextHasLabel === false)
    ) {
      brokerShare = null
    }
    if (brokerShare === null) brokerShareLabel = null

    const reading: AttachmentReading = {
      unreadable_reason: null,
      document_type: toStringOrNull(extracted.document_type, 80),
      buyer_name: buyerName,
      developer_name: toStringOrNull(extracted.developer_name, 200),
      project_name: toStringOrNull(extracted.project_name, 200),
      property_details: toStringOrNull(extracted.property_details, 300),
      agent_name: agentName,
      tcp: toNumberOrNull(extracted.tcp),
      amount: toNumberOrNull(extracted.amount),
      broker_share: brokerShare,
      broker_share_label: brokerShareLabel,
      commission_rate: toRateOrNull(extracted.commission_rate),
      reference_number: toStringOrNull(extracted.reference_number, 120),
      document_date: toIsoDateOrNull(extracted.document_date),
      tin,
      bank_name: toStringOrNull(extracted.bank_name, 120),
      summary: toStringOrNull(extracted.summary, 1200),
      key_fields: toKeyFields(extracted.key_fields),
      reader_version: READER_VERSION,
    }

    // Unreadable: the AI says so, or nothing usable came back
    const hasDetails =
      [
        reading.buyer_name,
        reading.developer_name,
        reading.project_name,
        reading.property_details,
        reading.agent_name,
        reading.tcp,
        reading.amount,
        reading.broker_share,
        reading.commission_rate,
        reading.reference_number,
        reading.document_date,
        reading.tin,
        reading.bank_name,
      ].some((v) => v !== null) || reading.key_fields.length > 0
    const saysUnreadable = extracted.readable === false || String(extracted.readable).toLowerCase() === "false"
    reading.unreadable_reason = saysUnreadable
      ? toStringOrNull(extracted.unreadable_reason, 300) || "The AI could not read this file clearly."
      : !hasDetails
        ? "The AI could not read any details from this file."
        : null

    return { ok: true, reading, model }
  } catch (error: any) {
    const timedOut = error?.name === "AbortError"
    console.error("Analyze attachment error:", timedOut ? "Timeout" : error)
    return {
      ok: false,
      error: timedOut ? "AI reading timed out. Try Re-read." : "Unexpected error while reading the attachment.",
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
  recordId: string,
  result: AnalyzeAttachmentResponse,
  attempts: number | null
): Promise<boolean> {
  try {
    if (result.ok && result.reading) {
      const unreadable = Boolean(result.reading.unreadable_reason)
      const saved = await writeReaderColumns(
        db,
        ATTACHMENT_READINGS_TABLE,
        recordId,
        readingToColumns(result.reading, result.model ?? null),
        readingSaveStatuses(unreadable)
      )
      if (!saved.ok) console.error("Attachment reading save failed:", saved.error)
      return saved.ok && (saved.rows > 0 || unreadable)
    }
    const failure = failedTryUpdate(result.error || "AI reading failed", attempts, Boolean(result.fileProblem))
    const saved = await writeReaderColumns(db, ATTACHMENT_READINGS_TABLE, recordId, failure.columns, failure.onlyStatuses)
    return saved.ok
  } catch (err) {
    console.error("Attachment reading save error:", err)
    return false
  }
}

async function runReading(input: ReadRequest, db: SupabaseClient): Promise<AnalyzeAttachmentResponse> {
  const attempts = input.recordId ? await countAiAttempt(db, ATTACHMENT_READINGS_TABLE, input.recordId) : null
  const result = await readWithAi(input)
  if (input.recordId) result.saved = await saveResult(db, input.recordId, result, attempts)
  return result
}

export async function POST(request: NextRequest) {
  try {
    const db = await getUserClientFromRequest(request)
    if (!db) {
      return NextResponse.json({ ok: false, error: "Unauthorized" } satisfies AnalyzeAttachmentResponse, { status: 401 })
    }

    const rawBody = await request.json().catch(() => null)
    const parsed = requestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return NextResponse.json(
        { ok: false, error: "Invalid request payload" } satisfies AnalyzeAttachmentResponse,
        { status: 400 }
      )
    }

    const job = runReading(parsed.data, db)
    // Keep the function alive until the reading is saved, even if the browser disconnects.
    after(() => job.then(() => undefined, () => undefined))
    return NextResponse.json(await job)
  } catch (error) {
    console.error("Analyze attachment route error:", error)
    return NextResponse.json({ ok: false, error: "Unexpected error while reading the attachment." } satisfies AnalyzeAttachmentResponse)
  }
}
