import { NextRequest, NextResponse } from "next/server"
import { createClient } from "@supabase/supabase-js"
import { z } from "zod"
import { createServerClient } from "@/lib/supabase/server"

// Attachments Reader: reads ONE uploaded attachment (image, or up to the first few
// pages of a PDF rendered as JPEG + its text layer) with Perplexity Vision and
// returns a structured summary (buyer, developer, TCP, amount, broker share, ...).

export const maxDuration = 60

const AI_TIMEOUT_MS = 45_000

const requestSchema = z.object({
  fileName: z.string().max(300).default("attachment"),
  fileKind: z.enum(["image", "pdf"]),
  pageCount: z.number().int().min(1).max(5000).default(1),
  images: z.array(z.string().min(50).max(3_500_000)).min(1).max(6),
  pdfText: z.string().max(20_000).nullable().optional(),
})

export interface AttachmentKeyField {
  label: string
  value: string
}

export interface AttachmentReading {
  document_type: string | null
  buyer_name: string | null
  developer_name: string | null
  project_name: string | null
  property_details: string | null
  agent_name: string | null
  tcp: number | null
  amount: number | null
  broker_share: number | null
  commission_rate: number | null
  reference_number: string | null
  document_date: string | null
  tin: string | null
  bank_name: string | null
  summary: string | null
  key_fields: AttachmentKeyField[]
}

export interface AnalyzeAttachmentResponse {
  ok: boolean
  reading?: AttachmentReading
  model?: string
  error?: string
}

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

async function verifyAuthenticatedUser(request: NextRequest): Promise<boolean> {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  if (!supabaseUrl || !supabaseAnonKey) return false

  const authHeader = request.headers.get("authorization") || ""
  if (authHeader.toLowerCase().startsWith("bearer ")) {
    const token = authHeader.slice(7).trim()
    if (token) {
      const supabase = createClient(supabaseUrl, supabaseAnonKey, {
        auth: { autoRefreshToken: false, persistSession: false },
      })
      const { data, error } = await supabase.auth.getUser(token)
      if (!error && data?.user) return true
    }
  }

  try {
    const serverSupabase = await createServerClient()
    const { data, error } = await serverSupabase.auth.getUser()
    if (!error && data?.user) return true
  } catch {
    // ignore cookie fallback error
  }
  return false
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
  "document_type": "Reservation Agreement | Contract to Sell | Deed of Sale | Buyer Information Sheet | Official Receipt | Acknowledgement Receipt | Sales Invoice | Commission Billing / Statement | Commission Computation | Statement of Account | Cheque | Deposit Slip | Check Voucher | BIR 2307 | Valid ID | Other",
  "buyer_name": "string | null",
  "developer_name": "string | null",
  "project_name": "string | null",
  "property_details": "string | null",
  "agent_name": "string | null",
  "tcp": 0,
  "amount": 0,
  "broker_share": 0,
  "commission_rate": 0,
  "reference_number": "string | null",
  "document_date": "YYYY-MM-DD | null",
  "tin": "string | null",
  "bank_name": "string | null",
  "summary": "1-3 plain sentences: what the document is, who it is for, and the key amounts.",
  "key_fields": [{ "label": "string", "value": "string" }]
}

Field rules:
- buyer_name: the buyer / client / purchaser / payor individual. Never Leuterio Realty & Brokerage.
- developer_name: the real estate developer / seller company (e.g. "Cebu Landmasters Inc."). Never Leuterio Realty & Brokerage.
- project_name: the project / development name. property_details: tower, unit, floor, block, lot, phase, model or area.
- agent_name: the sales agent / seller / broker agent named on the document, if any.
- tcp: Total Contract Price (or Total Selling Price / List Price if TCP is not stated).
- amount: the main money amount the document is about (amount paid / received, cheque or deposit amount, invoice or billing total, net commission payable). Use null if none.
- broker_share: the broker's / brokerage's commission or share (Leuterio Realty share). commission_rate: that commission as a percent number (5 for 5%).
- reference_number: the main document number (OR / AR / invoice / cheque / voucher / contract / reservation number).
- document_date: the date printed on the document.
- tin: the TIN printed on the document (developer or payor), digits and dashes only.
- bank_name: the bank on a cheque / deposit slip / payment details, if any.
- key_fields: up to 15 OTHER important facts not covered above (e.g. Reservation Fee, Downpayment, Monthly Amortization, Payment Terms, Discount, Net Selling Price, VAT, EWT, Cheque No., Account No., Mode of Payment, Due Date, Buyer Contact).
- All money as plain numbers (no commas, no currency symbols). All dates as YYYY-MM-DD.
- Read only what is visible. Use null for anything not on the document. Do not guess or invent values.`
}

export async function POST(request: NextRequest) {
  try {
    const isAuthed = await verifyAuthenticatedUser(request)
    if (!isAuthed) {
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

    const { fileName, fileKind, pageCount, images, pdfText } = parsed.data
    const apiKey = (process.env.PERPLEXITY_API_KEY || "").trim()
    const model = (process.env.PERPLEXITY_VISION_MODEL || "sonar-pro").trim()
    if (!apiKey) {
      return NextResponse.json({ ok: false, error: "AI key is not configured (PERPLEXITY_API_KEY)." } satisfies AnalyzeAttachmentResponse)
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
      return NextResponse.json({ ok: false, error: `AI request failed (HTTP ${aiRes.status}).` } satisfies AnalyzeAttachmentResponse)
    }

    const completion = await aiRes.json().catch(() => null)
    const rawContent: string = completion?.choices?.[0]?.message?.content || ""
    const stripped = rawContent.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim()
    const firstBrace = stripped.indexOf("{")
    const lastBrace = stripped.lastIndexOf("}")
    if (firstBrace === -1 || lastBrace <= firstBrace) {
      return NextResponse.json({ ok: false, error: "AI did not return a readable result." } satisfies AnalyzeAttachmentResponse)
    }

    let extracted: Record<string, unknown>
    try {
      extracted = JSON.parse(stripped.slice(firstBrace, lastBrace + 1))
    } catch {
      return NextResponse.json({ ok: false, error: "AI returned invalid JSON." } satisfies AnalyzeAttachmentResponse)
    }

    const reading: AttachmentReading = {
      document_type: toStringOrNull(extracted.document_type, 80),
      buyer_name: toStringOrNull(extracted.buyer_name, 200),
      developer_name: toStringOrNull(extracted.developer_name, 200),
      project_name: toStringOrNull(extracted.project_name, 200),
      property_details: toStringOrNull(extracted.property_details, 300),
      agent_name: toStringOrNull(extracted.agent_name, 200),
      tcp: toNumberOrNull(extracted.tcp),
      amount: toNumberOrNull(extracted.amount),
      broker_share: toNumberOrNull(extracted.broker_share),
      commission_rate: toRateOrNull(extracted.commission_rate),
      reference_number: toStringOrNull(extracted.reference_number, 120),
      document_date: toIsoDateOrNull(extracted.document_date),
      tin: toStringOrNull(extracted.tin, 40),
      bank_name: toStringOrNull(extracted.bank_name, 120),
      summary: toStringOrNull(extracted.summary, 1200),
      key_fields: toKeyFields(extracted.key_fields),
    }

    return NextResponse.json({ ok: true, reading, model } satisfies AnalyzeAttachmentResponse)
  } catch (error: any) {
    const timedOut = error?.name === "AbortError"
    console.error("Analyze attachment route error:", timedOut ? "Timeout" : error)
    return NextResponse.json({
      ok: false,
      error: timedOut ? "AI reading timed out. Try Re-read." : "Unexpected error while reading the attachment.",
    } satisfies AnalyzeAttachmentResponse)
  }
}
