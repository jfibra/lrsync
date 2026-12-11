// Collector Uploads (shared by the server reader route and the Cheque Verification page).
//
// Collectors bulk-upload a mix of files per developer per day (scripts/49-create-collector-uploads.sql).
// The AI reads each file, sorts it into a category and extracts its numbers / amounts / dates.
// Accounting then groups connected files (invoice + check voucher + check + deposit slip ...) into one
// collector_transactions record, which keeps using the existing Review / Verify / Convert to Sale steps.

import type { CollectorTransaction, CollectorWorkflowStatus, ChequeStatus } from "@/types/collector"
import { UNREADABLE_PROMPT_RULE } from "@/lib/reader-review"

export const COLLECTOR_UPLOAD_FILES_TABLE = "collector_upload_files"
export const COLLECTOR_UPLOAD_BATCHES_TABLE = "collector_upload_batches"
export const COLLECTOR_UPLOADS_SQL_SCRIPT = "scripts/49-create-collector-uploads.sql"
export const COLLECTOR_UPLOADS_READER_VERSION = 1

// Leuterio Realty & Brokerage's own TIN: never the payor's.
const LEUTERIO_TIN_DIGITS = "180422431"

// ---------------------------------------------------------------------------
// Categories
// ---------------------------------------------------------------------------

export type CollectorDocCategory = "invoice" | "check_voucher" | "cheque" | "deposit_slip" | "doc_2307" | "other"

export type CollectorTxAttachmentColumn =
  | "invoice_photo_urls"
  | "voucher_photo_urls"
  | "cheque_photo_urls"
  | "deposit_slip_urls"
  | "doc_2307_photo_urls"

export interface CollectorDocCategoryInfo {
  key: CollectorDocCategory
  label: string
  /** Label the AI must use in document_type */
  aiLabel: string
  /** Where the file goes on the Cheque Verification record (null = must be re-sorted first) */
  txColumn: CollectorTxAttachmentColumn | null
  badgeClass: string
  /** Order in lists and groups */
  order: number
}

export const COLLECTOR_DOC_CATEGORIES: CollectorDocCategoryInfo[] = [
  {
    key: "invoice",
    label: "Sales Invoice / OR",
    aiLabel: "Sales Invoice",
    txColumn: "invoice_photo_urls",
    badgeClass: "bg-slate-100 text-slate-800 border-slate-300",
    order: 1,
  },
  {
    key: "check_voucher",
    label: "Check Voucher",
    aiLabel: "Check Voucher",
    txColumn: "voucher_photo_urls",
    badgeClass: "bg-emerald-100 text-emerald-900 border-emerald-300",
    order: 2,
  },
  {
    key: "cheque",
    label: "Check",
    aiLabel: "Check",
    txColumn: "cheque_photo_urls",
    badgeClass: "bg-amber-100 text-amber-900 border-amber-300",
    order: 3,
  },
  {
    key: "deposit_slip",
    label: "Deposit Slip",
    aiLabel: "Deposit Slip",
    txColumn: "deposit_slip_urls",
    badgeClass: "bg-blue-100 text-blue-900 border-blue-300",
    order: 4,
  },
  {
    key: "doc_2307",
    label: "BIR 2307",
    aiLabel: "BIR 2307",
    txColumn: "doc_2307_photo_urls",
    badgeClass: "bg-purple-100 text-purple-900 border-purple-300",
    order: 5,
  },
  {
    key: "other",
    label: "Other",
    aiLabel: "Other",
    txColumn: null,
    badgeClass: "bg-rose-50 text-rose-800 border-rose-200",
    order: 6,
  },
]

const CATEGORY_BY_KEY = new Map(COLLECTOR_DOC_CATEGORIES.map((c) => [c.key, c]))

export function getCategoryInfo(key: string | null | undefined): CollectorDocCategoryInfo | null {
  return key ? CATEGORY_BY_KEY.get(key as CollectorDocCategory) ?? null : null
}

export function isCollectorDocCategory(value: unknown): value is CollectorDocCategory {
  return typeof value === "string" && CATEGORY_BY_KEY.has(value as CollectorDocCategory)
}

/** Maps the AI's document_type label (or a loose synonym) to a category. */
export function categoryFromDocumentType(label: string | null | undefined): CollectorDocCategory {
  const s = (label || "").toLowerCase()
  if (!s) return "other"
  if (s.includes("2307") || s.includes("creditable") || s.includes("withheld at source")) return "doc_2307"
  if (s.includes("voucher")) return "check_voucher"
  if (s.includes("deposit") || s.includes("validation")) return "deposit_slip"
  if (s.includes("invoice") || s.includes("receipt") || s.includes("billing")) return "invoice"
  if (/\b(check|cheque)\b/.test(s)) return "cheque"
  return "other"
}

// ---------------------------------------------------------------------------
// Row types
// ---------------------------------------------------------------------------

export type CollectorUploadStatus = "processing" | "completed" | "failed" | "unreadable"

export interface CollectorRelatedNumber {
  label: string
  value: string
}

export interface CollectorLineItem {
  description: string | null
  buyer: string | null
  project: string | null
  unit: string | null
  invoice_number: string | null
  amount: number | null
}

export interface CollectorKeyField {
  label: string
  value: string
}

export interface CollectorUploadFile {
  id: string
  batch_id: string
  batch_date: string | null
  developer_tin_id: string | null
  developer_name: string | null
  collector_uuid: string | null
  collector_name: string | null
  assigned_area: string | null

  file_name: string
  file_url: string
  mime_type: string | null
  file_kind: "image" | "pdf"
  original_size_bytes: number | null
  stored_size_bytes: number | null
  page_count: number | null
  captured_at: string | null
  device_used: string | null

  status: CollectorUploadStatus
  ai_attempts: number | null
  unreadable_reason: string | null
  doc_category: CollectorDocCategory | null
  category_source: "ai" | "manual" | "collector" | null
  document_type: string | null
  documents_found: string[] | null
  document_date: string | null
  reference_number: string | null
  invoice_number: string | null
  voucher_number: string | null
  check_number: string | null
  check_bank: string | null
  check_date: string | null
  check_amount: number | null
  payor_name: string | null
  payor_tin: string | null
  gross_amount: number | null
  vat_amount: number | null
  withholding_tax: number | null
  net_amount: number | null
  amount: number | null
  deposit_bank: string | null
  deposit_account_name: string | null
  deposit_account_number: string | null
  deposit_date: string | null
  deposit_amount: number | null
  deposit_reference: string | null
  buyer_name: string | null
  project_name: string | null
  unit: string | null
  agent_name: string | null
  particulars: string | null
  related_numbers: CollectorRelatedNumber[] | null
  line_items: CollectorLineItem[] | null
  key_fields: CollectorKeyField[] | null
  raw_text: string | null
  ai_summary: string | null
  ai_model: string | null
  ai_error: string | null
  analyzed_at: string | null

  group_id: string | null
  grouped_at: string | null
  grouped_by_name: string | null

  is_deleted: boolean
  created_at: string
  updated_at: string
}

/** Columns the Cheque Verification page loads (everything but the large ai_extracted JSON). */
export const COLLECTOR_UPLOAD_FILE_COLUMNS = [
  "id",
  "batch_id",
  "batch_date",
  "developer_tin_id",
  "developer_name",
  "collector_uuid",
  "collector_name",
  "assigned_area",
  "file_name",
  "file_url",
  "mime_type",
  "file_kind",
  "original_size_bytes",
  "stored_size_bytes",
  "page_count",
  "captured_at",
  "device_used",
  "status",
  "ai_attempts",
  "unreadable_reason",
  "doc_category",
  "category_source",
  "document_type",
  "documents_found",
  "document_date",
  "reference_number",
  "invoice_number",
  "voucher_number",
  "check_number",
  "check_bank",
  "check_date",
  "check_amount",
  "payor_name",
  "payor_tin",
  "gross_amount",
  "vat_amount",
  "withholding_tax",
  "net_amount",
  "amount",
  "deposit_bank",
  "deposit_account_name",
  "deposit_account_number",
  "deposit_date",
  "deposit_amount",
  "deposit_reference",
  "buyer_name",
  "project_name",
  "unit",
  "agent_name",
  "particulars",
  "related_numbers",
  "line_items",
  "key_fields",
  "raw_text",
  "ai_summary",
  "ai_model",
  "ai_error",
  "analyzed_at",
  "group_id",
  "grouped_at",
  "grouped_by_name",
  "is_deleted",
  "created_at",
  "updated_at",
].join(", ")

// ---------------------------------------------------------------------------
// AI reading: fields, prompt, normalization
// ---------------------------------------------------------------------------

type FieldType = "text" | "number" | "date"

interface ReadingFieldSpec {
  key: keyof CollectorReadingFields
  label: string
  type: FieldType
  hint: string
}

export interface CollectorReadingFields {
  document_date: string | null
  reference_number: string | null
  invoice_number: string | null
  voucher_number: string | null
  check_number: string | null
  check_bank: string | null
  check_date: string | null
  check_amount: number | null
  payor_name: string | null
  payor_tin: string | null
  gross_amount: number | null
  vat_amount: number | null
  withholding_tax: number | null
  net_amount: number | null
  amount: number | null
  deposit_bank: string | null
  deposit_account_name: string | null
  deposit_account_number: string | null
  deposit_date: string | null
  deposit_amount: number | null
  deposit_reference: string | null
  buyer_name: string | null
  project_name: string | null
  unit: string | null
  agent_name: string | null
  particulars: string | null
}

export const COLLECTOR_READING_FIELDS: ReadingFieldSpec[] = [
  { key: "document_date", label: "Document date", type: "date", hint: "main date printed on the document (invoice date, voucher date, check date or deposit date)" },
  { key: "reference_number", label: "Reference no.", type: "text", hint: "THE main number of this document: invoice no. on an invoice, voucher no. on a check voucher, check no. on a check, transaction / validation no. on a deposit slip" },
  { key: "invoice_number", label: "Invoice no.", type: "text", hint: "Leuterio sales invoice / OR number: the document's own number on an invoice, or the invoice number a voucher / 2307 refers to" },
  { key: "voucher_number", label: "Voucher no.", type: "text", hint: "the developer's check voucher / disbursement voucher / payment voucher number" },
  { key: "check_number", label: "Check no.", type: "text", hint: "check number (on the check, the check voucher, or the deposit slip's check list)" },
  { key: "check_bank", label: "Check bank", type: "text", hint: "bank the check is drawn on (e.g. BDO, BPI, Metrobank, Security Bank)" },
  { key: "check_date", label: "Check date", type: "date", hint: "date written on the check" },
  { key: "check_amount", label: "Check amount", type: "number", hint: "amount of the check" },
  { key: "payor_name", label: "Payor / developer", type: "text", hint: "the developer / company paying the commission (the voucher issuer, the check drawer, the invoice's 'sold to' customer, the 2307 payor). Never Leuterio Realty & Brokerage" },
  { key: "payor_tin", label: "Payor TIN", type: "text", hint: "the payor's / developer's TIN, digits and dashes only" },
  { key: "gross_amount", label: "Gross amount", type: "number", hint: "total before withholding tax: invoice total amount due, or the voucher's gross amount" },
  { key: "vat_amount", label: "VAT", type: "number", hint: "VAT amount, only if printed" },
  { key: "withholding_tax", label: "Withholding tax", type: "number", hint: "withholding / EWT deducted on the voucher, or the tax withheld on a BIR 2307" },
  { key: "net_amount", label: "Net amount", type: "number", hint: "net amount paid after withholding tax (the voucher's net / amount paid)" },
  { key: "amount", label: "Amount", type: "number", hint: "THE main money amount of this document: invoice total, voucher net amount paid, check amount, deposit total, or 2307 tax withheld" },
  { key: "deposit_bank", label: "Deposit bank", type: "text", hint: "bank of the deposit slip" },
  { key: "deposit_account_name", label: "Account name", type: "text", hint: "account name the money was deposited into (usually Leuterio Realty & Brokerage)" },
  { key: "deposit_account_number", label: "Account no.", type: "text", hint: "account number deposited into, digits and dashes as printed" },
  { key: "deposit_date", label: "Deposit date", type: "date", hint: "date of the deposit (machine validation or written date)" },
  { key: "deposit_amount", label: "Deposit amount", type: "number", hint: "total amount deposited" },
  { key: "deposit_reference", label: "Deposit ref.", type: "text", hint: "deposit transaction, sequence, trace or validation number printed by the bank" },
  { key: "buyer_name", label: "Buyer", type: "text", hint: "buyer / client named in the particulars, if any" },
  { key: "project_name", label: "Project", type: "text", hint: "project / development named in the particulars, if any" },
  { key: "unit", label: "Unit", type: "text", hint: "unit / block / lot named in the particulars, if any" },
  { key: "agent_name", label: "Agent", type: "text", hint: "sales agent named in the particulars, only if labeled as agent" },
  { key: "particulars", label: "Particulars", type: "text", hint: "particulars / description / purpose line, as printed" },
]

export interface CollectorReading {
  document_type: string | null
  category: CollectorDocCategory
  documents_found: string[]
  fields: CollectorReadingFields
  related_numbers: CollectorRelatedNumber[]
  line_items: CollectorLineItem[]
  key_fields: CollectorKeyField[]
  summary: string | null
  raw_text: string | null
  unreadable_reason: string | null
  reader_version: number
}

export interface CollectorReadResponse {
  ok: boolean
  reading?: CollectorReading
  category?: CollectorDocCategory | null
  status?: CollectorUploadStatus
  model?: string | null
  saved?: boolean
  /** true when the file was already read and `force` was not sent */
  alreadyRead?: boolean
  error?: string
  /** the file itself is the problem (timeout / no usable answer), counts toward "unreadable" */
  fileProblem?: boolean
}

export function buildCollectorReadPrompt(input: {
  fileName: string
  fileKind: "image" | "pdf"
  pageCount: number
  imageCount: number
  pdfText: string | null
  developerName: string | null
}): string {
  const { fileName, fileKind, pageCount, imageCount, pdfText, developerName } = input
  const textBlock =
    pdfText && pdfText.trim()
      ? `\n\nText layer extracted from the PDF (may be partial; prefer it for exact spelling and numbers):\n"""\n${pdfText.trim()}\n"""`
      : ""
  const fileLine =
    fileKind === "pdf"
      ? `PDF, ${pageCount} page${pageCount === 1 ? "" : "s"}; the first ${imageCount} page image${imageCount === 1 ? " is" : "s are"} attached`
      : "photo / image"
  const developerLine = developerName
    ? ` The collector filed it under the developer "${developerName}".`
    : ""
  const fieldLines = COLLECTOR_READING_FIELDS.map(
    (f) => `    "${f.key}": ${f.type === "text" ? '"string | null"' : f.type === "date" ? '"YYYY-MM-DD | null"' : "0"}`
  ).join(",\n")
  const fieldMeanings = COLLECTOR_READING_FIELDS.map((f) => `- ${f.key}: ${f.hint}`).join("\n")
  const docTypes = COLLECTOR_DOC_CATEGORIES.map((c) => c.aiLabel).join(" | ")

  return `You are a Philippine real estate accounting document reader for Leuterio Realty & Brokerage (the broker).
A Leuterio collector photographed / uploaded this file while collecting commission from a real estate developer.${developerLine}
It is usually ONE of these documents:
- Sales Invoice (also an Official / Acknowledgement / Collection Receipt) issued BY Leuterio Realty & Brokerage TO the developer for the commission: Leuterio letterhead, invoice no., date, "sold to" / customer = the developer, particulars (often buyer, project, unit), VATable sales, VAT, total amount due.
- Check Voucher (also called disbursement / payment voucher) issued BY the developer when paying Leuterio: the developer's letterhead, voucher no., date, payee = Leuterio Realty & Brokerage, particulars (often invoice numbers, buyers, units), gross amount, less withholding tax (EWT), net amount, and the check details (bank, check no., date, amount). The check itself is often in the same photo.
- Check: the developer's check payable to Leuterio Realty & Brokerage: bank, check no., date, amount.
- Deposit Slip: the deposit of the check(s) into Leuterio's bank account: bank, account name / number, date, amount, check no.(s), machine validation / transaction number. Any bank, printed or handwritten.
- BIR 2307 (Certificate of Creditable Tax Withheld at Source): payor = the developer, payee = Leuterio; ATC, income payment, tax withheld.
- Anything else: "Other".
One photo may show more than one document (e.g. a check voucher with its check): document_type is the MAIN one, list them all in documents_found, and fill the fields from all of them.

File: "${fileName}" (${fileLine}).${textBlock}

Return ONLY valid JSON (no markdown fences, no comments, no commentary) with exactly this shape:
{
  "readable": true,
  "unreadable_reason": "string | null",
  "document_type": "${docTypes}",
  "documents_found": ["every document type visible in the file"],
  "fields": {
${fieldLines}
  },
  "related_numbers": [{ "label": "e.g. Invoice No. / Check No. / OR No.", "value": "string" }],
  "line_items": [{ "description": "string | null", "buyer": "string | null", "project": "string | null", "unit": "string | null", "invoice_number": "string | null", "amount": 0 }],
  "key_fields": [{ "label": "string", "value": "string" }],
  "summary": "1-2 plain sentences: what the document is, who issued it to whom, and the key numbers, amounts and dates.",
  "raw_text": "string"
}

What each key in "fields" means:
${fieldMeanings}

Rules:
- Leuterio Realty & Brokerage is the payee / receiver. It is never the payor; its TIN (180-422-431-000) is never the payor_tin.
- related_numbers: every OTHER document number printed on the file that links it to other documents (invoice / OR numbers listed on a voucher, every check number on a deposit slip, the voucher number written on a check). Do not repeat account numbers or TINs here.
- If the document has a table with rows (invoices, buyers, units, amounts), put every row in line_items.
- All money as plain numbers (no commas, no currency symbols). All dates as YYYY-MM-DD (two-digit years like 08/28/26 mean 2026). Use null when a value is not on the document. Do not guess or invent values.
${UNREADABLE_PROMPT_RULE}
- key_fields: up to 20 OTHER facts not covered by "fields", using the document's own labels (e.g. addresses, signatories, approval stamps, handwritten notes).
- raw_text: transcribe all legible text of the document, top to bottom, one line per printed line (keep numbers exactly). At most about 2500 characters.`
}

function toStringOrNull(val: unknown, maxLen = 300): string | null {
  if (val === null || val === undefined) return null
  if (typeof val === "object") return null
  const s = String(val).trim()
  if (!s) return null
  const lower = s.toLowerCase()
  if (lower === "null" || lower === "n/a" || lower === "na" || lower === "none" || lower === "unknown" || lower === "-") return null
  return s.slice(0, maxLen)
}

function toNumberOrNull(val: unknown): number | null {
  if (val === null || val === undefined || val === "") return null
  if (typeof val === "number") return Number.isFinite(val) && val > 0 ? Math.round(val * 100) / 100 : null
  const cleaned = String(val).replace(/[^0-9.\-]/g, "")
  if (!cleaned) return null
  const n = Number.parseFloat(cleaned)
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null
}

function toIsoDateOrNull(val: unknown): string | null {
  const s = toStringOrNull(val, 40)
  if (!s) return null
  let iso: string | null = null
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) iso = s
  else {
    const mdy = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/.exec(s)
    if (mdy) {
      const year = mdy[3].length === 2 ? 2000 + Number(mdy[3]) : Number(mdy[3])
      iso = `${year}-${mdy[1].padStart(2, "0")}-${mdy[2].padStart(2, "0")}`
    } else {
      const d = new Date(s)
      if (!Number.isNaN(d.getTime())) {
        iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
      }
    }
  }
  if (!iso) return null
  const [y, m, d] = iso.split("-").map(Number)
  if (y < 1990 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null
  return iso
}

function isLeuterioName(name: string | null): boolean {
  return Boolean(name && /leuterio/i.test(name))
}

/** Turns the AI's JSON into a clean reading. */
export function normalizeCollectorReading(extracted: Record<string, unknown>): CollectorReading {
  const rawFields =
    extracted.fields && typeof extracted.fields === "object" && !Array.isArray(extracted.fields)
      ? (extracted.fields as Record<string, unknown>)
      : extracted // tolerate a flat answer

  const fields = {} as CollectorReadingFields
  for (const spec of COLLECTOR_READING_FIELDS) {
    const raw = rawFields[spec.key]
    const value =
      spec.type === "number" ? toNumberOrNull(raw) : spec.type === "date" ? toIsoDateOrNull(raw) : toStringOrNull(raw, spec.key === "particulars" ? 1000 : 300)
    ;(fields as unknown as Record<string, unknown>)[spec.key] = value
  }

  // Leuterio is never the payor
  if (isLeuterioName(fields.payor_name)) fields.payor_name = null
  if (fields.payor_tin && fields.payor_tin.replace(/\D/g, "").startsWith(LEUTERIO_TIN_DIGITS)) fields.payor_tin = null

  const documentType = toStringOrNull(extracted.document_type, 80)
  const category = categoryFromDocumentType(documentType)

  // Fill the main amount from the category's natural amount when the AI left it empty
  if (fields.amount === null) {
    fields.amount =
      category === "invoice"
        ? fields.gross_amount
        : category === "check_voucher"
          ? fields.net_amount ?? fields.check_amount ?? fields.gross_amount
          : category === "cheque"
            ? fields.check_amount
            : category === "deposit_slip"
              ? fields.deposit_amount
              : category === "doc_2307"
                ? fields.withholding_tax
                : null
  }
  // A check's own number is its reference
  if (!fields.reference_number) {
    fields.reference_number =
      category === "invoice"
        ? fields.invoice_number
        : category === "check_voucher"
          ? fields.voucher_number
          : category === "cheque"
            ? fields.check_number
            : category === "deposit_slip"
              ? fields.deposit_reference
              : null
  }

  const documentsFound: string[] = []
  if (Array.isArray(extracted.documents_found)) {
    for (const d of extracted.documents_found) {
      const s = toStringOrNull(d, 80)
      if (s && !documentsFound.includes(s)) documentsFound.push(s)
      if (documentsFound.length >= 10) break
    }
  }
  if (documentType && !documentsFound.includes(documentType)) documentsFound.unshift(documentType)

  const relatedNumbers: CollectorRelatedNumber[] = []
  if (Array.isArray(extracted.related_numbers)) {
    for (const entry of extracted.related_numbers) {
      if (!entry || typeof entry !== "object") continue
      const label = toStringOrNull((entry as Record<string, unknown>).label, 60) || "No."
      const value = toStringOrNull((entry as Record<string, unknown>).value, 80)
      if (value && !relatedNumbers.some((r) => r.value === value)) relatedNumbers.push({ label, value })
      if (relatedNumbers.length >= 30) break
    }
  }

  const lineItems: CollectorLineItem[] = []
  if (Array.isArray(extracted.line_items)) {
    for (const row of extracted.line_items) {
      if (!row || typeof row !== "object") continue
      const r = row as Record<string, unknown>
      const item: CollectorLineItem = {
        description: toStringOrNull(r.description, 300),
        buyer: toStringOrNull(r.buyer, 200),
        project: toStringOrNull(r.project, 200),
        unit: toStringOrNull(r.unit, 200),
        invoice_number: toStringOrNull(r.invoice_number, 80),
        amount: toNumberOrNull(r.amount),
      }
      if (Object.values(item).some((v) => v !== null)) lineItems.push(item)
      if (lineItems.length >= 100) break
    }
  }

  const keyFields: CollectorKeyField[] = []
  if (Array.isArray(extracted.key_fields)) {
    for (const entry of extracted.key_fields) {
      if (!entry || typeof entry !== "object") continue
      const label = toStringOrNull((entry as Record<string, unknown>).label, 80)
      const value = toStringOrNull((entry as Record<string, unknown>).value, 400)
      if (label && value) keyFields.push({ label, value })
      if (keyFields.length >= 25) break
    }
  }

  const hasDetails =
    Object.values(fields).some((v) => v !== null) || lineItems.length > 0 || keyFields.length > 0 || relatedNumbers.length > 0
  const saysUnreadable = extracted.readable === false || String(extracted.readable).toLowerCase() === "false"
  const unreadableReason = saysUnreadable
    ? toStringOrNull(extracted.unreadable_reason, 300) || "The AI could not read this file clearly."
    : !hasDetails
      ? "The AI could not read any details from this file."
      : null

  return {
    document_type: documentType,
    category,
    documents_found: documentsFound,
    fields,
    related_numbers: relatedNumbers,
    line_items: lineItems,
    key_fields: keyFields,
    summary: toStringOrNull(extracted.summary, 1500),
    raw_text: typeof extracted.raw_text === "string" ? extracted.raw_text.trim().slice(0, 12000) || null : null,
    unreadable_reason: unreadableReason,
    reader_version: COLLECTOR_UPLOADS_READER_VERSION,
  }
}

/**
 * Column values for a reading. `keepCategory` = a person already set the category
 * (manual / collector), so the AI does not overwrite it.
 */
export function collectorReadingToColumns(
  reading: CollectorReading,
  model: string | null,
  keepCategory: boolean
): Record<string, unknown> {
  const columns: Record<string, unknown> = {
    status: reading.unreadable_reason ? "unreadable" : "completed",
    unreadable_reason: reading.unreadable_reason,
    document_type: reading.document_type,
    documents_found: reading.documents_found,
    related_numbers: reading.related_numbers,
    line_items: reading.line_items,
    key_fields: reading.key_fields,
    raw_text: reading.raw_text,
    ai_summary: reading.summary,
    ai_extracted: reading,
    ai_model: model,
    ai_error: null,
    reader_version: reading.reader_version,
    analyzed_at: new Date().toISOString(),
    ...reading.fields,
  }
  if (!keepCategory) {
    columns.doc_category = reading.unreadable_reason && reading.category === "other" ? null : reading.category
    columns.category_source = "ai"
  }
  return columns
}

/** Parses the model's JSON; if the long raw_text was cut off, keeps everything before it. */
export function parseModelJson(content: string): Record<string, unknown> | null {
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

// ---------------------------------------------------------------------------
// Display helpers
// ---------------------------------------------------------------------------

/** A reading that has not finished after this long is treated as stuck (the AI call times out well before). */
export const READ_STUCK_AFTER_MS = 2 * 60 * 1000

/** True when the AI started reading the file but never finished (e.g. the phone lost its connection). */
export function isStuckReading(file: Pick<CollectorUploadFile, "status" | "updated_at" | "created_at">, now = Date.now()): boolean {
  return file.status === "processing" && now - new Date(file.updated_at || file.created_at).getTime() > READ_STUCK_AFTER_MS
}

export function formatPeso(amount: number | null | undefined): string {
  if (amount === null || amount === undefined || Number.isNaN(Number(amount))) return "—"
  return new Intl.NumberFormat("en-PH", { style: "currency", currency: "PHP", minimumFractionDigits: 2 }).format(Number(amount))
}

/** Short "what matters" lines for a file tile. */
export function fileKeyFacts(file: CollectorUploadFile): string[] {
  const facts: string[] = []
  const add = (s: string | null | false | undefined) => {
    if (s) facts.push(s)
  }
  switch (file.doc_category) {
    case "invoice":
      add(file.invoice_number && `Invoice #${file.invoice_number}`)
      add(file.gross_amount !== null && `Total ${formatPeso(file.gross_amount)}`)
      break
    case "check_voucher":
      add(file.voucher_number && `CV #${file.voucher_number}`)
      add(file.check_number && `Check #${file.check_number}${file.check_bank ? ` · ${file.check_bank}` : ""}`)
      add(file.net_amount !== null && `Net ${formatPeso(file.net_amount)}`)
      add(file.withholding_tax !== null && `EWT ${formatPeso(file.withholding_tax)}`)
      break
    case "cheque":
      add(file.check_number && `Check #${file.check_number}`)
      add(file.check_bank)
      add(file.check_amount !== null && formatPeso(file.check_amount))
      break
    case "deposit_slip":
      add(file.deposit_bank && `${file.deposit_bank}${file.deposit_reference ? ` · Ref ${file.deposit_reference}` : ""}`)
      add(file.deposit_amount !== null && formatPeso(file.deposit_amount))
      add(file.check_number && `Check #${file.check_number}`)
      break
    case "doc_2307":
      add(file.withholding_tax !== null && `Tax withheld ${formatPeso(file.withholding_tax)}`)
      add(file.payor_name)
      break
    default:
      add(file.reference_number && `#${file.reference_number}`)
      add(file.amount !== null && formatPeso(file.amount))
  }
  if (facts.length === 0 && file.amount !== null) facts.push(formatPeso(file.amount))
  return facts
}

// ---------------------------------------------------------------------------
// "Looks connected": matching numbers and amounts between files
// ---------------------------------------------------------------------------

interface NumberRef {
  key: string
  display: string
  label: string
}

/** Normalizes a document number for matching (letters + digits, leading zeros dropped). */
export function normalizeDocNumber(value: string | null | undefined): string | null {
  if (!value) return null
  const cleaned = String(value).toUpperCase().replace(/[^A-Z0-9]/g, "")
  if (!cleaned) return null
  const digits = cleaned.replace(/\D/g, "")
  // Short numbers (e.g. "12") match by chance too easily
  if (digits.length < 4) return null
  return /^\d+$/.test(cleaned) ? cleaned.replace(/^0+/, "") || "0" : cleaned
}

function fileNumbers(file: CollectorUploadFile): NumberRef[] {
  const out: NumberRef[] = []
  const push = (value: string | null | undefined, label: string) => {
    const key = normalizeDocNumber(value)
    if (key && !out.some((n) => n.key === key)) out.push({ key, display: String(value).trim(), label })
  }
  push(file.check_number, "check no.")
  push(file.invoice_number, "invoice no.")
  push(file.voucher_number, "voucher no.")
  push(file.deposit_reference, "deposit ref.")
  push(file.reference_number, "document no.")
  for (const r of file.related_numbers || []) push(r.value, (r.label || "no.").toLowerCase())
  for (const item of file.line_items || []) push(item.invoice_number, "invoice no.")
  return out
}

interface AmountRef {
  value: number
  tax: boolean
}

function fileAmounts(file: CollectorUploadFile): AmountRef[] {
  const out: AmountRef[] = []
  const push = (v: number | null | undefined, tax = false) => {
    const n = Number(v)
    if (!Number.isFinite(n) || n < 100) return
    if (!out.some((a) => a.tax === tax && Math.abs(a.value - n) < 0.005)) out.push({ value: Math.round(n * 100) / 100, tax })
  }
  push(file.gross_amount)
  push(file.net_amount)
  push(file.check_amount)
  push(file.deposit_amount)
  push(file.amount, file.doc_category === "doc_2307")
  push(file.withholding_tax, true)
  return out
}

export interface FileConnection {
  /** a shared document number (strong link) */
  strong: boolean
  reasons: string[]
}

/** Why two files look connected (shared numbers, equal amounts). */
export function findConnection(a: CollectorUploadFile, b: CollectorUploadFile): FileConnection {
  const reasons: string[] = []
  let strong = false
  const bNumbers = fileNumbers(b)
  for (const na of fileNumbers(a)) {
    const nb = bNumbers.find((n) => n.key === na.key)
    if (nb) {
      strong = true
      reasons.push(`Same ${na.label === "document no." ? nb.label : na.label} ${na.display}`)
    }
  }
  const bAmounts = fileAmounts(b)
  for (const aa of fileAmounts(a)) {
    const match = bAmounts.find((ab) => ab.tax === aa.tax && Math.abs(ab.value - aa.value) <= 0.01)
    if (match) {
      const text = `${aa.tax ? "Same withholding tax" : "Same amount"} ${formatPeso(aa.value)}`
      if (!reasons.includes(text)) reasons.push(text)
    }
  }
  return { strong, reasons }
}

function developerKey(file: CollectorUploadFile): string {
  return file.developer_tin_id || (file.developer_name || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim() || "?"
}

function dayDiff(a: string | null, b: string | null): number {
  if (!a || !b) return 0
  return Math.abs(new Date(`${a}T00:00:00Z`).getTime() - new Date(`${b}T00:00:00Z`).getTime()) / 86400000
}

export interface GroupSuggestion {
  id: string
  fileIds: string[]
  developerName: string | null
  reasons: string[]
  strongLinks: number
  categories: CollectorDocCategory[]
  latestDate: string | null
}

/** How far apart (in days) two collector uploads may be and still be suggested together. */
export const SUGGESTION_MAX_DAY_GAP = 14

/**
 * Suggests groups of pending files that look connected: same developer, within two weeks, linked by a
 * shared document number (check / invoice / voucher no.) or, between different kinds of documents,
 * by an equal amount. Accounting always reviews a suggestion before grouping.
 */
export function suggestGroups(files: CollectorUploadFile[]): GroupSuggestion[] {
  const eligible = files.filter(
    (f) => !f.is_deleted && !f.group_id && f.status === "completed" && f.doc_category && f.doc_category !== "other"
  )
  const byDeveloper = new Map<string, CollectorUploadFile[]>()
  for (const f of eligible) {
    const key = developerKey(f)
    byDeveloper.set(key, [...(byDeveloper.get(key) || []), f])
  }

  const suggestions: GroupSuggestion[] = []
  for (const list of byDeveloper.values()) {
    if (list.length < 2) continue
    const parent = new Map<string, string>(list.map((f) => [f.id, f.id]))
    const find = (id: string): string => {
      let root = id
      while (parent.get(root) !== root) root = parent.get(root)!
      parent.set(id, root)
      return root
    }
    const members = (root: string) => list.filter((f) => find(f.id) === root)
    const edges: Array<{ a: CollectorUploadFile; b: CollectorUploadFile; conn: FileConnection }> = []
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i]
        const b = list[j]
        if (dayDiff(a.batch_date, b.batch_date) > SUGGESTION_MAX_DAY_GAP) continue
        const conn = findConnection(a, b)
        if (conn.reasons.length > 0) edges.push({ a, b, conn })
      }
    }
    // Shared numbers first, then equal amounts (only between different kinds of documents, and never
    // pulling a second document of the same kind into a group)
    edges.sort((x, y) => Number(y.conn.strong) - Number(x.conn.strong))
    const used: typeof edges = []
    for (const edge of edges) {
      const ra = find(edge.a.id)
      const rb = find(edge.b.id)
      if (ra === rb) {
        used.push(edge)
        continue
      }
      if (!edge.conn.strong) {
        if (edge.a.doc_category === edge.b.doc_category) continue
        const catsA = new Set(members(ra).map((f) => f.doc_category))
        if (members(rb).some((f) => catsA.has(f.doc_category))) continue
      }
      parent.set(ra, rb)
      used.push(edge)
    }

    const roots = new Set(list.map((f) => find(f.id)))
    for (const root of roots) {
      const group = members(root)
      if (group.length < 2) continue
      const categories = Array.from(new Set(group.map((f) => f.doc_category!))).sort(
        (x, y) => (getCategoryInfo(x)?.order ?? 9) - (getCategoryInfo(y)?.order ?? 9)
      )
      if (categories.length < 2) continue
      const ids = new Set(group.map((f) => f.id))
      const groupEdges = used.filter((e) => ids.has(e.a.id) && ids.has(e.b.id))
      const reasons: string[] = []
      for (const e of groupEdges) for (const r of e.conn.reasons) if (!reasons.includes(r)) reasons.push(r)
      const sorted = [...group].sort(
        (x, y) => (getCategoryInfo(x.doc_category)?.order ?? 9) - (getCategoryInfo(y.doc_category)?.order ?? 9)
      )
      suggestions.push({
        id: sorted.map((f) => f.id).join("|"),
        fileIds: sorted.map((f) => f.id),
        developerName: group[0].developer_name,
        reasons: reasons.slice(0, 6),
        strongLinks: groupEdges.filter((e) => e.conn.strong).length,
        categories,
        latestDate: group.map((f) => f.batch_date || "").sort().at(-1) || null,
      })
    }
  }
  return suggestions.sort(
    (x, y) =>
      y.strongLinks - x.strongLinks ||
      y.categories.length - x.categories.length ||
      (y.latestDate || "").localeCompare(x.latestDate || "")
  )
}

// ---------------------------------------------------------------------------
// Group -> Cheque Verification record
// ---------------------------------------------------------------------------

export interface GroupDraft {
  invoice_number: string
  invoice_date: string
  commission_amount: string
  voucher_number: string
  cheque_number: string
  cheque_bank: string
  cheque_date: string
  cheque_amount: string
  withholding_tax: string
  deposit_bank: string
  deposit_reference_no: string
  deposit_amount: string
  deposit_date: string
  remarks: string
}

export type GroupDraftField = keyof GroupDraft

function byCategory(files: CollectorUploadFile[], category: CollectorDocCategory): CollectorUploadFile[] {
  return files.filter((f) => f.doc_category === category)
}

function firstValue<T>(files: CollectorUploadFile[], pick: (f: CollectorUploadFile) => T | null | undefined): T | null {
  for (const f of files) {
    const v = pick(f)
    if (v !== null && v !== undefined && v !== "") return v
  }
  return null
}

function money(n: number | null): string {
  return n === null || n === undefined ? "" : String(Math.round(Number(n) * 100) / 100)
}

/** Total of the distinct deposit slips (the same slip photographed twice is counted once). */
function depositTotal(deposits: CollectorUploadFile[]): number | null {
  const seen = new Set<string>()
  let total = 0
  let any = false
  for (const f of deposits) {
    const amt = Number(f.deposit_amount ?? f.amount)
    if (!Number.isFinite(amt) || amt <= 0) continue
    const key = normalizeDocNumber(f.deposit_reference) || `${amt.toFixed(2)}|${f.deposit_date || ""}`
    if (seen.has(key)) continue
    seen.add(key)
    total += amt
    any = true
  }
  return any ? Math.round(total * 100) / 100 : null
}

/** Pre-fills the group form from the files' AI readings. */
export function buildGroupDraft(files: CollectorUploadFile[]): GroupDraft {
  const invoices = byCategory(files, "invoice")
  const vouchers = byCategory(files, "check_voucher")
  const cheques = byCategory(files, "cheque")
  const deposits = byCategory(files, "deposit_slip")
  const forms2307 = byCategory(files, "doc_2307")
  const chequeSources = [...cheques, ...vouchers, ...deposits]

  const invoiceNumbers = Array.from(
    new Set(
      [
        ...invoices.map((f) => f.invoice_number || f.reference_number),
        ...(invoices.length === 0 ? vouchers.map((f) => f.invoice_number) : []),
      ].filter(Boolean) as string[]
    )
  )
  const earliestDay = files.map((f) => f.batch_date || "").filter(Boolean).sort()[0] || ""

  const commission =
    invoices.length > 0
      ? invoices.reduce((sum, f) => sum + (Number(f.gross_amount ?? f.amount) || 0), 0) || null
      : firstValue(vouchers, (f) => f.gross_amount)
  const chequeAmount =
    firstValue(cheques, (f) => f.check_amount ?? f.amount) ??
    firstValue(vouchers, (f) => f.check_amount ?? f.net_amount) ??
    null
  const withholding = firstValue(vouchers, (f) => f.withholding_tax) ?? firstValue(forms2307, (f) => f.withholding_tax ?? f.amount)

  return {
    invoice_number: invoiceNumbers.join(", "),
    invoice_date: firstValue(invoices, (f) => f.document_date) || firstValue(vouchers, (f) => f.document_date) || earliestDay,
    commission_amount: money(commission),
    voucher_number: firstValue(vouchers, (f) => f.voucher_number || f.reference_number) || "",
    cheque_number: firstValue(chequeSources, (f) => f.check_number) || "",
    cheque_bank: firstValue(chequeSources, (f) => f.check_bank) || "",
    cheque_date: firstValue([...cheques, ...vouchers], (f) => f.check_date) || "",
    cheque_amount: money(chequeAmount),
    withholding_tax: money(withholding),
    deposit_bank: firstValue(deposits, (f) => f.deposit_bank) || "",
    deposit_reference_no: firstValue(deposits, (f) => f.deposit_reference) || "",
    deposit_amount: money(depositTotal(deposits)),
    deposit_date: firstValue(deposits, (f) => f.deposit_date ?? f.document_date) || "",
    remarks: "",
  }
}

export function parseMoney(value: string | null | undefined): number | null {
  if (value === null || value === undefined) return null
  const cleaned = String(value).replace(/[^0-9.\-]/g, "")
  if (!cleaned) return null
  const n = Number.parseFloat(cleaned)
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null
}

export interface GroupCheck {
  level: "ok" | "warn"
  text: string
}

/** Amount checks shown while reviewing a group (they never block saving). */
export function checkGroupDraft(draft: GroupDraft, files: CollectorUploadFile[]): GroupCheck[] {
  const checks: GroupCheck[] = []
  const commission = parseMoney(draft.commission_amount)
  const cheque = parseMoney(draft.cheque_amount)
  const ewt = parseMoney(draft.withholding_tax) ?? 0
  const deposit = parseMoney(draft.deposit_amount)

  if (cheque !== null && deposit !== null) {
    checks.push(
      Math.abs(cheque - deposit) <= 0.01
        ? { level: "ok", text: `Check and deposit match (${formatPeso(cheque)})` }
        : { level: "warn", text: `Check ${formatPeso(cheque)} and deposit ${formatPeso(deposit)} differ by ${formatPeso(Math.abs(cheque - deposit))}` }
    )
  }
  if (commission !== null && cheque !== null) {
    const expected = Math.round((commission - ewt) * 100) / 100
    checks.push(
      Math.abs(expected - cheque) <= 1
        ? {
            level: "ok",
            text: ewt > 0 ? `Invoice ${formatPeso(commission)} less EWT ${formatPeso(ewt)} = check ${formatPeso(cheque)}` : `Invoice and check match (${formatPeso(cheque)})`,
          }
        : {
            level: "warn",
            text: `Invoice ${formatPeso(commission)}${ewt > 0 ? ` less EWT ${formatPeso(ewt)}` : ""} is ${formatPeso(expected)}, but the check is ${formatPeso(cheque)}`,
          }
    )
  }

  const developers = new Set(files.map((f) => developerKey(f)))
  if (developers.size > 1) checks.push({ level: "warn", text: "These files were uploaded under different developers" })
  const unsorted = files.filter((f) => !getCategoryInfo(f.doc_category)?.txColumn)
  if (unsorted.length > 0) {
    checks.push({
      level: "warn",
      text: `${unsorted.length} file${unsorted.length === 1 ? " is" : "s are"} "Other" or not read yet: choose what ${unsorted.length === 1 ? "it is" : "they are"} first`,
    })
  }
  const notRead = files.filter((f) => f.status !== "completed")
  if (notRead.length > 0) {
    checks.push({ level: "warn", text: `${notRead.length} file${notRead.length === 1 ? " was" : "s were"} not read by the AI: check ${notRead.length === 1 ? "it" : "them"} yourself` })
  }
  return checks
}

/** Same rule as the rest of Cheque Verification: the check should equal the invoice less EWT, and the deposit the check. */
export function hasAmountDiscrepancy(draft: GroupDraft): boolean {
  const commission = parseMoney(draft.commission_amount)
  const cheque = parseMoney(draft.cheque_amount)
  const deposit = parseMoney(draft.deposit_amount)
  const ewt = parseMoney(draft.withholding_tax) ?? 0
  if (commission !== null && cheque !== null && Math.abs(commission - ewt - cheque) > 1) return true
  if (cheque !== null && deposit !== null && Math.abs(cheque - deposit) > 0.01) return true
  return false
}

/** File URLs per Cheque Verification attachment column. */
export function attachmentColumnsFor(files: CollectorUploadFile[]): Record<CollectorTxAttachmentColumn, string[]> {
  const out: Record<CollectorTxAttachmentColumn, string[]> = {
    invoice_photo_urls: [],
    voucher_photo_urls: [],
    cheque_photo_urls: [],
    deposit_slip_urls: [],
    doc_2307_photo_urls: [],
  }
  for (const f of files) {
    const col = getCategoryInfo(f.doc_category)?.txColumn
    if (col && !out[col].includes(f.file_url)) out[col].push(f.file_url)
  }
  return out
}

export const TX_ATTACHMENT_COLUMNS: CollectorTxAttachmentColumn[] = [
  "invoice_photo_urls",
  "voucher_photo_urls",
  "cheque_photo_urls",
  "deposit_slip_urls",
  "doc_2307_photo_urls",
]

const WORKFLOW_RANK: Record<CollectorWorkflowStatus, number> = {
  returned: 0,
  invoice_issued: 1,
  cheque_collected: 2,
  deposited: 3,
  verified: 4,
  converted_to_sale: 5,
}

export function workflowForEvidence(evidence: { deposit: boolean; cheque: boolean }): CollectorWorkflowStatus {
  return evidence.deposit ? "deposited" : evidence.cheque ? "cheque_collected" : "invoice_issued"
}

export function chequeStatusFor(status: CollectorWorkflowStatus): ChequeStatus {
  return status === "verified" || status === "converted_to_sale" ? "verified" : status === "deposited" ? "deposited" : "pending"
}

export interface GroupActor {
  uuid: string
  name: string
  /** super_admin / admin may set the voucher no. on a record (same rule as the Review screen) */
  canSetVoucherNo: boolean
}

export interface GroupDeveloper {
  developer_tin_id: string | null
  developer_name: string | null
  developer_tin: string | null
  developer_substreet_street_brgy: string | null
  developer_district_city_zip: string | null
}

function text(v: string): string | null {
  const s = v.trim()
  return s ? s : null
}

function groupRemarks(draft: GroupDraft, files: CollectorUploadFile[], actor: GroupActor, verb = "Grouped from"): string {
  const parts: string[] = []
  if (draft.invoice_number.trim()) parts.push(`Invoice #${draft.invoice_number.trim()}`)
  if (!actor.canSetVoucherNo && draft.voucher_number.trim()) parts.push(`CV #${draft.voucher_number.trim()}`)
  if (draft.withholding_tax.trim()) parts.push(`EWT ${formatPeso(parseMoney(draft.withholding_tax))}`)
  const own = draft.remarks.trim()
  const head = parts.join(" · ")
  const source = `${verb} ${files.length} collector upload${files.length === 1 ? "" : "s"}`
  return [head, own, source].filter(Boolean).join(" · ")
}

function earliest(values: Array<string | null | undefined>): string | null {
  return (values.filter(Boolean) as string[]).sort()[0] || null
}

/** Insert payload for a NEW Cheque Verification record made from a group of files. */
export function buildNewRecordPayload(input: {
  draft: GroupDraft
  files: CollectorUploadFile[]
  developer: GroupDeveloper
  actor: GroupActor
  nowIso: string
}): Record<string, unknown> {
  const { draft, files, developer, actor, nowIso } = input
  const urls = attachmentColumnsFor(files)
  const invoices = byCategory(files, "invoice")
  const chequeFiles = [...byCategory(files, "cheque"), ...byCategory(files, "check_voucher")]
  const depositFiles = byCategory(files, "deposit_slip")
  const first = [...files].sort((a, b) => a.created_at.localeCompare(b.created_at))[0]
  const invoiceCollector = invoices[0] || first

  const chequeNo = text(draft.cheque_number)
  const chequeAmount = parseMoney(draft.cheque_amount)
  const depositRef = text(draft.deposit_reference_no)
  const depositAmount = parseMoney(draft.deposit_amount)
  const depositBank = text(draft.deposit_bank)
  const hasDeposit = urls.deposit_slip_urls.length > 0 || Boolean(depositBank || depositRef) || depositAmount !== null
  const hasCheque =
    urls.cheque_photo_urls.length > 0 || urls.voucher_photo_urls.length > 0 || Boolean(chequeNo) || chequeAmount !== null
  const status = workflowForEvidence({ deposit: hasDeposit, cheque: hasCheque })
  const invoiceDate = text(draft.invoice_date) || earliest(files.map((f) => f.batch_date)) || nowIso.slice(0, 10)

  return {
    workflow_status: status,
    cheque_status: chequeStatusFor(status),
    assigned_area: files.find((f) => f.assigned_area)?.assigned_area || null,
    ...developer,
    invoice_photo_urls: urls.invoice_photo_urls,
    invoice_date: invoiceDate,
    commission_amount: parseMoney(draft.commission_amount),
    invoice_remarks: groupRemarks(draft, files, actor),
    invoice_ocr_data: {
      collector_upload_group: {
        file_ids: files.map((f) => f.id),
        grouped_at: nowIso,
        grouped_by: actor.name,
        withholding_tax: parseMoney(draft.withholding_tax),
        invoice_number: text(draft.invoice_number),
        voucher_number: text(draft.voucher_number),
      },
    },
    invoice_collected_by_uuid: invoiceCollector?.collector_uuid || null,
    invoice_collected_by_name: invoiceCollector?.collector_name || null,
    invoice_date_collected: invoiceCollector?.batch_date || invoiceDate,
    invoice_captured_at: invoiceCollector?.created_at || nowIso,
    ...(actor.canSetVoucherNo ? { voucher_number: text(draft.voucher_number) } : {}),
    cheque_photo_urls: urls.cheque_photo_urls,
    voucher_photo_urls: urls.voucher_photo_urls,
    doc_2307_photo_urls: urls.doc_2307_photo_urls,
    cheque_number: chequeNo,
    cheque_bank: text(draft.cheque_bank),
    cheque_date: text(draft.cheque_date),
    cheque_amount: chequeAmount,
    amount_discrepancy: hasAmountDiscrepancy(draft),
    ...(hasCheque
      ? {
          cheque_collected_by_uuid: chequeFiles[0]?.collector_uuid || first?.collector_uuid || null,
          cheque_collected_by_name: chequeFiles[0]?.collector_name || first?.collector_name || null,
          cheque_date_collected: chequeFiles[0]?.batch_date || null,
          cheque_captured_at: chequeFiles[0]?.created_at || nowIso,
        }
      : {}),
    deposit_slip_urls: urls.deposit_slip_urls,
    deposit_bank: depositBank,
    deposit_reference_no: depositRef,
    deposit_amount: depositAmount,
    deposit_date: text(draft.deposit_date),
    ...(hasDeposit
      ? {
          deposited_by_uuid: depositFiles[0]?.collector_uuid || first?.collector_uuid || null,
          deposited_by_name: depositFiles[0]?.collector_name || first?.collector_name || null,
          deposited_at: depositFiles[0]?.created_at || nowIso,
        }
      : {}),
    is_deleted: false,
  }
}

/**
 * Update payload that adds files to an EXISTING record: attachments are appended, empty fields are
 * filled from the form (filled ones are kept), and the status only moves forward.
 */
export function buildMergePayload(input: {
  record: CollectorTransaction
  draft: GroupDraft
  files: CollectorUploadFile[]
  actor: GroupActor
  nowIso: string
}): Record<string, unknown> {
  const { record, draft, files, actor, nowIso } = input
  const urls = attachmentColumnsFor(files)
  const update: Record<string, unknown> = { updated_at: nowIso }

  for (const col of TX_ATTACHMENT_COLUMNS) {
    const existing = (record[col] as string[] | null) || []
    const added = urls[col].filter((u) => !existing.includes(u))
    if (added.length > 0) update[col] = [...existing, ...added]
  }

  const fillText = (column: keyof CollectorTransaction, value: string) => {
    const v = text(value)
    if (v && !record[column]) update[column as string] = v
  }
  const fillMoney = (column: keyof CollectorTransaction, value: string) => {
    const v = parseMoney(value)
    if (v !== null && (record[column] === null || record[column] === undefined)) update[column as string] = v
  }
  fillMoney("commission_amount", draft.commission_amount)
  if (actor.canSetVoucherNo) fillText("voucher_number", draft.voucher_number)
  fillText("cheque_number", draft.cheque_number)
  fillText("cheque_bank", draft.cheque_bank)
  fillText("cheque_date", draft.cheque_date)
  fillMoney("cheque_amount", draft.cheque_amount)
  fillText("deposit_bank", draft.deposit_bank)
  fillText("deposit_reference_no", draft.deposit_reference_no)
  fillMoney("deposit_amount", draft.deposit_amount)
  fillText("deposit_date", draft.deposit_date)

  const note = groupRemarks(draft, files, actor, "Added")
  update.invoice_remarks = record.invoice_remarks ? `${record.invoice_remarks} · ${note}` : note

  const prevGroup = (record.invoice_ocr_data as Record<string, any> | null)?.collector_upload_group
  update.invoice_ocr_data = {
    ...(record.invoice_ocr_data || {}),
    collector_upload_group: {
      ...(prevGroup || {}),
      file_ids: Array.from(new Set([...(prevGroup?.file_ids || []), ...files.map((f) => f.id)])),
      last_added_at: nowIso,
      last_added_by: actor.name,
    },
  }

  // Status moves forward only (never undoes Verified / Converted)
  const merged = (col: CollectorTxAttachmentColumn) => ((update[col] as string[] | undefined) || (record[col] as string[] | null) || []).length
  const val = (column: keyof CollectorTransaction) => (column in update ? update[column as string] : record[column])
  const hasDeposit = merged("deposit_slip_urls") > 0 || Boolean(val("deposit_bank") || val("deposit_reference_no")) || val("deposit_amount") !== null
  const hasCheque =
    merged("cheque_photo_urls") > 0 || merged("voucher_photo_urls") > 0 || Boolean(val("cheque_number")) || val("cheque_amount") !== null
  const evidenceStatus = workflowForEvidence({ deposit: hasDeposit, cheque: hasCheque })
  const current = record.workflow_status
  if (current !== "returned" && WORKFLOW_RANK[evidenceStatus] > WORKFLOW_RANK[current]) {
    update.workflow_status = evidenceStatus
    update.cheque_status = chequeStatusFor(evidenceStatus)
    const depositFiles = byCategory(files, "deposit_slip")
    const chequeFiles = [...byCategory(files, "cheque"), ...byCategory(files, "check_voucher")]
    if (evidenceStatus === "deposited" && !record.deposited_by_uuid && depositFiles[0]) {
      update.deposited_by_uuid = depositFiles[0].collector_uuid
      update.deposited_by_name = depositFiles[0].collector_name
      update.deposited_at = depositFiles[0].created_at
    }
    if (!record.cheque_collected_by_uuid && chequeFiles[0]) {
      update.cheque_collected_by_uuid = chequeFiles[0].collector_uuid
      update.cheque_collected_by_name = chequeFiles[0].collector_name
      update.cheque_captured_at = chequeFiles[0].created_at
    }
  }

  const draftForCheck: GroupDraft = {
    ...draft,
    commission_amount: String(val("commission_amount") ?? ""),
    cheque_amount: String(val("cheque_amount") ?? ""),
    deposit_amount: String(val("deposit_amount") ?? ""),
  }
  update.amount_discrepancy = hasAmountDiscrepancy(draftForCheck)
  return update
}

/** Update payload that takes one file's attachment back off a record (Ungroup). */
export function buildUngroupPayload(record: CollectorTransaction, fileUrl: string, nowIso: string): Record<string, unknown> {
  const update: Record<string, unknown> = { updated_at: nowIso }
  for (const col of TX_ATTACHMENT_COLUMNS) {
    const list = (record[col] as string[] | null) || []
    if (list.includes(fileUrl)) update[col] = list.filter((u) => u !== fileUrl)
  }
  return update
}
