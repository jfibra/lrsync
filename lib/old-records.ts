// Old Received / Old Releases: shared (server + browser) configuration.
//
// Both pages work like the Attachments Reader: each uploaded image / PDF is stored, read by AI and
// saved as one row. The two kinds differ only in their table, document types, fields and AI rules,
// which all live here so the reader page, the API route and the SQL (scripts/45) stay in step.

import { UNREADABLE_PROMPT_RULE } from "@/lib/reader-review"

export type OldRecordKind = "received" | "release"

export type OldFieldType = "text" | "number" | "date" | "rate"

export type OldFieldGroup = "document" | "sale" | "commission" | "tax" | "deposit"

export interface OldFieldSpec {
  /** Column name in the table and key in the AI's "fields" object */
  key: string
  label: string
  type: OldFieldType
  group: OldFieldGroup
  /** What the AI should put here */
  hint: string
}

export interface OldKeyField {
  label: string
  value: string
}

export interface OldLineItem {
  project: string | null
  unit: string | null
  reservation_date: string | null
  buyer: string | null
  agent: string | null
  tranche: string | null
  description: string | null
  amount: number | null
}

export type OldFieldValue = string | number | null

export interface OldRecordReading {
  document_type: string | null
  documents_found: string[]
  fields: Record<string, OldFieldValue>
  line_items: OldLineItem[]
  key_fields: OldKeyField[]
  summary: string | null
  raw_text: string | null
  /** Set when the AI could not read the file (status "unreadable"); null when it was read. */
  unreadable_reason: string | null
  reader_version: number
}

export interface OldRecordAnalyzeResponse {
  ok: boolean
  reading?: OldRecordReading
  model?: string | null
  error?: string
  /** true when the server stored the result on the record itself */
  saved?: boolean
  /** true when the failure is about the file (timeout / unusable answer), not the AI service */
  fileProblem?: boolean
}

/** A line shown inside one table cell: the first non-empty value per line is shown. */
export interface OldTableLine {
  key: string
  prefix?: string
  emphasis?: "strong" | "money" | "muted"
}

export interface OldTableColumn {
  header: string
  align?: "left" | "right"
  lines: OldTableLine[]
}

export interface OldRecordKindConfig {
  kind: OldRecordKind
  table: string
  title: string
  description: string
  /** S3 upload category (app/api/get-s3-upload-url) */
  storageCategory: "old-received" | "old-release"
  /** Prefix for notification log actions */
  logPrefix: string
  sqlScript: string
  docTypes: string[]
  fields: OldFieldSpec[]
  /** Extra text columns searched by the page's search box (besides the fields) */
  extraSearchColumns: string[]
  tableColumns: OldTableColumn[]
  /** Short "what is this file" line shown in the upload list */
  queueSummaryKeys: string[]
  promptContext: string
  promptRules: string[]
}

export const OLD_RECORDS_READER_VERSION = 2

// Leuterio Realty & Brokerage's own TIN. On BIR 2307 it is the PAYEE TIN, never the payor's.
export const LEUTERIO_TIN_DIGITS = "180422431"

const DEPOSIT_FIELDS: OldFieldSpec[] = [
  { key: "bank_name", label: "Bank", type: "text", group: "deposit", hint: "bank of the deposit slip / check / transfer (e.g. BDO, BPI, Metrobank, Security Bank)" },
  { key: "bank_branch", label: "Branch", type: "text", group: "deposit", hint: "bank branch, if printed or written" },
  { key: "account_name", label: "Account name", type: "text", group: "deposit", hint: "account name the money was deposited into" },
  { key: "account_number", label: "Account no.", type: "text", group: "deposit", hint: "account number deposited into, digits and dashes as printed" },
  { key: "deposit_date", label: "Deposit date", type: "date", group: "deposit", hint: "date of the deposit / transfer (machine validation or written date)" },
  { key: "deposit_amount", label: "Deposit amount", type: "number", group: "deposit", hint: "total amount deposited / transferred" },
  { key: "depositor_name", label: "Depositor", type: "text", group: "deposit", hint: "name of the depositor / sender" },
  { key: "deposit_reference", label: "Deposit ref. / txn no.", type: "text", group: "deposit", hint: "transaction, sequence, trace or validation number printed by the bank" },
  { key: "payment_method", label: "Payment method", type: "text", group: "deposit", hint: "Cash, Check, Online / Fund Transfer, InstaPay, PESONet, etc." },
  { key: "check_number", label: "Check no.", type: "text", group: "deposit", hint: "check number, if a check was deposited or issued" },
]

const RECEIVED_FIELDS: OldFieldSpec[] = [
  { key: "document_date", label: "Document date", type: "date", group: "document", hint: "main date printed on the document (voucher / OR / 2307 / deposit date)" },
  { key: "reference_number", label: "Reference no.", type: "text", group: "document", hint: "main document number: developer voucher no. (e.g. 0017812), OR / AR no., check no. or deposit transaction no." },
  { key: "developer_name", label: "Developer", type: "text", group: "sale", hint: "the real estate developer / payor company (e.g. 8990 Housing Development Corp.). Never Leuterio Realty & Brokerage" },
  { key: "project_name", label: "Project", type: "text", group: "sale", hint: "project / development name (e.g. Deca Homes Ormoc Gregoria)" },
  { key: "unit", label: "Unit", type: "text", group: "sale", hint: "unit / phase / block / lot as printed (e.g. Phase 3 Block 02 Lot 53)" },
  { key: "buyer_name", label: "Buyer", type: "text", group: "sale", hint: "buyer / client / purchaser name" },
  { key: "agent_name", label: "Agent", type: "text", group: "sale", hint: "sales agent named on the document, only if labeled as agent / salesperson" },
  { key: "reservation_date", label: "Reservation date", type: "date", group: "sale", hint: "reservation date of the sale" },
  { key: "tcp", label: "TCP", type: "number", group: "sale", hint: "total contract price, only if printed" },
  { key: "commission_tranche", label: "Commission tranche", type: "text", group: "commission", hint: "tranche / release label as printed (e.g. RF, EQ6, DP, 1st comm, Full)" },
  { key: "gross_commission", label: "Gross commission", type: "number", group: "commission", hint: "gross commission before VAT / withholding, only if printed" },
  { key: "vat_amount", label: "VAT", type: "number", group: "commission", hint: "VAT amount, only if printed" },
  { key: "withholding_tax", label: "Withholding tax", type: "number", group: "commission", hint: "withholding / EWT amount deducted, only if printed" },
  { key: "net_commission", label: "Net commission", type: "number", group: "commission", hint: "net commission (e.g. the 'Net Comm' column) for the sale" },
  { key: "amount", label: "Amount", type: "number", group: "commission", hint: "THE main money amount of this document: net commission on a voucher, deposit total on a deposit slip, amount on an OR, tax withheld on a 2307" },
  { key: "particulars", label: "Particulars", type: "text", group: "commission", hint: "payment description / purpose / particulars line, as printed" },
  { key: "payor_name", label: "Payor / received from", type: "text", group: "tax", hint: "who paid: on BIR 2307 the PAYOR (withholding agent, usually the developer); on an OR / AR the 'received from' party" },
  { key: "payor_tin", label: "Payor TIN", type: "text", group: "tax", hint: "payor's TIN, digits and dashes only" },
  { key: "payee_name", label: "Payee", type: "text", group: "tax", hint: "who was paid (usually Leuterio Realty & Brokerage)" },
  { key: "payee_tin", label: "Payee TIN", type: "text", group: "tax", hint: "payee's TIN, digits and dashes only" },
  { key: "atc_code", label: "ATC", type: "text", group: "tax", hint: "BIR 2307 ATC code (e.g. WC160)" },
  { key: "income_payment", label: "Income payment", type: "number", group: "tax", hint: "BIR 2307 amount of income payment (total for the quarter)" },
  { key: "tax_withheld", label: "Tax withheld", type: "number", group: "tax", hint: "BIR 2307 tax withheld (total for the quarter)" },
  { key: "period_from", label: "Period from", type: "date", group: "tax", hint: "BIR 2307 'For the Period From'" },
  { key: "period_to", label: "Period to", type: "date", group: "tax", hint: "BIR 2307 'For the Period To'" },
  ...DEPOSIT_FIELDS,
  { key: "check_bank", label: "Check bank", type: "text", group: "deposit", hint: "bank the deposited check is drawn on, if different from the deposit bank" },
]

const RELEASE_FIELDS: OldFieldSpec[] = [
  { key: "document_date", label: "Document date", type: "date", group: "document", hint: "main date printed on the document (slip 'Date', or the deposit date)" },
  { key: "reference_number", label: "Reference no.", type: "text", group: "document", hint: "main document number: the Leuterio voucher no., or the deposit transaction no. for a deposit slip" },
  { key: "voucher_number", label: "Voucher no.", type: "text", group: "document", hint: "Leuterio Commission Voucher / Commission Slip number exactly as printed (e.g. '17812 (3)')" },
  { key: "slip_type", label: "Slip type", type: "text", group: "document", hint: "slip 'Type' as printed: Non-VAT, VAT w/ Invoice, VAT w/o Invoice, VAT without Rate, W/o Invoice or Rate w/o Invoice" },
  { key: "developer_name", label: "Developer", type: "text", group: "sale", hint: "'Name of Developer' on the slip" },
  { key: "agent_name", label: "Agent", type: "text", group: "sale", hint: "'Agent' on the slip: the person the commission is released to" },
  { key: "project_name", label: "Project", type: "text", group: "sale", hint: "project name (from the slip 'Project' line, without the unit)" },
  { key: "unit", label: "Unit", type: "text", group: "sale", hint: "unit from 'Project: ... (Unit: ...)' or the developer voucher row" },
  { key: "buyer_name", label: "Client / buyer", type: "text", group: "sale", hint: "'Client Name' on the slip" },
  { key: "reservation_date", label: "Reservation date", type: "date", group: "sale", hint: "'Reservation Date' on the slip" },
  { key: "commission_status", label: "Commission status", type: "text", group: "sale", hint: "'Commission Status' on the slip (e.g. RF, 1st comm, Equity 39 of 48)" },
  { key: "released_from_developer", label: "Released from developer", type: "number", group: "commission", hint: "'Released from Developer'" },
  { key: "exclusive_of_vat", label: "Exclusive of VAT", type: "number", group: "commission", hint: "'Exclusive of VAT' / 'Less VAT' base, if printed" },
  { key: "rate_percent", label: "Rate (%)", type: "rate", group: "commission", hint: "'Rate (%)' as a number (e.g. 4.50)" },
  { key: "total_amount", label: "Total", type: "number", group: "commission", hint: "'Total' on the slip" },
  { key: "vat_amount", label: "VAT", type: "number", group: "commission", hint: "'VAT' / 'Less VAT' on the slip" },
  { key: "withholding_tax", label: "Withholding tax", type: "number", group: "commission", hint: "'Withholding Tax (x%)' on the slip" },
  { key: "net_commission", label: "Net commission", type: "number", group: "commission", hint: "'Net Comm.' on the slip: the amount released to the agent" },
  { key: "amount", label: "Amount", type: "number", group: "commission", hint: "THE main money amount of this document: Net Comm. on a slip, deposit total on a deposit slip" },
  { key: "developer_voucher_number", label: "Developer voucher no.", type: "text", group: "commission", hint: "number of the developer's voucher image attached on the slip (e.g. 0017812)" },
  { key: "commission_tranche", label: "Developer tranche", type: "text", group: "commission", hint: "'Commission Tranche' on the attached developer voucher row (e.g. RF, EQ6)" },
  ...DEPOSIT_FIELDS,
]

const COMMON_RULES = [
  "Deposit slips differ by bank and are often handwritten or machine-validated: read every part that is legible (printed form, handwriting, validation stamp / tape) and map it to the deposit fields. Put anything else on the slip (cash / check breakdown, denominations, teller, time) in key_fields.",
  "If the document has a table with rows (sales, buyers, units, amounts), put EVERY row in line_items. If there is exactly one row, also fill the matching fields from it.",
  "All money as plain numbers (no commas, no currency symbols). All dates as YYYY-MM-DD (two-digit years like 08/28/26 mean 2026). Use null when a value is not on the document. Do not guess or invent values.",
  "raw_text: transcribe all legible text of the document, top to bottom, one line per printed line (keep numbers exactly). At most about 3000 characters.",
]

export const OLD_RECORD_KINDS: Record<OldRecordKind, OldRecordKindConfig> = {
  received: {
    kind: "received",
    table: "old_received_records",
    title: "Old Received",
    description:
      "Upload old proof of commission received from developers: developer vouchers, deposit slips, BIR 2307 and ORs. Each file is size-reduced, stored and read by AI.",
    storageCategory: "old-received",
    logPrefix: "old_received",
    sqlScript: "scripts/45-create-old-received-and-release-records.sql",
    docTypes: [
      "Developer Commission Voucher",
      "Deposit Slip",
      "BIR 2307",
      "Official Receipt",
      "Acknowledgement Receipt",
      "Check",
      "Statement of Account",
      "Other",
    ],
    fields: RECEIVED_FIELDS,
    extraSearchColumns: [],
    tableColumns: [
      {
        header: "Document",
        lines: [
          { key: "reference_number", prefix: "#" },
          { key: "document_date", emphasis: "muted" },
        ],
      },
      {
        header: "Developer / Project",
        lines: [{ key: "developer_name", emphasis: "strong" }, { key: "project_name" }, { key: "unit", emphasis: "muted" }],
      },
      {
        header: "Buyer / Agent",
        lines: [{ key: "buyer_name", emphasis: "strong" }, { key: "agent_name", prefix: "Agent: ", emphasis: "muted" }],
      },
      {
        header: "Commission",
        align: "right",
        lines: [
          { key: "net_commission", emphasis: "money" },
          { key: "commission_tranche", prefix: "Tranche ", emphasis: "muted" },
          { key: "tax_withheld", prefix: "2307 tax ", emphasis: "muted" },
        ],
      },
      {
        header: "Deposit / Amount",
        align: "right",
        lines: [
          { key: "deposit_amount", emphasis: "money" },
          { key: "amount", emphasis: "money" },
          { key: "bank_name", emphasis: "muted" },
          { key: "deposit_date", emphasis: "muted" },
        ],
      },
    ],
    queueSummaryKeys: ["developer_name", "buyer_name", "net_commission", "deposit_amount", "amount"],
    promptContext: `These files are OLD proof of commission RECEIVED by Leuterio Realty & Brokerage (the broker, the PAYEE) from real estate developers. A file can be any of:
- Developer commission voucher / statement: developer letterhead (company, project, address, tel), a voucher / control number (e.g. 0017812), and a table with Project Name, Unit, Reservation Date, Buyer's Name, Agent, Commission Tranche, Net Comm. The table may be a pasted strip below the header.
- Bank deposit slip: the deposit of the commission into Leuterio's account (any bank, printed or handwritten, possibly with a machine validation).
- BIR Form 2307 (Certificate of Creditable Tax Withheld at Source): PAYEE = Leuterio Realty & Brokerage, PAYOR = the developer (withholding agent); period, ATC, income payments, tax withheld.
- Official Receipt / Acknowledgement Receipt issued by Leuterio for the commission received.
- A check, statement of account, or anything else related.
One file may show more than one of these (e.g. a voucher with its deposit slip): list them all in documents_found.`,
    promptRules: [
      "Leuterio Realty & Brokerage is the payee / receiver, never the developer or payor. Its TIN (180-422-431-000) is the payee_tin, never the payor_tin.",
      "On developer vouchers the 'Net Comm' column is net_commission; 'Commission Tranche' is commission_tranche.",
    ],
  },
  release: {
    kind: "release",
    table: "old_release_records",
    title: "Old Releases",
    description:
      "Upload old proof of commission released to agents: Leuterio commission vouchers / slips and deposit slips. Each file is size-reduced, stored and read by AI.",
    storageCategory: "old-release",
    logPrefix: "old_release",
    sqlScript: "scripts/45-create-old-received-and-release-records.sql",
    docTypes: [
      "Commission Voucher (Leuterio)",
      "Deposit Slip",
      "Developer Commission Voucher",
      "Acknowledgement Receipt",
      "Check",
      "Other",
    ],
    fields: RELEASE_FIELDS,
    extraSearchColumns: [],
    tableColumns: [
      {
        header: "Voucher",
        lines: [
          { key: "voucher_number", prefix: "#", emphasis: "strong" },
          { key: "slip_type", emphasis: "muted" },
          { key: "document_date", emphasis: "muted" },
        ],
      },
      {
        header: "Agent / Client",
        lines: [{ key: "agent_name", emphasis: "strong" }, { key: "buyer_name", prefix: "Client: ", emphasis: "muted" }],
      },
      {
        header: "Developer / Project",
        lines: [{ key: "developer_name", emphasis: "strong" }, { key: "project_name" }, { key: "unit", emphasis: "muted" }],
      },
      {
        header: "Net Comm.",
        align: "right",
        lines: [
          { key: "net_commission", emphasis: "money" },
          { key: "released_from_developer", prefix: "Released ", emphasis: "muted" },
          { key: "rate_percent", prefix: "Rate ", emphasis: "muted" },
        ],
      },
      {
        header: "Deposit",
        align: "right",
        lines: [
          { key: "deposit_amount", emphasis: "money" },
          { key: "bank_name", emphasis: "muted" },
          { key: "account_name", emphasis: "muted" },
          { key: "deposit_date", emphasis: "muted" },
        ],
      },
    ],
    queueSummaryKeys: ["voucher_number", "agent_name", "buyer_name", "net_commission", "deposit_amount"],
    promptContext: `These files are OLD records of commission RELEASED by Leuterio Realty & Brokerage to its agents / team leaders. A file can be any of:
- Leuterio "COMMISSION VOUCHER" / "COMMISSION SLIP" (Leuterio Realty & Brokerage letterhead): Voucher No (e.g. "17812 (3)"), Type (e.g. VAT w/o Invoice), Date, and a slip with Name of Developer, Agent, Project (Unit), Client Name, Reservation Date, Commission Status, Released from Developer, Exclusive of VAT, Rate (%), Total, VAT, Withholding Tax, Net Comm. The top of the page often shows the DEVELOPER's voucher image (developer letterhead, voucher no. like 0017812, and a row with Project Name, Unit, Reservation Date, Buyer's Name, Agent, Commission Tranche, Net Comm).
- Bank deposit slip: the release deposited into the agent's account (any bank, printed or handwritten, possibly with a machine validation).
- Acknowledgement receipt signed by the agent, a check, or anything else related.
One file may show more than one of these: list them all in documents_found.`,
    promptRules: [
      "For a Leuterio commission slip, the SLIP values win: agent_name = slip 'Agent', buyer_name = slip 'Client Name', net_commission = slip 'Net Comm.'. Use the attached developer voucher only for developer_voucher_number, commission_tranche and anything the slip lacks; put the developer row in line_items.",
      "document_type is 'Commission Voucher (Leuterio)' when the Leuterio slip is present, even if a developer voucher image is attached above it.",
      "On a deposit slip for a release, account_name is usually the agent; put it in account_name (and agent_name too when the slip clearly names the agent).",
    ],
  },
}

export function getOldRecordConfig(kind: OldRecordKind): OldRecordKindConfig {
  return OLD_RECORD_KINDS[kind]
}

export function isOldRecordKind(value: unknown): value is OldRecordKind {
  return value === "received" || value === "release"
}

// ---------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------

export function buildOldRecordPrompt(
  kind: OldRecordKind,
  fileName: string,
  fileKind: "image" | "pdf",
  pageCount: number,
  imageCount: number,
  pdfText: string | null
): string {
  const cfg = OLD_RECORD_KINDS[kind]
  const textBlock =
    pdfText && pdfText.trim()
      ? `\n\nText layer extracted from the PDF (may be partial or empty for scanned pages; prefer it for exact spelling and numbers):\n"""\n${pdfText.trim()}\n"""`
      : ""
  const fileLine =
    fileKind === "pdf"
      ? `PDF, ${pageCount} page${pageCount === 1 ? "" : "s"}; the first ${imageCount} page image${imageCount === 1 ? " is" : "s are"} attached`
      : "image"
  const fieldLines = cfg.fields
    .map((f) => `    "${f.key}": ${f.type === "text" ? '"string | null"' : f.type === "date" ? '"YYYY-MM-DD | null"' : "0"}`)
    .join(",\n")
  const fieldMeanings = cfg.fields.map((f) => `- ${f.key}: ${f.hint}`).join("\n")

  return `You are a Philippine real estate accounting document reader for Leuterio Realty & Brokerage.
${cfg.promptContext}

File: "${fileName}" (${fileLine}).${textBlock}

Return ONLY valid JSON (no markdown fences, no comments, no commentary) with exactly this shape:
{
  "readable": true,
  "unreadable_reason": "string | null",
  "document_type": "${cfg.docTypes.join(" | ")}",
  "documents_found": ["every document type visible in the file"],
  "fields": {
${fieldLines}
  },
  "line_items": [{ "project": "string | null", "unit": "string | null", "reservation_date": "YYYY-MM-DD | null", "buyer": "string | null", "agent": "string | null", "tranche": "string | null", "description": "string | null", "amount": 0 }],
  "key_fields": [{ "label": "string", "value": "string" }],
  "summary": "1-3 plain sentences: what the document is, who it involves, and the key amounts and dates.",
  "raw_text": "string"
}

What each key in "fields" means:
${fieldMeanings}

Rules:
${[...cfg.promptRules, ...COMMON_RULES].map((r) => `- ${r}`).join("\n")}
${UNREADABLE_PROMPT_RULE}
- key_fields: up to 25 OTHER facts not covered by "fields", using the document's own labels (e.g. TIN, address, signatories, check details, approval stamps, remarks, handwritten notes).`
}

// ---------------------------------------------------------------------------
// Normalization (AI JSON -> typed reading -> table columns)
// ---------------------------------------------------------------------------

function toStringOrNull(val: unknown, maxLen = 500): string | null {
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

function toRateOrNull(val: unknown): number | null {
  const n = toNumberOrNull(val)
  if (n === null || n >= 100) return null
  return Math.round(n * 1000) / 1000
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

function normalizeField(spec: OldFieldSpec, val: unknown): OldFieldValue {
  switch (spec.type) {
    case "number":
      return toNumberOrNull(val)
    case "rate":
      return toRateOrNull(val)
    case "date":
      return toIsoDateOrNull(val)
    default:
      return toStringOrNull(val, spec.key === "particulars" ? 1000 : 300)
  }
}

function sameName(a: OldFieldValue, b: OldFieldValue): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()
  return norm(a) === norm(b)
}

/** Turns the AI's JSON into a clean reading for `kind`. */
export function normalizeOldRecordReading(kind: OldRecordKind, extracted: Record<string, unknown>): OldRecordReading {
  const cfg = OLD_RECORD_KINDS[kind]
  const rawFields =
    extracted.fields && typeof extracted.fields === "object" && !Array.isArray(extracted.fields)
      ? (extracted.fields as Record<string, unknown>)
      : extracted // tolerate a flat answer

  const fields: Record<string, OldFieldValue> = {}
  for (const spec of cfg.fields) fields[spec.key] = normalizeField(spec, rawFields[spec.key])

  // Leuterio is never the payor
  const payorTin = fields.payor_tin
  if (typeof payorTin === "string" && payorTin.replace(/\D/g, "").startsWith(LEUTERIO_TIN_DIGITS)) {
    fields.payor_tin = null
  }
  // The buyer is never also the agent
  if ("agent_name" in fields && sameName(fields.agent_name, fields.buyer_name)) fields.agent_name = null

  const lineItems: OldLineItem[] = []
  if (Array.isArray(extracted.line_items)) {
    for (const row of extracted.line_items) {
      if (!row || typeof row !== "object") continue
      const r = row as Record<string, unknown>
      const item: OldLineItem = {
        project: toStringOrNull(r.project, 200),
        unit: toStringOrNull(r.unit, 200),
        reservation_date: toIsoDateOrNull(r.reservation_date),
        buyer: toStringOrNull(r.buyer, 200),
        agent: toStringOrNull(r.agent, 200),
        tranche: toStringOrNull(r.tranche, 100),
        description: toStringOrNull(r.description, 300),
        amount: toNumberOrNull(r.amount),
      }
      if (Object.values(item).some((v) => v !== null)) lineItems.push(item)
      if (lineItems.length >= 100) break
    }
  }

  const keyFields: OldKeyField[] = []
  if (Array.isArray(extracted.key_fields)) {
    for (const entry of extracted.key_fields) {
      if (!entry || typeof entry !== "object") continue
      const label = toStringOrNull((entry as Record<string, unknown>).label, 80)
      const value = toStringOrNull((entry as Record<string, unknown>).value, 400)
      if (label && value) keyFields.push({ label, value })
      if (keyFields.length >= 30) break
    }
  }

  const documentsFound: string[] = []
  if (Array.isArray(extracted.documents_found)) {
    for (const d of extracted.documents_found) {
      const s = toStringOrNull(d, 80)
      if (s && !documentsFound.includes(s)) documentsFound.push(s)
      if (documentsFound.length >= 10) break
    }
  }
  const documentType = toStringOrNull(extracted.document_type, 80)
  if (documentType && !documentsFound.includes(documentType)) documentsFound.unshift(documentType)

  // Unreadable: the AI says so, or nothing usable came back
  const hasDetails =
    Object.values(fields).some((v) => v !== null) || lineItems.length > 0 || keyFields.length > 0
  const saysUnreadable = extracted.readable === false || String(extracted.readable).toLowerCase() === "false"
  const unreadableReason = saysUnreadable
    ? toStringOrNull(extracted.unreadable_reason, 300) || "The AI could not read this file clearly."
    : !hasDetails
      ? "The AI could not read any details from this file."
      : null

  return {
    document_type: documentType,
    documents_found: documentsFound,
    fields,
    line_items: lineItems,
    key_fields: keyFields,
    summary: toStringOrNull(extracted.summary, 1500),
    raw_text: typeof extracted.raw_text === "string" ? extracted.raw_text.trim().slice(0, 12000) || null : null,
    unreadable_reason: unreadableReason,
    reader_version: OLD_RECORDS_READER_VERSION,
  }
}

/** Column values for a reading ("unreadable" when the AI could not read the file). */
export function oldReadingToColumns(kind: OldRecordKind, reading: OldRecordReading, model: string | null) {
  const cfg = OLD_RECORD_KINDS[kind]
  const columns: Record<string, unknown> = {
    status: reading.unreadable_reason ? "unreadable" : "completed",
    unreadable_reason: reading.unreadable_reason,
    document_type: reading.document_type,
    documents_found: reading.documents_found,
    line_items: reading.line_items,
    key_fields: reading.key_fields,
    raw_text: reading.raw_text,
    ai_summary: reading.summary,
    ai_extracted: reading,
    ai_model: model,
    ai_error: null,
    reader_version: reading.reader_version,
    analyzed_at: new Date().toISOString(),
  }
  for (const spec of cfg.fields) columns[spec.key] = reading.fields[spec.key] ?? null
  return columns
}

