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
  if (s.includes("voucher") || s.includes("commission") || s.includes("remittance") || s.includes("payment advice") || s.includes("disbursement"))
    return "check_voucher"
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
- Sales Invoice / Service Invoice (also an Official / Acknowledgement / Collection Receipt) issued BY Leuterio Realty & Brokerage TO the developer for the commission: Leuterio letterhead, invoice no., date, "sold to" / customer = the developer, particulars (often buyer, project, unit), VATable sales, VAT, less withholding tax, total amount due. Read amounts with their centavos exactly as written (e.g. 1,326.66, not 1326).
- Check Voucher (also called disbursement / payment voucher, commission voucher, "Agent Commission" statement, remittance / payment advice) issued BY the developer when paying Leuterio: the developer's letterhead or form, voucher no. (if any), date, payee / broker / agent = Leuterio Realty & Brokerage or its agent, particulars (often invoice numbers, buyers, projects, units, payment references), gross amount, less withholding tax (EWT), net amount, and the check details (bank, check no., date, amount). The check itself is often in the same photo. An "Agent Commission" sheet that lists references, amounts and a check number IS a Check Voucher, not Other.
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
/** Shows a check no. and the amounts paid, but nothing of a deposit: a developer's voucher / commission statement. */
function looksLikeVoucher(f: {
  check_number: string | null
  gross_amount: number | null
  withholding_tax: number | null
  net_amount: number | null
  amount: number | null
  deposit_amount: number | null
  deposit_bank: string | null
  deposit_reference: string | null
}): boolean {
  const amounts = [f.gross_amount, f.withholding_tax, f.net_amount, f.amount].some((v) => v !== null && v !== undefined && Number(v) > 0)
  return Boolean(f.check_number) && amounts && f.deposit_amount === null && !f.deposit_bank && !f.deposit_reference
}

/**
 * A better type for a file the AI filed as "Other" (or did not sort): a developer's commission statement with a
 * check no. and amounts is a Check Voucher. Null when there is nothing to suggest.
 */
export function suggestedCategory(file: CollectorUploadFile): CollectorDocCategory | null {
  if (file.status !== "completed" || (file.doc_category && file.doc_category !== "other")) return null
  if (categoryFromDocumentType(file.document_type) === "check_voucher") return "check_voucher"
  return looksLikeVoucher(file) ? "check_voucher" : null
}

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
  let category = categoryFromDocumentType(documentType)
  // A developer's commission statement / payment advice the AI called "Other": it shows the check no. and amounts
  if (category === "other" && looksLikeVoucher(fields)) category = "check_voucher"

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
// Matching: shared document numbers and amounts between files
// ---------------------------------------------------------------------------

interface NumberRef {
  key: string
  display: string
  label: string
  /** the file's own number (its invoice no., check no., voucher no., deposit ref.) rather than one it mentions */
  primary: boolean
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

function ownNumbers(file: CollectorUploadFile): Array<string | null> {
  switch (file.doc_category) {
    case "invoice":
      return [file.invoice_number, file.reference_number]
    case "check_voucher":
      return [file.voucher_number, file.reference_number, file.check_number]
    case "cheque":
      return [file.check_number, file.reference_number]
    case "deposit_slip":
      return [file.deposit_reference, file.reference_number]
    default:
      return [file.reference_number]
  }
}

function fileNumbers(file: CollectorUploadFile): NumberRef[] {
  const own = new Set(ownNumbers(file).map(normalizeDocNumber).filter(Boolean) as string[])
  const out: NumberRef[] = []
  const push = (value: string | null | undefined, label: string) => {
    const key = normalizeDocNumber(value)
    if (key && !out.some((n) => n.key === key)) out.push({ key, display: String(value).trim(), label, primary: own.has(key) })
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

export interface FileConnection {
  /** a shared document number (strong link) */
  strong: boolean
  reasons: string[]
}

/** Shared document numbers between two files (check / invoice / voucher no.). */
export function findConnection(a: CollectorUploadFile, b: CollectorUploadFile): FileConnection {
  const reasons: string[] = []
  const bNumbers = fileNumbers(b)
  for (const na of fileNumbers(a)) {
    const nb = bNumbers.find((n) => n.key === na.key)
    if (nb) reasons.push(`Same ${na.label === "document no." ? nb.label : na.label} ${na.display}`)
  }
  return { strong: reasons.length > 0, reasons }
}

function developerKey(file: CollectorUploadFile): string {
  return file.developer_tin_id || (file.developer_name || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim() || "?"
}

function dayDiff(a: string | null, b: string | null): number {
  if (!a || !b) return 0
  return Math.abs(new Date(`${a}T00:00:00Z`).getTime() - new Date(`${b}T00:00:00Z`).getTime()) / 86400000
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

function positive(v: number | null | undefined): number | null {
  const n = Number(v)
  return v !== null && v !== undefined && Number.isFinite(n) && n > 0 ? n : null
}

// ---- amounts of a set of files ------------------------------------------------

export interface AmountSummary {
  /** total of the distinct invoices (the same invoice photographed twice counts once) */
  invoiceTotal: number | null
  invoiceCount: number
  /** total of the distinct checks (from the check photos, else from the vouchers) */
  paid: number | null
  chequeCount: number
  deposit: number | null
  /** gross amount on the check voucher(s) */
  voucherGross: number | null
  /** EWT stated on the check voucher(s), else on the 2307(s) */
  knownEwt: number | null
  /** "Less: withholding tax" written on the invoice(s) */
  invoiceEwt: number | null
}

/** Sums the amounts of distinct documents: files with the same number (or no number) are the same document. */
function distinctSum(
  files: CollectorUploadFile[],
  keyOf: (f: CollectorUploadFile) => string | null,
  amountOf: (f: CollectorUploadFile) => number | null
): { total: number | null; count: number } {
  const seen = new Set<string>()
  let total = 0
  let count = 0
  for (const f of files) {
    const amt = positive(amountOf(f))
    if (amt === null) continue
    const key = keyOf(f)
    if (key) {
      if (seen.has(key)) continue
      seen.add(key)
    }
    total += amt
    count++
  }
  return { total: count > 0 ? round2(total) : null, count }
}

export function summarizeAmounts(files: CollectorUploadFile[]): AmountSummary {
  const invoices = byCategory(files, "invoice")
  const vouchers = byCategory(files, "check_voucher")
  const cheques = byCategory(files, "cheque")
  const forms2307 = byCategory(files, "doc_2307")

  const inv = distinctSum(
    invoices,
    (f) => normalizeDocNumber(f.invoice_number || f.reference_number),
    (f) => f.gross_amount ?? f.amount
  )
  const voucherKey = (f: CollectorUploadFile) => normalizeDocNumber(f.voucher_number || f.reference_number) || normalizeDocNumber(f.check_number)
  // the check photos' amounts; the vouchers' when no check photo shows one
  const fromCheques = distinctSum(cheques, (f) => normalizeDocNumber(f.check_number), (f) => f.check_amount ?? f.amount)
  const chq =
    fromCheques.total !== null
      ? fromCheques
      : distinctSum(vouchers, (f) => normalizeDocNumber(f.check_number) || voucherKey(f), (f) => f.net_amount ?? f.check_amount ?? f.amount)
  const gross = distinctSum(vouchers, voucherKey, (f) => f.gross_amount)
  const voucherEwt = distinctSum(vouchers, voucherKey, (f) => f.withholding_tax)
  const ewt2307 = distinctSum(forms2307, () => null, (f) => f.withholding_tax ?? f.amount)
  const invEwt = distinctSum(invoices, (f) => normalizeDocNumber(f.invoice_number || f.reference_number), (f) => f.withholding_tax)

  return {
    invoiceTotal: inv.total,
    invoiceCount: inv.count,
    paid: chq.total,
    chequeCount: chq.count,
    deposit: depositTotal(byCategory(files, "deposit_slip")),
    voucherGross: gross.total,
    knownEwt: voucherEwt.total ?? ewt2307.total,
    invoiceEwt: invEwt.total,
  }
}

// ---- invoice vs check: withholding tax ------------------------------------------

/** EWT rates developers withhold on a broker's commission, most common first. */
export const EWT_RATES = [0.1, 0.15, 0.05, 0.02, 0.01] as const
const VAT_DIVISOR = 1.12

/** An invoice and a check this close (in pesos) are probably the same amount with the centavos misread. */
export const NEAR_AMOUNT = 2

export interface PaymentExplanation {
  /**
   * exact: paid the invoice total · known: less the EWT on the voucher / 2307 · invoice_ewt: less the EWT written on
   * the invoice · rate: less a standard EWT rate · near: within ₱2 (centavos probably misread)
   */
  kind: "exact" | "known" | "invoice_ewt" | "rate" | "near"
  /** invoice total less the amount paid */
  ewt: number
  rate: number | null
  netOfVat: boolean
  text: string
}

/**
 * How a payment relates to an invoice total: the same amount, the total less the EWT stated on the voucher / 2307,
 * or the total less a standard EWT rate (on the amount with or without VAT). `tolerance` absorbs centavo rounding.
 */
export function explainPayment(
  invoiceTotal: number | null,
  paid: number | null,
  opts: {
    knownEwt?: number | null
    invoiceEwt?: number | null
    tolerance?: number
    paidLabel?: string
    rates?: readonly number[]
    /** also accept amounts this many pesos apart (kind "near") */
    near?: number
  } = {}
): PaymentExplanation | null {
  const tol = opts.tolerance ?? 0.1
  const label = opts.paidLabel || "check"
  if (invoiceTotal === null || paid === null || !(invoiceTotal > 0) || !(paid > 0)) return null
  const diff = round2(invoiceTotal - paid)
  if (Math.abs(diff) <= tol) {
    return { kind: "exact", ewt: 0, rate: null, netOfVat: false, text: `Invoice ${formatPeso(invoiceTotal)} = ${label} ${formatPeso(paid)}` }
  }
  const near = () =>
    opts.near && Math.abs(diff) <= opts.near
      ? {
          kind: "near" as const,
          ewt: 0,
          rate: null,
          netOfVat: false,
          text: `Invoice ${formatPeso(invoiceTotal)} ≈ ${label} ${formatPeso(paid)} (${formatPeso(Math.abs(diff))} apart: centavos probably misread)`,
        }
      : null
  if (diff < 0) return near()
  const invEwt = positive(opts.invoiceEwt)
  if (invEwt !== null && Math.abs(diff - invEwt) <= Math.max(tol, 1)) {
    return {
      kind: "invoice_ewt",
      ewt: diff,
      rate: null,
      netOfVat: false,
      text: `Invoice ${formatPeso(invoiceTotal)} less its EWT ${formatPeso(invEwt)} = ${label} ${formatPeso(paid)}`,
    }
  }
  const known = positive(opts.knownEwt)
  if (known !== null && Math.abs(diff - known) <= tol) {
    return {
      kind: "known",
      ewt: diff,
      rate: null,
      netOfVat: false,
      text: `Invoice ${formatPeso(invoiceTotal)} less EWT ${formatPeso(known)} = ${label} ${formatPeso(paid)}`,
    }
  }
  for (const rate of opts.rates || EWT_RATES) {
    for (const netOfVat of [true, false]) {
      const base = netOfVat ? invoiceTotal / VAT_DIVISOR : invoiceTotal
      if (Math.abs(diff - base * rate) <= tol) {
        return {
          kind: "rate",
          ewt: diff,
          rate,
          netOfVat,
          text: `Invoice ${formatPeso(invoiceTotal)} less ${Math.round(rate * 100)}% EWT${netOfVat ? " (net of VAT)" : ""} ${formatPeso(diff)} = ${label} ${formatPeso(paid)}`,
        }
      }
    }
  }
  return near()
}

/** Why a set of files belongs together: shared numbers, and how the amounts add up. */
export function explainGroup(files: CollectorUploadFile[]): string[] {
  const reasons: string[] = []
  const add = (r: string) => {
    if (!reasons.includes(r)) reasons.push(r)
  }
  for (let i = 0; i < files.length; i++) {
    for (let j = i + 1; j < files.length; j++) for (const r of findConnection(files[i], files[j]).reasons) add(r)
  }
  const s = summarizeAmounts(files)
  const tol = 0.06 + 0.02 * Math.max(1, s.invoiceCount)
  if (s.voucherGross !== null && s.invoiceTotal !== null && Math.abs(s.voucherGross - s.invoiceTotal) <= tol) {
    add(`${s.invoiceCount > 1 ? `The ${s.invoiceCount} invoices add` : "The invoice adds"} up to the voucher's gross ${formatPeso(s.voucherGross)}`)
  }
  const payment = s.paid ?? s.deposit
  const pay = explainPayment(s.invoiceTotal, payment, {
    knownEwt: s.knownEwt,
    invoiceEwt: s.invoiceEwt,
    near: s.invoiceCount === 1 ? NEAR_AMOUNT : undefined,
    tolerance: tol,
    paidLabel: s.paid !== null ? (s.chequeCount > 1 ? `the ${s.chequeCount} checks` : "check") : "deposit",
  })
  if (pay) add(s.invoiceCount > 1 ? pay.text.replace(/^Invoice /, `${s.invoiceCount} invoices `) : pay.text)
  if (s.paid !== null && s.deposit !== null && Math.abs(s.paid - s.deposit) <= 0.01 * Math.max(1, s.chequeCount)) {
    add(s.chequeCount > 1 ? `Deposit ${formatPeso(s.deposit)} = the ${s.chequeCount} checks` : `Deposit ${formatPeso(s.deposit)} = check`)
  }
  const forms2307 = byCategory(files, "doc_2307")
  const tax2307 = distinctSum(forms2307, () => null, (f) => f.withholding_tax ?? f.amount).total
  const ewt = positive(s.knownEwt !== null && byCategory(files, "check_voucher").length > 0 ? s.knownEwt : pay?.ewt)
  if (tax2307 !== null && ewt !== null && Math.abs(tax2307 - ewt) <= 0.1) add(`2307 tax withheld ${formatPeso(tax2307)} = EWT`)
  return reasons.slice(0, 8)
}

// ---- matching by hand: sort files, and show what could go with a selection ---------

/** The amount that identifies a file: an invoice's total, a check's amount, a voucher's net, a deposit, a 2307's tax. */
export function primaryAmount(f: CollectorUploadFile): number | null {
  switch (f.doc_category) {
    case "invoice":
      return positive(f.gross_amount ?? f.amount)
    case "cheque":
      return positive(f.check_amount ?? f.amount)
    case "check_voucher":
      return positive(f.check_amount ?? f.net_amount ?? f.amount)
    case "deposit_slip":
      return positive(f.deposit_amount ?? f.amount)
    case "doc_2307":
      return positive(f.withholding_tax ?? f.amount)
    default:
      return positive(f.amount ?? f.check_amount ?? f.deposit_amount ?? f.gross_amount ?? f.net_amount)
  }
}

/** The invoice no. a file carries (its own, or the first one a voucher lists). */
export function invoiceNumberOf(f: CollectorUploadFile): string | null {
  if (f.invoice_number) return f.invoice_number
  if (f.doc_category === "invoice") return f.reference_number
  const listed = (f.line_items || []).find((i) => i.invoice_number)?.invoice_number
  return listed || (f.related_numbers || []).find((r) => /invoice|\bor\b|receipt/i.test(r.label || ""))?.value || null
}

export function voucherNumberOf(f: CollectorUploadFile): string | null {
  return f.voucher_number || (f.doc_category === "check_voucher" ? f.reference_number : null)
}

/** The date printed on the document (invoice / check / deposit date). */
export function documentDateOf(f: CollectorUploadFile): string | null {
  return f.document_date || f.check_date || f.deposit_date || null
}

export interface MatchHint {
  /** a shared document number (otherwise an amount relation) */
  strong: boolean
  text: string
}

function ewtWords(e: PaymentExplanation): string {
  if (e.kind === "known") return "less the voucher's EWT"
  if (e.kind === "invoice_ewt") return "less the invoice's EWT"
  if (e.kind === "rate") return `less ${Math.round((e.rate || 0) * 100)}% EWT${e.netOfVat ? " (net of VAT)" : ""}`
  return "equal"
}

/**
 * For files the user ticked, which other pending files of the same developer could belong with them, and why:
 * a shared number, a check that pays the ticked invoice(s) (less EWT), an invoice that completes the ticked check,
 * a deposit of the same amount, a 2307 for the EWT, or simply the same amount.
 */
export function matchHintsForSelection(selected: CollectorUploadFile[], candidates: CollectorUploadFile[]): Map<string, MatchHint> {
  const hints = new Map<string, MatchHint>()
  if (selected.length === 0) return hints
  const selectedIds = new Set(selected.map((f) => f.id))
  const developers = new Set(selected.map(developerKey))
  const s = summarizeAmounts(selected)
  const payment = s.paid ?? s.deposit
  const paymentLabel = s.paid !== null ? "check" : "deposit"
  const ewt = s.knownEwt ?? explainPayment(s.invoiceTotal, payment, { tolerance: 0.1 + 0.02 * s.invoiceCount })?.ewt ?? null

  for (const f of candidates) {
    if (selectedIds.has(f.id) || f.group_id || f.is_deleted || !developers.has(developerKey(f))) continue
    const numberLink = selected.map((sel) => findConnection(f, sel).reasons[0]).find(Boolean)
    if (numberLink) {
      hints.set(f.id, { strong: true, text: numberLink })
      continue
    }
    const a = primaryAmount(f)
    if (a === null) continue
    const tol = 0.06 + 0.02 * (s.invoiceCount + 1)
    let text: string | null = null
    const cat = f.doc_category
    if (cat === "cheque" || cat === "check_voucher" || cat === "deposit_slip") {
      if (s.paid !== null && Math.abs(s.paid - a) <= 0.01) text = "Same amount as the ticked check"
      else if (s.deposit !== null && Math.abs(s.deposit - a) <= 0.01) text = "Same amount as the ticked deposit"
      else if (s.invoiceTotal !== null) {
        const e = explainPayment(s.invoiceTotal, a, {
          knownEwt: s.knownEwt,
          invoiceEwt: s.invoiceEwt,
          tolerance: tol,
          near: s.invoiceCount === 1 ? NEAR_AMOUNT : undefined,
        })
        if (e)
          text =
            e.kind === "exact"
              ? "Same amount as the ticked invoice total"
              : e.kind === "near"
                ? `≈ the ticked invoice (${formatPeso(Math.abs(s.invoiceTotal - a))} apart)`
                : `Ticked invoice${s.invoiceCount > 1 ? "s" : ""} ${ewtWords(e)} = this`
      }
    } else if (cat === "invoice" && payment !== null) {
      const total = round2((s.invoiceTotal ?? 0) + a)
      const withOthers = s.invoiceTotal !== null ? "With the ticked invoices, " : "This invoice "
      if (s.voucherGross !== null && Math.abs(total - s.voucherGross) <= tol) {
        text = `${withOthers}${s.invoiceTotal !== null ? "they add" : "adds"} up to the voucher's gross`
      } else {
        const invoiceEwt = (s.invoiceEwt ?? 0) + (positive(f.withholding_tax) ?? 0) || null
        const e = explainPayment(total, payment, {
          knownEwt: s.knownEwt,
          invoiceEwt,
          tolerance: tol,
          near: s.invoiceTotal === null ? NEAR_AMOUNT : undefined,
        })
        if (e)
          text =
            e.kind === "near"
              ? `≈ the ${paymentLabel} (${formatPeso(Math.abs(total - payment))} apart)`
              : e.kind === "exact"
                ? s.invoiceTotal !== null
                  ? `With the ticked invoices, they add up to the ${paymentLabel}`
                  : `Same amount as the ticked ${paymentLabel}`
                : `${withOthers}${ewtWords(e)} = the ${paymentLabel}`
      }
    } else if (cat === "doc_2307" && ewt !== null && ewt > 0 && Math.abs(ewt - a) <= 0.1) {
      text = "Tax withheld = the EWT"
    }
    if (!text) {
      const same = selected.find((sel) => {
        const b = primaryAmount(sel)
        return b !== null && Math.abs(a - b) <= 0.01
      })
      if (same) text = `Same amount ${formatPeso(a)}`
    }
    if (text) hints.set(f.id, { strong: false, text })
  }
  return hints
}

export type FileSortKey = "type" | "amount" | "check_no" | "invoice_no" | "voucher_no" | "date" | "uploaded" | "match"
export type SortDirection = "asc" | "desc"

export const FILE_SORT_OPTIONS: Array<{ key: FileSortKey; label: string }> = [
  { key: "type", label: "Type" },
  { key: "amount", label: "Amount" },
  { key: "check_no", label: "Check no." },
  { key: "invoice_no", label: "Invoice no." },
  { key: "voucher_no", label: "Voucher no." },
  { key: "date", label: "Document date" },
  { key: "uploaded", label: "Upload time" },
  { key: "match", label: "Matches for ticked files" },
]

/** Compares document numbers so that 0012 < 112 < 1000 and "CV-9" < "CV-10". */
function compareDocNumbers(a: string, b: string): number {
  const na = String(a).toUpperCase().replace(/[^A-Z0-9]/g, "").replace(/^0+(?=\d)/, "")
  const nb = String(b).toUpperCase().replace(/[^A-Z0-9]/g, "").replace(/^0+(?=\d)/, "")
  if (/^\d+$/.test(na) && /^\d+$/.test(nb)) return na.length - nb.length || (na < nb ? -1 : na > nb ? 1 : 0)
  return na.localeCompare(nb, undefined, { numeric: true })
}

/** Sorts files by one column; empty values always go last. "match" puts files that match the ticked ones first. */
export function sortFiles(
  files: CollectorUploadFile[],
  key: FileSortKey,
  dir: SortDirection = "asc",
  hints?: Map<string, MatchHint>
): CollectorUploadFile[] {
  const sign = dir === "asc" ? 1 : -1
  const typeOrder = (f: CollectorUploadFile) => getCategoryInfo(f.doc_category)?.order ?? 9
  const tie = (x: CollectorUploadFile, y: CollectorUploadFile) =>
    typeOrder(x) - typeOrder(y) || x.created_at.localeCompare(y.created_at) || x.id.localeCompare(y.id)
  const withEmptyLast = <T,>(get: (f: CollectorUploadFile) => T | null, cmp: (a: T, b: T) => number) => (x: CollectorUploadFile, y: CollectorUploadFile) => {
    const a = get(x)
    const b = get(y)
    if (a === null && b === null) return tie(x, y)
    if (a === null) return 1
    if (b === null) return -1
    return sign * cmp(a, b) || tie(x, y)
  }
  let cmp: (x: CollectorUploadFile, y: CollectorUploadFile) => number
  switch (key) {
    case "amount":
      cmp = withEmptyLast(primaryAmount, (a, b) => a - b)
      break
    case "check_no":
      cmp = withEmptyLast((f) => f.check_number || null, compareDocNumbers)
      break
    case "invoice_no":
      cmp = withEmptyLast(invoiceNumberOf, compareDocNumbers)
      break
    case "voucher_no":
      cmp = withEmptyLast(voucherNumberOf, compareDocNumbers)
      break
    case "date":
      cmp = withEmptyLast(documentDateOf, (a, b) => a.localeCompare(b))
      break
    case "uploaded":
      cmp = (x, y) => sign * x.created_at.localeCompare(y.created_at) || x.id.localeCompare(y.id)
      break
    case "match": {
      const rank = (f: CollectorUploadFile) => {
        const h = hints?.get(f.id)
        return h ? (h.strong ? 0 : 1) : 2
      }
      cmp = (x, y) => rank(x) - rank(y) || tie(x, y)
      break
    }
    default:
      cmp = (x, y) => sign * (typeOrder(x) - typeOrder(y)) || x.created_at.localeCompare(y.created_at) || x.id.localeCompare(y.id)
  }
  return [...files].sort(cmp)
}

// ---- auto-sort -----------------------------------------------------------------

/** Files linked by a shared number may be up to this many days apart. */
export const NUMBER_LINK_MAX_DAYS = 120
/** Files matched only by amounts may be up to this many days apart (a developer can pay weeks after the invoice). */
export const AMOUNT_LINK_MAX_DAYS = 45
/** A check is matched to its deposit slip within this many days. */
export const DEPOSIT_LINK_MAX_DAYS = 14
const MAX_DOCS_PER_PAYMENT = 5
/** One check paying several invoices is looked for among the invoices nearest in date only (sums match by chance otherwise). */
const MULTI_INVOICE_POOL = 24
/** EWT rates tried when several invoices add up to one check (fewer rates, fewer chance matches). */
const MULTI_INVOICE_RATES = [0.1, 0.15] as const
const SUBSET_SEARCH_BUDGET = 20000

export type MatchConfidence = "high" | "medium" | "low"
/** matched: invoice + payment · no_payment: invoice(s) without a check / deposit · no_invoice: payment without an invoice */
export type AutoGroupKind = "matched" | "no_payment" | "no_invoice"

export interface AutoGroup {
  /** the file ids joined (stable while the group is unchanged) */
  key: string
  fileIds: string[]
  developerName: string | null
  kind: AutoGroupKind
  confidence: MatchConfidence
  reasons: string[]
  latestDate: string | null
}

export interface AutoSortResult {
  /** groups of two or more files */
  groups: AutoGroup[]
  /** sorted files nothing matched yet (e.g. an invoice whose check has not come in) */
  unmatched: string[]
  /** "Other" or not read by the AI: a person has to say what they are first */
  needsAttention: string[]
}

/** A pending file the AI read and sorted into a kind that goes on a Cheque Verification record. */
export function isSortable(f: CollectorUploadFile): boolean {
  return !f.is_deleted && !f.group_id && f.status === "completed" && Boolean(getCategoryInfo(f.doc_category)?.txColumn)
}

const CONFIDENCE_RANK: Record<MatchConfidence, number> = { low: 0, medium: 1, high: 2 }
const lowerConfidence = (a: MatchConfidence, b: MatchConfidence): MatchConfidence => (CONFIDENCE_RANK[a] <= CONFIDENCE_RANK[b] ? a : b)

interface Comp {
  id: string
  files: CollectorUploadFile[]
  confidence: MatchConfidence
  notes: string[]
  dead: boolean
}

const has = (c: Comp, cat: CollectorDocCategory) => c.files.some((f) => f.doc_category === cat)
const hasCheque = (c: Comp) => has(c, "cheque") || has(c, "check_voucher")
const compDates = (c: Comp) => c.files.map((f) => f.batch_date || "").filter(Boolean).sort()

function compGap(a: Comp, b: Comp): number {
  const da = compDates(a)
  const db = compDates(b)
  if (da.length === 0 || db.length === 0) return 0
  // the closest pair of days between the two
  if (da[da.length - 1] >= db[0] && db[db.length - 1] >= da[0]) return 0
  return Math.min(dayDiff(da[da.length - 1], db[0]), dayDiff(db[db.length - 1], da[0]))
}

/** Subsets of `pool` (at most `maxSize`) whose values add up to something `test` accepts. */
function findSubsets<T>(
  pool: T[],
  value: (t: T) => number,
  bounds: { min: number; max: number; maxSize: number; minSize?: number },
  test: (sum: number, items: T[]) => number | null
): Array<{ items: T[]; score: number }> {
  const sorted = [...pool].sort((a, b) => value(b) - value(a))
  const suffix: number[] = new Array(sorted.length + 1).fill(0)
  for (let i = sorted.length - 1; i >= 0; i--) suffix[i] = suffix[i + 1] + value(sorted[i])
  const out: Array<{ items: T[]; score: number }> = []
  let nodes = 0
  const dfs = (start: number, items: T[], sum: number) => {
    if (++nodes > SUBSET_SEARCH_BUDGET || out.length >= 40) return
    if (items.length >= Math.max(1, bounds.minSize || 1) && sum >= bounds.min) {
      const score = test(sum, items)
      if (score !== null) out.push({ items: [...items], score })
    }
    if (items.length >= bounds.maxSize || sum + suffix[start] < bounds.min) return
    for (let j = start; j < sorted.length; j++) {
      const v = value(sorted[j])
      if (sum + v > bounds.max) continue
      items.push(sorted[j])
      dfs(j + 1, items, sum + v)
      items.pop()
    }
  }
  dfs(0, [], 0)
  return out
}

interface Candidate {
  anchor: Comp
  members: Comp[]
  score: number
}

/** How much worse another possible match may score and still make the chosen one doubtful. */
const RIVAL_MARGIN = 10

/**
 * Takes the best candidates first. When another way to match the same files is nearly as good (another check of the
 * same amount, another set of invoices that also adds up), the match is marked low confidence.
 */
function acceptCandidates(candidates: Candidate[], merge: (into: Comp, from: Comp[], c: MatchConfidence, note?: string) => void) {
  candidates.sort((a, b) => b.score - a.score || a.members.length - b.members.length)
  const used = new Set<string>()
  const free = (c: Candidate) => !used.has(c.anchor.id) && c.members.every((m) => !used.has(m.id))
  for (const cand of candidates) {
    if (!free(cand)) continue
    const rival = candidates.some(
      (o) =>
        o !== cand &&
        free(o) &&
        cand.score - o.score < RIVAL_MARGIN &&
        (o.anchor === cand.anchor || o.members.some((m) => cand.members.includes(m)))
    )
    const confidence: MatchConfidence = rival ? "low" : cand.score >= 88 && cand.members.length === 1 ? "high" : "medium"
    merge(cand.anchor, cand.members, confidence, rival ? "Other files also add up to this amount: make sure this is the right match" : undefined)
    used.add(cand.anchor.id)
    for (const m of cand.members) used.add(m.id)
  }
}

function sortGroupFiles(files: CollectorUploadFile[]): CollectorUploadFile[] {
  return [...files].sort(
    (x, y) =>
      (getCategoryInfo(x.doc_category)?.order ?? 9) - (getCategoryInfo(y.doc_category)?.order ?? 9) ||
      x.created_at.localeCompare(y.created_at) ||
      x.id.localeCompare(y.id)
  )
}

function sortDeveloperFiles(files: CollectorUploadFile[]): CollectorUploadFile[] {
  return [...files].sort(
    (x, y) =>
      (x.developer_name || "").localeCompare(y.developer_name || "") ||
      (getCategoryInfo(x.doc_category)?.order ?? 9) - (getCategoryInfo(y.doc_category)?.order ?? 9) ||
      x.created_at.localeCompare(y.created_at) ||
      x.id.localeCompare(y.id)
  )
}

/**
 * Sorts pending files into groups that each become one Cheque Verification record. Per developer:
 *  1. files that share a document number (a voucher listing the invoice nos., a deposit slip listing the check no.);
 *  2. a deposit slip with the check(s) it deposits (equal amounts);
 *  3. a check / voucher / deposit with the invoice(s) it pays: the same total, the total less the EWT on the voucher,
 *     or the total less a standard EWT rate; one check may pay several invoices;
 *  4. a 2307 with the group whose EWT it certifies.
 * Accounting reviews every group before it is moved.
 */
export function autoSortFiles(files: CollectorUploadFile[]): AutoSortResult {
  const pending = files.filter((f) => !f.is_deleted && !f.group_id)
  const needsAttention = sortDeveloperFiles(pending.filter((f) => !isSortable(f))).map((f) => f.id)
  const byDeveloper = new Map<string, CollectorUploadFile[]>()
  for (const f of pending.filter(isSortable)) {
    const key = developerKey(f)
    byDeveloper.set(key, [...(byDeveloper.get(key) || []), f])
  }

  const groups: AutoGroup[] = []
  const unmatched: CollectorUploadFile[] = []

  for (const list of byDeveloper.values()) {
    // 1. Shared numbers
    const parent = new Map<string, string>(list.map((f) => [f.id, f.id]))
    const find = (id: string): string => {
      let root = id
      while (parent.get(root) !== root) root = parent.get(root)!
      parent.set(id, root)
      return root
    }
    const index = new Map<string, Array<{ file: CollectorUploadFile; ref: NumberRef }>>()
    for (const f of list) for (const ref of fileNumbers(f)) index.set(ref.key, [...(index.get(ref.key) || []), { file: f, ref }])
    for (const entries of index.values()) {
      if (entries.length < 2 || !entries.some((e) => e.ref.primary)) continue
      // A number many documents of one kind merely mention (an ATP / permit no. printed on every invoice) links nothing
      const mentions = new Map<string, number>()
      for (const e of entries) if (!e.ref.primary) mentions.set(e.file.doc_category || "", (mentions.get(e.file.doc_category || "") || 0) + 1)
      if (Math.max(0, ...mentions.values()) >= 3) continue
      const byDate = [...entries].sort((a, b) => (a.file.batch_date || "").localeCompare(b.file.batch_date || ""))
      for (let i = 1; i < byDate.length; i++) {
        if (dayDiff(byDate[i - 1].file.batch_date, byDate[i].file.batch_date) > NUMBER_LINK_MAX_DAYS) continue
        parent.set(find(byDate[i].file.id), find(byDate[i - 1].file.id))
      }
    }
    const compMap = new Map<string, Comp>()
    for (const f of list) {
      const root = find(f.id)
      if (!compMap.has(root)) compMap.set(root, { id: root, files: [], confidence: "high", notes: [], dead: false })
      compMap.get(root)!.files.push(f)
    }
    const comps = Array.from(compMap.values())
    const alive = () => comps.filter((c) => !c.dead)
    const merge = (into: Comp, from: Comp[], confidence: MatchConfidence, note?: string) => {
      for (const c of from) {
        into.files.push(...c.files)
        into.confidence = lowerConfidence(into.confidence, c.confidence)
        into.notes.push(...c.notes)
        c.dead = true
      }
      into.confidence = lowerConfidence(into.confidence, confidence)
      if (note && !into.notes.includes(note)) into.notes.push(note)
    }
    const summary = new Map<Comp, AmountSummary>()
    const sum = (c: Comp) => {
      if (!summary.has(c)) summary.set(c, summarizeAmounts(c.files))
      return summary.get(c)!
    }
    const resetSummaries = () => summary.clear()

    // 2. Deposit slips with the check(s) they deposit
    {
      const candidates: Candidate[] = []
      const payers = alive().filter((c) => hasCheque(c) && !has(c, "deposit_slip") && sum(c).paid !== null)
      for (const dep of alive().filter((c) => has(c, "deposit_slip") && !hasCheque(c))) {
        const target = sum(dep).deposit
        if (target === null) continue
        const pool = payers.filter((p) => compGap(dep, p) <= DEPOSIT_LINK_MAX_DAYS)
        for (const s of findSubsets(pool, (p) => sum(p).paid!, { min: target - 1, max: target + 1, maxSize: MAX_DOCS_PER_PAYMENT }, (total, items) =>
          Math.abs(total - target) <= 0.01 * items.length ? 100 - 4 * (items.length - 1) - Math.min(8, Math.max(...items.map((i) => compGap(dep, i))) / 2) : null
        )) {
          candidates.push({ anchor: dep, members: s.items, score: s.score })
        }
      }
      acceptCandidates(candidates, merge)
      resetSummaries()
    }

    // 3. Checks / vouchers / deposits with the invoice(s) they pay
    {
      const candidates: Candidate[] = []
      const invoiceOnly = alive().filter((c) => has(c, "invoice") && !hasCheque(c) && !has(c, "deposit_slip") && sum(c).invoiceTotal !== null)
      for (const pay of alive().filter((c) => !has(c, "invoice") && (hasCheque(c) || has(c, "deposit_slip")))) {
        const s = sum(pay)
        const amount = s.paid ?? s.deposit
        if (amount === null) continue
        const paidLabel = s.paid !== null ? "check" : "deposit"
        const max = Math.max(s.voucherGross ?? 0, amount / (1 - Math.max(...EWT_RATES))) + NEAR_AMOUNT
        const pool = invoiceOnly.filter((c) => compGap(pay, c) <= AMOUNT_LINK_MAX_DAYS && sum(c).invoiceTotal! <= max)
        const test = (total: number, items: Comp[]) => {
          const tol = 0.06 + 0.02 * items.length
          let score: number | null = null
          if (s.voucherGross !== null && Math.abs(total - s.voucherGross) <= tol) score = 95
          else {
            const invoiceEwt = summarizeAmounts(items.flatMap((c) => c.files)).invoiceEwt
            const e = explainPayment(total, amount, {
              knownEwt: s.knownEwt,
              invoiceEwt,
              tolerance: tol,
              paidLabel,
              rates: items.length > 1 ? MULTI_INVOICE_RATES : EWT_RATES,
              near: items.length === 1 ? NEAR_AMOUNT : undefined,
            })
            const ruleScore =
              e?.kind === "known" ? 92 : e?.kind === "exact" ? 90 : e?.kind === "invoice_ewt" ? 86 : e?.kind === "near" ? 72 : e?.rate === 0.1 || e?.rate === 0.15 ? 80 : 70
            // a voucher whose gross does not match these invoices probably pays others too
            if (e) score = ruleScore - (s.voucherGross !== null && e.kind !== "exact" && e.kind !== "near" ? 10 : 0)
          }
          if (score === null) return null
          return score - 6 * (items.length - 1) - Math.min(10, Math.max(...items.map((i) => compGap(pay, i))) / 3)
        }
        for (const c of pool) {
          const score = test(sum(c).invoiceTotal!, [c])
          if (score !== null) candidates.push({ anchor: pay, members: [c], score })
        }
        const near = [...pool].sort((a, b) => compGap(pay, a) - compGap(pay, b)).slice(0, MULTI_INVOICE_POOL)
        for (const f of findSubsets(near, (c) => sum(c).invoiceTotal!, { min: amount - 1, max, maxSize: MAX_DOCS_PER_PAYMENT, minSize: 2 }, test)) {
          candidates.push({ anchor: pay, members: f.items, score: f.score })
        }
      }
      acceptCandidates(candidates, merge)
      resetSummaries()
    }

    // 4. 2307s with the group whose EWT they certify
    for (const form of alive().filter((c) => c.files.every((f) => f.doc_category === "doc_2307"))) {
      const tax = distinctSum(form.files, () => null, (f) => f.withholding_tax ?? f.amount).total
      if (tax === null) continue
      const matches = alive().filter((c) => {
        if (c === form || !has(c, "invoice") || compGap(form, c) > AMOUNT_LINK_MAX_DAYS) return false
        const s = sum(c)
        const ewt = s.knownEwt ?? explainPayment(s.invoiceTotal, s.paid ?? s.deposit, { tolerance: 0.1 + 0.02 * s.invoiceCount })?.ewt ?? null
        return ewt !== null && ewt > 0 && Math.abs(ewt - tax) <= 0.1
      })
      if (matches.length === 1) {
        merge(matches[0], [form], "medium")
        resetSummaries()
      }
    }

    for (const c of alive()) {
      if (c.files.length === 1) {
        unmatched.push(c.files[0])
        continue
      }
      const sorted = sortGroupFiles(c.files)
      const paidDocs = hasCheque(c) || has(c, "deposit_slip")
      groups.push({
        key: sorted.map((f) => f.id).join("|"),
        fileIds: sorted.map((f) => f.id),
        developerName: sorted[0].developer_name,
        kind: has(c, "invoice") && paidDocs ? "matched" : has(c, "invoice") ? "no_payment" : "no_invoice",
        confidence: c.confidence,
        reasons: [...explainGroup(sorted), ...c.notes].slice(0, 8),
        latestDate: sorted.map((f) => f.batch_date || "").sort().at(-1) || null,
      })
    }
  }

  const kindRank: Record<AutoGroupKind, number> = { matched: 0, no_invoice: 1, no_payment: 2 }
  groups.sort(
    (a, b) =>
      kindRank[a.kind] - kindRank[b.kind] ||
      CONFIDENCE_RANK[b.confidence] - CONFIDENCE_RANK[a.confidence] ||
      (b.latestDate || "").localeCompare(a.latestDate || "") ||
      (a.developerName || "").localeCompare(b.developerName || "") ||
      a.key.localeCompare(b.key)
  )
  return { groups, unmatched: sortDeveloperFiles(unmatched).map((f) => f.id), needsAttention }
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
  const chequeSources = [...cheques, ...vouchers, ...deposits]
  const amounts = summarizeAmounts(files)

  const distinct = (values: Array<string | null | undefined>) => {
    const seen = new Set<string>()
    const out: string[] = []
    for (const v of values) {
      const s = (v || "").trim()
      const key = normalizeDocNumber(s) || s.toUpperCase()
      if (!s || seen.has(key)) continue
      seen.add(key)
      out.push(s)
    }
    return out
  }
  const invoiceNumbers = distinct([
    ...invoices.map((f) => f.invoice_number || f.reference_number),
    ...(invoices.length === 0 ? vouchers.map((f) => f.invoice_number) : []),
  ])
  const photoNumbers = distinct(cheques.map((f) => f.check_number))
  const chequeNumbers = photoNumbers.length > 0 ? photoNumbers : distinct(chequeSources.map((f) => f.check_number))
  const earliestDay = files.map((f) => f.batch_date || "").filter(Boolean).sort()[0] || ""

  const commission = invoices.length > 0 ? amounts.invoiceTotal : amounts.voucherGross
  const chequeAmount = amounts.paid
  // EWT: as stated on the voucher / 2307, else worked out when the invoice less a standard rate equals the check
  let withholding = amounts.knownEwt ?? amounts.invoiceEwt
  let remarks = ""
  if (withholding === null) {
    const e = explainPayment(commission, chequeAmount ?? amounts.deposit, { tolerance: 0.06 + 0.02 * Math.max(1, amounts.invoiceCount) })
    if (e && e.kind === "rate") {
      withholding = e.ewt
      remarks = `EWT worked out as invoice less ${chequeAmount !== null ? "check" : "deposit"} (${Math.round((e.rate || 0) * 100)}%${e.netOfVat ? " of the amount net of VAT" : ""})`
    }
  }

  return {
    invoice_number: invoiceNumbers.join(", "),
    invoice_date: firstValue(invoices, (f) => f.document_date) || firstValue(vouchers, (f) => f.document_date) || earliestDay,
    commission_amount: money(commission),
    voucher_number: firstValue(vouchers, (f) => f.voucher_number || f.reference_number) || "",
    cheque_number: chequeNumbers.join(", "),
    cheque_bank: firstValue(chequeSources, (f) => f.check_bank) || "",
    cheque_date: firstValue([...cheques, ...vouchers], (f) => f.check_date) || "",
    cheque_amount: money(chequeAmount),
    withholding_tax: money(withholding),
    deposit_bank: firstValue(deposits, (f) => f.deposit_bank) || "",
    deposit_reference_no: firstValue(deposits, (f) => f.deposit_reference) || "",
    deposit_amount: money(amounts.deposit),
    deposit_date: firstValue(deposits, (f) => f.deposit_date ?? f.document_date) || "",
    remarks,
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
  /** a one-click correction offered with the warning */
  fix?: { field: GroupDraftField; value: string; label: string }
}

/**
 * Amount checks shown while reviewing a group (they never block saving). Cheque Verification expects the invoice
 * amount to equal the check (Leuterio invoices are written for the amount received, after EWT).
 */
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
  const paid = cheque ?? deposit
  const paidLabel = cheque !== null ? "check" : "deposit"
  if (commission !== null && paid !== null) {
    const diff = round2(commission - paid)
    // with no invoice in the group the commission amount comes from the voucher's gross
    const hasInvoice = files.some((f) => f.doc_category === "invoice")
    const what = hasInvoice ? "Invoice" : "Voucher gross"
    const field = hasInvoice ? "invoice amount" : "commission amount"
    const useAmount = { field: "commission_amount" as GroupDraftField, value: money(paid), label: `Use the ${paidLabel} amount ${formatPeso(paid)}` }
    if (Math.abs(diff) <= 0.01) {
      checks.push({ level: "ok", text: `${hasInvoice ? "Invoice" : "Commission amount"} and ${paidLabel} match (${formatPeso(paid)})` })
    } else if (Math.abs(diff) <= NEAR_AMOUNT) {
      checks.push({
        level: "warn",
        text: `${what} ${formatPeso(commission)} and ${paidLabel} ${formatPeso(paid)} are ${formatPeso(Math.abs(diff))} apart: the AI probably misread the centavos. Check the ${hasInvoice ? "invoice" : "voucher"} photo.`,
        fix: useAmount,
      })
    } else if (ewt > 0 && Math.abs(diff - ewt) <= 1) {
      checks.push({
        level: "warn",
        text: `${what} ${formatPeso(commission)} is before EWT (${formatPeso(ewt)}); the ${paidLabel} is ${formatPeso(paid)}. Cheque Verification expects the ${field} to equal the ${paidLabel}.`,
        fix: useAmount,
      })
    } else {
      checks.push({
        level: "warn",
        text: `${what} ${formatPeso(commission)} and ${paidLabel} ${formatPeso(paid)} differ by ${formatPeso(Math.abs(diff))}`,
        // a voucher's gross is often a misread total; an invoice that differs may be in the wrong group, so no shortcut
        fix: hasInvoice ? undefined : useAmount,
      })
    }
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

/** Same rule as the Review screen of Cheque Verification: the invoice amount should equal the check. */
export function hasAmountDiscrepancy(draft: GroupDraft): boolean {
  const commission = parseMoney(draft.commission_amount)
  const cheque = parseMoney(draft.cheque_amount)
  return commission !== null && cheque !== null && Math.abs(cheque - commission) > 0.01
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
