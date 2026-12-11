import crypto from "crypto"
import { getSupabaseAdmin } from "@/lib/smtp-mailer"
import { verifyOAuthAccessToken } from "@/lib/mcp-oauth"
import {
  LIMIT_PROP,
  applyDateRange,
  clampLimit,
  companyKey,
  dateRangeProps,
  escapeLike,
  fetchAllRows,
  monthOf,
  readDateRange,
  searchText,
  textResult,
  toCents,
  type DateKind,
  type DateRange,
  type SupabaseAdmin,
  type ToolResult,
} from "@/lib/mcp-helpers"
import {
  COMMISSION_TOOLS,
  COMMISSION_TOOL_NAMES,
  VOUCHER_AMOUNTS_NOTE,
  executeCommissionTool,
  voucherBeforeTaxCents,
} from "@/lib/mcp-commissions"
import {
  COMMISSION_REPORT_TOOLS,
  COMMISSION_REPORT_TOOL_NAMES,
  executeCommissionReportTool,
} from "@/lib/mcp-commission-reports"
import { DEVELOPER_TOOLS, DEVELOPER_TOOL_NAMES, executeDeveloperTool } from "@/lib/mcp-developer-overview"
import {
  INVOICE_CHECK_COLUMNS,
  InvoiceCheckTally,
  PURCHASES_AMOUNTS_NOTE,
  PURCHASES_LEDGER,
  PURCHASES_LIST_CHECKS_NOTE,
  SALES_ACTUAL_NOTE,
  SALES_LEDGER,
  findInvoiceRepeats,
  invoiceChecksNote,
  loadInvoiceContext,
  otherCopies,
  rowChecks,
  type InvoiceRepeat,
  type Ledger,
} from "@/lib/mcp-invoice-checks"

export type McpAccessLevel = "read_only" | "admin_full"

export interface McpAuthContext {
  keyId: string | null
  keyName: string
  accessLevel: McpAccessLevel
  source: "database" | "env" | "oauth"
  userEmail?: string
  userId?: string
  /** LRSync role of an OAuth user (super_admin, admin, secretary, collector) */
  role?: string
}

export interface McpToolDefinition {
  name: string
  description: string
  accessLevel: McpAccessLevel
  /** Only for Admin / Super Admin: OAuth users with that role, or Admin Full Access keys */
  staffOnly?: boolean
  /**
   * Set only on tools that change data. Every other tool is reported to the client as read-only
   * (readOnlyHint), so Claude does not ask for approval before each call.
   */
  changes?: "adds" | "edits" | "deletes"
  inputSchema: Record<string, any>
}

const STAFF_ROLES = new Set(["admin", "super_admin"])

/** Admin / Super Admin: an OAuth user with that role (even on a read-only connection) or an Admin Full Access key. */
export function isStaffAuth(auth: McpAuthContext): boolean {
  if (auth.source === "oauth") return STAFF_ROLES.has(String(auth.role || ""))
  return auth.accessLevel === "admin_full"
}

export const MCP_PROTOCOL_VERSION = "2024-11-05"
export const MCP_SERVER_INFO = {
  name: "lrsync-accounting-mcp",
  version: "1.0.0",
}

export function hashMcpKey(rawKey: string): string {
  return crypto.createHash("sha256").update(rawKey.trim()).digest("hex")
}

export function generateMcpKey(accessLevel: McpAccessLevel): {
  rawKey: string
  keyPrefix: string
  keyHash: string
} {
  const prefix = accessLevel === "admin_full" ? "lrsync_ad_" : "lrsync_ro_"
  const randomPart = crypto.randomBytes(24).toString("base64url")
  const rawKey = `${prefix}${randomPart}`
  return {
    rawKey,
    keyPrefix: rawKey.slice(0, 16),
    keyHash: hashMcpKey(rawKey),
  }
}

/**
 * Authenticates an MCP Bearer / x-api-key token against `public.mcp_api_keys`
 * (or optional MCP_READONLY_API_KEY / MCP_ADMIN_API_KEY env fallback keys).
 */
export async function authenticateMcpToken(rawToken: string | null): Promise<McpAuthContext | null> {
  const token = (rawToken || "").trim()
  if (!token) return null

  // 0. OAuth 2.1 per-user Bearer token (lrsync_oauth_...)
  if (token.startsWith("lrsync_oauth_")) {
    const oauthPayload = verifyOAuthAccessToken(token)
    if (!oauthPayload) return null
    return {
      keyId: oauthPayload.userId,
      keyName: oauthPayload.name || oauthPayload.email || "OAuth User",
      accessLevel: oauthPayload.accessLevel,
      source: "oauth",
      userEmail: oauthPayload.email,
      userId: oauthPayload.userId,
      role: oauthPayload.role,
    }
  }

  // 1. Optional env-var fallback keys for instant zero-DB setup
  const envAdmin = (process.env.MCP_ADMIN_API_KEY || "").trim()
  if (envAdmin && token === envAdmin) {
    return {
      keyId: null,
      keyName: "ENV Admin Key",
      accessLevel: "admin_full",
      source: "env",
    }
  }
  const envReadOnly = (process.env.MCP_READONLY_API_KEY || "").trim()
  if (envReadOnly && token === envReadOnly) {
    return {
      keyId: null,
      keyName: "ENV Read-Only Key",
      accessLevel: "read_only",
      source: "env",
    }
  }

  // 2. Database-managed keys (SHA-256 hashed)
  try {
    const supabase = getSupabaseAdmin()
    const keyHash = hashMcpKey(token)
    const { data, error } = await supabase
      .from("mcp_api_keys")
      .select("id, name, access_level, is_active, expires_at, request_count")
      .eq("key_hash", keyHash)
      .maybeSingle()

    if (error || !data || !data.is_active) return null
    if (data.expires_at && new Date(data.expires_at).getTime() < Date.now()) {
      return null
    }

    // Fire-and-forget usage update
    supabase
      .from("mcp_api_keys")
      .update({
        last_used_at: new Date().toISOString(),
        request_count: (Number(data.request_count) || 0) + 1,
      })
      .eq("id", data.id)
      .then(() => {})

    return {
      keyId: data.id,
      keyName: data.name,
      accessLevel: data.access_level === "admin_full" ? "admin_full" : "read_only",
      source: "database",
    }
  } catch (err) {
    console.error("MCP token authentication error:", err)
    return null
  }
}

const ALLOWED_MUTATION_TABLES = [
  "sales",
  "purchases",
  "taxpayer_listings",
  "expense_requests",
  "collector_transactions",
  "commission_vouchers",
  "purchases_categories",
] as const

// ================= DATA MODULES (shared by the list tools and get_totals) =================

type CategoryKey = "tax_type" | "status" | "slip_type"

interface AmountField {
  name: string
  columns: string[]
  value: (row: any) => unknown
}

interface DataModule {
  table: string
  dateColumn: string
  /** "timestamp" columns are compared using Philippine-time (UTC+8) day boundaries. */
  dateKind: DateKind
  amounts: AmountField[]
  /**
   * null: the table has no area column. As on the Sales and Purchases pages, a record's area
   * is the assigned_area of the user who encoded it (user_uuid -> user_profiles.auth_user_id).
   */
  areaColumn: string | null
  softDelete: boolean
  searchColumns: string[]
  categoryColumns: Partial<Record<CategoryKey, string>>
  /**
   * Extra get_totals groupings: company names are merged ignoring case, punctuation and "Inc."/"Corp.";
   * person names ignoring case and spacing; categories are looked up in purchases_categories.
   */
  groups?: Record<string, { column: string; kind: "company" | "person" | "category" }>
  /** The amount get_totals ranks groups by */
  rankAmount: string
  /** get_totals also flags invoice numbers entered twice and gross/actual typos (Sales and Purchases) */
  invoiceChecks?: Ledger
  /** Applied by get_totals only, so its totals match the stat tiles on the module's page. */
  totalsFilter?: (q: any) => any
  totalsNote?: string
}

function amountColumn(name: string): AmountField {
  return { name, columns: [name], value: (row) => row[name] }
}

// Same rule as the "Deposited" tile on the Cheque Verification page
const DEPOSITED_STATUSES = new Set(["deposited", "verified", "converted_to_sale"])

const DATA_MODULES: Record<string, DataModule> = {
  sales: {
    table: "sales",
    dateColumn: "tax_month",
    dateKind: "date",
    amounts: [amountColumn("gross_taxable"), amountColumn("total_actual_amount")],
    areaColumn: null,
    softDelete: true,
    searchColumns: ["name", "tin", "invoice_number", "remarks"],
    categoryColumns: { tax_type: "tax_type" },
    groups: {
      developer: { column: "name", kind: "company" },
      encoder: { column: "user_full_name", kind: "person" },
    },
    rankAmount: "gross_taxable",
    invoiceChecks: SALES_LEDGER,
    totalsNote: SALES_ACTUAL_NOTE,
  },
  purchases: {
    table: "purchases",
    dateColumn: "tax_month",
    dateKind: "date",
    amounts: [amountColumn("gross_taxable"), amountColumn("total_actual_amount")],
    areaColumn: null,
    softDelete: true,
    searchColumns: ["name", "tin", "invoice_number", "remarks"],
    categoryColumns: { tax_type: "tax_type" },
    groups: {
      supplier: { column: "name", kind: "company" },
      category: { column: "category_id", kind: "category" },
      encoder: { column: "user_full_name", kind: "person" },
    },
    rankAmount: "gross_taxable",
    invoiceChecks: PURCHASES_LEDGER,
    totalsNote: PURCHASES_AMOUNTS_NOTE,
  },
  expense_items: {
    table: "expense_requests",
    dateColumn: "tax_month",
    dateKind: "date",
    amounts: [amountColumn("amount"), amountColumn("gross_taxable"), amountColumn("total_actual_amount")],
    areaColumn: "user_assigned_area",
    softDelete: true,
    searchColumns: ["item_name", "name", "user_full_name"],
    categoryColumns: { tax_type: "tax_type", status: "status" },
    groups: {
      category: { column: "category_id", kind: "category" },
      requester: { column: "user_full_name", kind: "person" },
      supplier: { column: "name", kind: "company" },
    },
    rankAmount: "amount",
  },
  expense_vouchers: {
    table: "expense_request_invoices",
    dateColumn: "invoice_date",
    dateKind: "date",
    amounts: [amountColumn("subtotal"), amountColumn("tax_amount"), amountColumn("total")],
    areaColumn: "assigned_area",
    softDelete: true,
    searchColumns: ["invoice_number", "payee_name", "purpose", "requested_by_name"],
    categoryColumns: { status: "status" },
    groups: {
      requester: { column: "requested_by_name", kind: "person" },
      payee: { column: "payee_name", kind: "company" },
    },
    rankAmount: "total",
  },
  commission_vouchers: {
    table: "commission_vouchers",
    dateColumn: "created_at",
    dateKind: "timestamp",
    amounts: [
      {
        name: "commission_before_tax",
        columns: ["total_amount", "vat_amount", "withholding_tax", "slip_type", "is_converted_from_report", "amount_released"],
        value: (row) => voucherBeforeTaxCents(row) / 100,
      },
      amountColumn("total_amount"),
      amountColumn("withholding_tax"),
      amountColumn("vat_amount"),
      // Matches the "Direct Released" tile on the Commission Vouchers page; see VOUCHER_AMOUNTS_NOTE
      { name: "released_from_developer", columns: ["amount_released"], value: (row) => row.amount_released },
    ],
    areaColumn: "assigned_area",
    softDelete: true,
    searchColumns: ["voucher_number", "agent_name", "developer_name", "client_name"],
    categoryColumns: { slip_type: "slip_type" },
    groups: {
      developer: { column: "developer_name", kind: "company" },
      recipient: { column: "agent_name", kind: "person" },
    },
    rankAmount: "total_amount",
    totalsFilter: (q) => q.eq("is_converted_from_report", false),
    totalsNote: `Vouchers converted from Commission Reports are left out, as in the Commission Vouchers page stats, so nothing is counted twice. total_amount is net pay. ${VOUCHER_AMOUNTS_NOTE} The sum of released_from_developer matches the page's "Direct Released" tile.`,
  },
  commission_releases: {
    table: "commission_releases",
    dateColumn: "created_at",
    dateKind: "timestamp",
    amounts: [amountColumn("total_gross_comm"), amountColumn("total_net_comm")],
    areaColumn: "assigned_area",
    softDelete: false,
    searchColumns: ["title", "remarks"],
    categoryColumns: {},
    rankAmount: "total_net_comm",
  },
  cheque_verification: {
    table: "collector_transactions",
    dateColumn: "invoice_date",
    dateKind: "date",
    amounts: [
      amountColumn("commission_amount"),
      amountColumn("cheque_amount"),
      {
        name: "deposited_amount",
        columns: ["workflow_status", "deposit_amount", "cheque_amount"],
        value: (row) => (DEPOSITED_STATUSES.has(row.workflow_status) ? row.deposit_amount ?? row.cheque_amount : 0),
      },
    ],
    areaColumn: "assigned_area",
    softDelete: true,
    searchColumns: ["developer_name", "voucher_number", "cheque_number", "deposit_reference_no"],
    categoryColumns: { status: "workflow_status" },
    groups: {
      developer: { column: "developer_name", kind: "company" },
    },
    rankAmount: "cheque_amount",
    totalsNote:
      "deposited_amount uses the same rule as the Deposited tile on the Cheque Verification page (deposit_amount, or cheque_amount when blank, for deposited / verified / converted_to_sale records). One deposit slip can cover several cheques and its full amount is often stored on each of them, so deposited_amount can be much higher than the money actually deposited. Treat cheque_amount as the reliable total and mention this caveat when reporting deposits.",
  },
}

const AREA_PROP = { type: "string", description: "Assigned area, case-insensitive (e.g. Cebu, Davao)" }

function describeModulesForTotals(): string {
  return Object.entries(DATA_MODULES)
    .map(
      ([key, m]) =>
        `${key}: dated by ${m.dateColumn}${m.dateKind === "timestamp" ? " (Philippine time)" : ""}, adds up ${m.amounts
          .map((a) => a.name)
          .join(", ")}`
    )
    .join("; ")
}

const GROUP_KEYS = [...new Set(Object.values(DATA_MODULES).flatMap((m) => Object.keys(m.groups || {})))]

function describeGroups(): string {
  return GROUP_KEYS.map(
    (g) =>
      `${g}: ${Object.entries(DATA_MODULES)
        .filter(([, m]) => m.groups?.[g])
        .map(([k]) => k)
        .join(", ")}`
  ).join("; ")
}

/** Group key for a person's name: ignores case, accents, punctuation and spacing */
function personGroupKey(value: unknown): string {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "")
}

export const MCP_TOOLS: McpToolDefinition[] = [
  // ================= READ-ONLY TOOLS =================
  {
    name: "get_dashboard_summary",
    description:
      "Get live high-level record counts across Sales, Purchases, Expense Requests, Expense Vouchers, Commission Reports, Commission Vouchers, Releases, Cheque Verification, and TIN Library.",
    accessLevel: "read_only",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "get_totals",
    description:
      "Add up peso amounts across ALL matching records, not just one page of rows. Use this for every 'how much', 'total' or 'top' question (Sales and Purchases totals also flag invoice numbers entered twice and likely amount typos), e.g. total sales for November 2026, top 10 developers by sales this month, top suppliers or expense categories this year, who requested the most expenses, VAT vs non-VAT purchases, cheque deposits per area. Filter by date range, area, tax type, status, slip type, or text, and optionally break the totals down (ranked, largest first) by month, area, tax_type, status, slip_type, developer, supplier, payee, category, requester, encoder or recipient.",
    accessLevel: "read_only",
    inputSchema: {
      type: "object",
      required: ["module"],
      properties: {
        module: {
          type: "string",
          enum: Object.keys(DATA_MODULES),
          description: `Which records to add up. ${describeModulesForTotals()}.`,
        },
        ...dateRangeProps("the module's date field"),
        area: AREA_PROP,
        tax_type: { type: "string", enum: ["vat", "non-vat"], description: "sales, purchases and expense_items only" },
        status: {
          type: "string",
          description: "expense_items and expense_vouchers (status), cheque_verification (workflow_status)",
        },
        slip_type: { type: "string", description: "commission_vouchers only" },
        search: { type: "string", description: "Same text search as the module's list tool" },
        group_by: {
          type: "string",
          enum: ["none", "month", "area", "tax_type", "status", "slip_type", ...GROUP_KEYS],
          description: `Also break the totals down by this field, largest first (month: in date order). Default: none. ${describeGroups()}`,
        },
        limit: {
          type: "number",
          description: "How many groups to list for developer, supplier, payee, category, requester, encoder or recipient (1-100, default 25). Totals always cover everything.",
        },
      },
    },
  },
  {
    name: "list_sales",
    description:
      "Search and list Sales records (BIR ledger), newest first, with each record's area. Returns at most 100 rows plus total_matching; use get_totals for sums.",
    accessLevel: "read_only",
    inputSchema: {
      type: "object",
      properties: {
        search: { type: "string", description: "Search taxpayer name, TIN, invoice number, or remarks" },
        tax_type: { type: "string", enum: ["vat", "non-vat"] },
        area: { type: "string", description: "Area of the user who encoded the sale, case-insensitive (e.g. Cebu, Davao)" },
        ...dateRangeProps("tax_month"),
        limit: LIMIT_PROP,
      },
    },
  },
  {
    name: "list_purchases",
    description:
      "Search and list Purchases records with each record's category, encoder and area: newest first, or largest first with sort 'largest' (for 'biggest purchases' questions). Rows that may be entered twice (same supplier and invoice number on another record) or have a likely gross/actual typo carry data_checks. Returns at most 100 rows plus total_matching; use get_totals for sums.",
    accessLevel: "read_only",
    inputSchema: {
      type: "object",
      properties: {
        search: { type: "string", description: "Search vendor name, TIN, invoice number, or remarks" },
        tax_type: { type: "string", enum: ["vat", "non-vat"] },
        area: { type: "string", description: "Area of the user who encoded the purchase, case-insensitive (e.g. Cebu, Davao)" },
        category: { type: "string", description: "Purchase category, part of its name, case-insensitive (e.g. Meals, Hotel)" },
        sort: {
          type: "string",
          enum: ["newest", "largest"],
          description: "newest: most recently entered first (default). largest: highest gross_taxable first.",
        },
        ...dateRangeProps("tax_month"),
        limit: LIMIT_PROP,
      },
    },
  },
  {
    name: "list_expense_requests",
    description:
      "List Expense Vouchers (default) or itemized Expense Requests, newest first, with optional status, search, area, and date filters.",
    accessLevel: "read_only",
    inputSchema: {
      type: "object",
      properties: {
        type: { type: "string", enum: ["vouchers", "items"], description: "Default: vouchers" },
        status: { type: "string", description: "Filter by status (pending_approval, approved, converted, rejected, pending)" },
        search: { type: "string" },
        area: AREA_PROP,
        ...dateRangeProps("invoice_date for vouchers, tax_month for items"),
        limit: LIMIT_PROP,
      },
    },
  },
  {
    name: "list_commission_reports",
    description: "List Commission Reports, newest first, with optional status, report_number, and date filters.",
    accessLevel: "read_only",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["new", "ongoing verification", "for approval", "approved", "cancelled"],
          description: "Report status (underscores are also accepted, e.g. for_approval)",
        },
        report_number: { type: "string", description: "Partial or exact report number" },
        ...dateRangeProps("the created date (Philippine time)"),
        limit: LIMIT_PROP,
      },
    },
  },
  {
    name: "list_commission_vouchers",
    description:
      "Search and list Commission Vouchers, newest first, by voucher number, agent, developer, client, slip type, area, or created date.",
    accessLevel: "read_only",
    inputSchema: {
      type: "object",
      properties: {
        search: { type: "string", description: "Search voucher number, agent, developer, or client" },
        slip_type: { type: "string" },
        area: AREA_PROP,
        ...dateRangeProps("the created date (Philippine time)"),
        limit: LIMIT_PROP,
      },
    },
  },
  {
    name: "list_commission_releases",
    description: "List grouped Commission Releases, newest first, with totals, voucher numbers, and POT counts.",
    accessLevel: "read_only",
    inputSchema: {
      type: "object",
      properties: {
        search: { type: "string", description: "Search release title or remarks" },
        area: AREA_PROP,
        ...dateRangeProps("the created date (Philippine time)"),
        limit: LIMIT_PROP,
      },
    },
  },
  {
    name: "list_cheque_verification",
    description:
      "List Collector Daily Batches & Cheque Verification records (including Voucher No., Cheque #, Deposit Ref, and workflow status), most recently updated first.",
    accessLevel: "read_only",
    inputSchema: {
      type: "object",
      properties: {
        workflow_status: {
          type: "string",
          enum: ["invoice_issued", "cheque_collected", "deposited", "verified", "returned", "converted_to_sale"],
        },
        search: { type: "string", description: "Search developer, voucher #, cheque #, or deposit ref" },
        area: AREA_PROP,
        ...dateRangeProps("invoice_date"),
        limit: LIMIT_PROP,
      },
    },
  },
  {
    name: "search_tin_library",
    description: "Search the TIN Library (taxpayer_listings) by TIN, registered name, or type (sales/purchases).",
    accessLevel: "read_only",
    inputSchema: {
      type: "object",
      properties: {
        search: { type: "string" },
        type: { type: "string", enum: ["sales", "purchases"] },
        limit: { type: "number", description: "Max rows (1-100, default 25)" },
      },
    },
  },
  {
    name: "list_notifications",
    description: "View recent accounting & system audit notifications, newest first.",
    accessLevel: "read_only",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", description: "Optional filter by action name" },
        ...dateRangeProps("the notification date (Philippine time)"),
        limit: LIMIT_PROP,
      },
    },
  },

  // ================= ADMIN FULL ACCESS TOOLS =================
  {
    name: "list_users",
    description: "[Admin Full Access] List user accounts, roles, areas, and statuses.",
    accessLevel: "admin_full",
    inputSchema: {
      type: "object",
      properties: {
        role: { type: "string", enum: ["super_admin", "admin", "secretary", "collector"] },
        search: { type: "string" },
        limit: { type: "number" },
      },
    },
  },
  {
    name: "update_cheque_verification",
    description:
      "[Admin Full Access] Update Voucher No., Cheque Status, Workflow Status, or Accounting Remarks on a Cheque Verification record.",
    accessLevel: "admin_full",
    changes: "edits",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "UUID of collector_transactions record" },
        voucher_number: { type: "string" },
        cheque_status: { type: "string", enum: ["pending", "deposited", "verified"] },
        workflow_status: {
          type: "string",
          enum: ["invoice_issued", "cheque_collected", "deposited", "verified", "returned"],
        },
        accounting_remarks: { type: "string" },
      },
    },
  },
  {
    name: "update_commission_report_status",
    description:
      "[Admin Full Access] Update status and append a history remark on a Commission Report.",
    accessLevel: "admin_full",
    changes: "edits",
    inputSchema: {
      type: "object",
      required: ["uuid", "status"],
      properties: {
        uuid: { type: "string", description: "UUID of commission_report" },
        status: {
          type: "string",
          enum: ["new", "ongoing verification", "for approval", "approved", "cancelled"],
          description: "New status (underscores are also accepted, e.g. for_approval)",
        },
        remarks: { type: "string" },
      },
    },
  },
  {
    name: "create_record",
    description: `[Admin Full Access] Insert a new record into an allowed table (${ALLOWED_MUTATION_TABLES.join(", ")}).`,
    accessLevel: "admin_full",
    changes: "adds",
    inputSchema: {
      type: "object",
      required: ["table", "data"],
      properties: {
        table: { type: "string", enum: [...ALLOWED_MUTATION_TABLES] },
        data: { type: "object", description: "Key-value pairs for the new row" },
      },
    },
  },
  {
    name: "update_record",
    description: `[Admin Full Access] Update fields on a single record by ID in an allowed table (${ALLOWED_MUTATION_TABLES.join(", ")}).`,
    accessLevel: "admin_full",
    changes: "edits",
    inputSchema: {
      type: "object",
      required: ["table", "id", "patch"],
      properties: {
        table: { type: "string", enum: [...ALLOWED_MUTATION_TABLES] },
        id: { type: "string", description: "Record ID (UUID)" },
        patch: { type: "object", description: "Fields to update" },
      },
    },
  },
  {
    name: "soft_delete_record",
    description: `[Admin Full Access] Soft-delete a single record by ID (sets is_deleted=true) in an allowed table.`,
    accessLevel: "admin_full",
    changes: "deletes",
    inputSchema: {
      type: "object",
      required: ["table", "id"],
      properties: {
        table: {
          type: "string",
          enum: ["sales", "purchases", "expense_requests", "collector_transactions", "commission_vouchers"],
        },
        id: { type: "string" },
      },
    },
  },

  // ================= AGENT COMMISSIONS (Admin / Super Admin, read-only) =================
  ...COMMISSION_TOOLS.map((t) => ({ ...t, accessLevel: "read_only" as const, staffOnly: true })),
  ...COMMISSION_REPORT_TOOLS.map((t) => ({ ...t, accessLevel: "read_only" as const, staffOnly: true })),

  // ================= ONE DEVELOPER (everyone; commission sections only for Admin / Super Admin) =================
  ...DEVELOPER_TOOLS.map((t) => ({ ...t, accessLevel: "read_only" as const })),
]

function canUseTool(tool: McpToolDefinition, auth: McpAuthContext): boolean {
  if (tool.accessLevel === "admin_full" && auth.accessLevel !== "admin_full") return false
  if (tool.staffOnly && !isStaffAuth(auth)) return false
  return true
}

export function getToolsForAuth(auth: McpAuthContext) {
  return MCP_TOOLS.filter((t) => canUseTool(t, auth)).map(({ name, description, inputSchema, changes }) => ({
    name,
    description,
    inputSchema,
    // MCP tool annotations: clients ask for approval before tools that change data, not before read-only ones
    annotations: changes
      ? { readOnlyHint: false, destructiveHint: changes !== "adds", openWorldHint: false }
      : { readOnlyHint: true, openWorldHint: false },
  }))
}

/** Commission report statuses are stored with spaces ("for approval"); accept "for_approval" too. */
const REPORT_STATUSES = ["new", "ongoing verification", "for approval", "approved", "cancelled"]
function toReportStatus(value: unknown): string {
  const status = String(value ?? "").trim().toLowerCase().replace(/[_\s]+/g, " ")
  if (!REPORT_STATUSES.includes(status)) {
    throw new Error(`status must be one of: ${REPORT_STATUSES.join(", ")}.`)
  }
  return status
}

// ================= QUERY HELPERS (dates, areas, totals) =================

interface ProfileArea {
  auth_user_id: string | null
  assigned_area: string | null
}

const NO_MATCH_UUID = "00000000-0000-0000-0000-000000000000"

async function loadProfileAreas(supabase: SupabaseAdmin): Promise<ProfileArea[]> {
  const { rows } = await fetchAllRows((withCount) =>
    supabase
      .from("user_profiles")
      .select("id, auth_user_id, assigned_area", withCount ? { count: "exact" } : undefined)
      .order("id", { ascending: true })
  )
  return rows
}

function normalizeArea(value: unknown): string {
  return String(value ?? "").trim().toLowerCase()
}

function knownAreas(profiles: ProfileArea[]): string[] {
  return [...new Set(profiles.map((p) => String(p.assigned_area ?? "").trim()).filter(Boolean))].sort()
}

function areaByUserId(profiles: ProfileArea[]): Map<string, string> {
  const map = new Map<string, string>()
  for (const p of profiles) {
    if (p.auth_user_id && p.assigned_area) map.set(p.auth_user_id, p.assigned_area)
  }
  return map
}

/** For tables without an area column: the users whose assigned_area matches, as the Sales page does. */
function userIdsForArea(profiles: ProfileArea[], area: string): string[] {
  const target = normalizeArea(area)
  const matching = profiles.filter((p) => normalizeArea(p.assigned_area) === target)
  if (matching.length === 0) {
    throw new Error(`No users are assigned to area "${area}". Known areas: ${knownAreas(profiles).join(", ") || "none"}.`)
  }
  const ids = matching.map((p) => p.auth_user_id).filter(Boolean) as string[]
  return ids.length > 0 ? ids : [NO_MATCH_UUID]
}

async function resolveArea(
  supabase: SupabaseAdmin,
  mod: DataModule,
  args: Record<string, any>,
  needProfiles: boolean
): Promise<{ profiles: ProfileArea[]; areaUserIds: string[] | null }> {
  const area = String(args.area ?? "").trim()
  if (mod.areaColumn || (!area && !needProfiles)) return { profiles: [], areaUserIds: null }
  const profiles = await loadProfileAreas(supabase)
  return { profiles, areaUserIds: area ? userIdsForArea(profiles, area) : null }
}

/** When an area filter matches nothing, tell the AI which area names exist so it can retry. */
async function emptyAreaHint(
  supabase: SupabaseAdmin,
  args: Record<string, any>,
  matched: number | null
): Promise<string | undefined> {
  const area = String(args.area ?? "").trim()
  if (!area || (matched ?? 0) > 0) return undefined
  const areas = knownAreas(await loadProfileAreas(supabase))
  return `No records matched area "${area}". Areas assigned to users: ${areas.join(", ") || "none"}.`
}

function applyModuleFilters(
  q: any,
  mod: DataModule,
  args: Record<string, any>,
  range: DateRange,
  areaUserIds: string[] | null
) {
  if (mod.softDelete) q = q.eq("is_deleted", false)
  q = applyDateRange(q, mod.dateColumn, mod.dateKind, range)

  const area = String(args.area ?? "").trim()
  if (area) {
    q = mod.areaColumn ? q.ilike(mod.areaColumn, escapeLike(area)) : q.in("user_uuid", areaUserIds ?? [NO_MATCH_UUID])
  }

  for (const [key, column] of Object.entries(mod.categoryColumns)) {
    const value = String(args[key] ?? "").trim()
    if (value && column) q = q.eq(column, value)
  }

  const s = searchText(args.search)
  if (s) q = q.or(mod.searchColumns.map((c) => `${c}.ilike.%${s}%`).join(","))
  return q
}

/** Purchase category names by id, deleted categories included (old records still point to them) */
async function loadCategoryNames(supabase: SupabaseAdmin): Promise<Map<string, string>> {
  const { data, error } = await supabase.from("purchases_categories").select("id, category")
  if (error) throw error
  return new Map((data || []).map((c: any) => [String(c.id), String(c.category ?? "").trim()]))
}

function listResult(
  key: string,
  rows: any[] | null,
  totalMatching: number | null,
  opts: { totalsModule?: string; hint?: string; extra?: Record<string, any> } = {}
): ToolResult {
  const list = rows || []
  const total = totalMatching ?? list.length
  const body: Record<string, any> = { count: list.length, total_matching: total }
  if (total > list.length) {
    body.note = `Showing ${list.length} of ${total} matching records.${
      opts.totalsModule ? ` For sums over all of them, use get_totals with module "${opts.totalsModule}".` : ""
    }`
  }
  if (opts.hint) body.hint = opts.hint
  if (opts.extra) Object.assign(body, opts.extra)
  body[key] = list
  return textResult(body)
}

async function computeTotals(supabase: SupabaseAdmin, args: Record<string, any>): Promise<ToolResult> {
  const moduleName = String(args.module || "").trim()
  const mod = DATA_MODULES[moduleName]
  if (!mod) {
    throw new Error(`Unknown module "${moduleName}". Use one of: ${Object.keys(DATA_MODULES).join(", ")}.`)
  }

  const groupBy = String(args.group_by || "none").trim()
  const extraGroup = mod.groups?.[groupBy]
  const allowedGroups = ["none", "month", "area", ...Object.keys(mod.categoryColumns), ...Object.keys(mod.groups || {})]
  if (!allowedGroups.includes(groupBy)) {
    throw new Error(`group_by "${groupBy}" is not available for ${moduleName}. Use one of: ${allowedGroups.join(", ")}.`)
  }
  for (const key of ["tax_type", "status", "slip_type"] as CategoryKey[]) {
    if (String(args[key] ?? "").trim() && !mod.categoryColumns[key]) {
      throw new Error(`The ${key} filter is not available for ${moduleName}.`)
    }
  }

  const range = readDateRange(args)
  const { profiles, areaUserIds } = await resolveArea(supabase, mod, args, groupBy === "area")

  const groupColumn = mod.categoryColumns[groupBy as CategoryKey]
  const columns = new Set<string>(["id", mod.dateColumn, ...mod.amounts.flatMap((a) => a.columns)])
  if (groupBy === "area") columns.add(mod.areaColumn || "user_uuid")
  if (groupColumn) columns.add(groupColumn)
  if (extraGroup) columns.add(extraGroup.column)
  if (mod.invoiceChecks) for (const c of INVOICE_CHECK_COLUMNS) columns.add(c)
  const select = [...columns].join(", ")

  const { rows, total, truncated } = await fetchAllRows((withCount) => {
    let q: any = supabase
      .from(mod.table)
      .select(select, withCount ? { count: "exact" } : undefined)
      .order("id", { ascending: true })
    q = applyModuleFilters(q, mod, args, range, areaUserIds)
    if (mod.totalsFilter) q = mod.totalsFilter(q)
    return q
  })

  // Flags only; the totals below stay as recorded. A filter can leave the first copy of an invoice
  // outside the rows, so then the other copies are looked up by invoice number.
  let repeats = new Map<string, InvoiceRepeat>()
  const ledger = mod.invoiceChecks
  if (ledger) {
    const narrowed = ["date_from", "date_to", "area", "tax_type", "search"].some((k) => String(args[k] ?? "").trim())
    repeats = findInvoiceRepeats(rows, narrowed ? await loadInvoiceContext(supabase, rows, undefined, ledger) : [], ledger)
  }

  const areaOf = groupBy === "area" && !mod.areaColumn ? areaByUserId(profiles) : null
  const categoryNames = new Map<string, string>()
  if (extraGroup?.kind === "category") {
    for (const [id, name] of await loadCategoryNames(supabase)) categoryNames.set(id, name)
  }
  // Every spelling seen in each name group, to label the group and show what was merged
  const spellings = new Map<string, Map<string, number>>()
  const groupKeyOf = (row: any): string => {
    if (extraGroup) {
      const raw = String(row[extraGroup.column] ?? "").replace(/\s+/g, " ").trim()
      if (extraGroup.kind === "category") return raw ? categoryNames.get(raw) || "(unknown category)" : "(no category)"
      const key = (extraGroup.kind === "company" ? companyKey(raw) : personGroupKey(raw)) || "(blank)"
      const seen = spellings.get(key) || new Map<string, number>()
      seen.set(raw || "(blank)", (seen.get(raw || "(blank)") || 0) + 1)
      spellings.set(key, seen)
      return key
    }
    if (groupBy === "month") return monthOf(row[mod.dateColumn], mod.dateKind)
    if (groupBy === "area") {
      const area = mod.areaColumn ? row[mod.areaColumn] : areaOf?.get(row.user_uuid)
      return String(area ?? "").trim() || "Unassigned"
    }
    return String(row[groupColumn as string] ?? "").trim() || "(none)"
  }

  // Sums are kept in centavos (integers) so adding thousands of amounts doesn't drift.
  type Bucket = { record_count: number; cents: Record<string, number>; checks?: InvoiceCheckTally }
  const newBucket = (): Bucket => ({
    record_count: 0,
    cents: Object.fromEntries(mod.amounts.map((a) => [a.name, 0])),
    ...(ledger ? { checks: new InvoiceCheckTally(ledger) } : {}),
  })
  const overall = newBucket()
  const groups = new Map<string, Bucket>()
  for (const row of rows) {
    const buckets = [overall]
    if (groupBy !== "none") {
      const key = groupKeyOf(row)
      if (!groups.has(key)) groups.set(key, newBucket())
      buckets.push(groups.get(key)!)
    }
    const repeat = repeats.get(String(row.id))
    for (const b of buckets) {
      b.record_count++
      for (const a of mod.amounts) b.cents[a.name] += toCents(a.value(row))
      b.checks?.add(row, repeat)
    }
  }
  const toPesos = (b: Bucket, examples = 2) => ({
    record_count: b.record_count,
    totals: Object.fromEntries(Object.entries(b.cents).map(([k, c]) => [k, c / 100])),
    ...(b.checks?.hasFlags ? { data_checks: b.checks.summary({ examples }) } : {}),
  })

  const filterKeys = ["date_from", "date_to", "area", "tax_type", "status", "slip_type", "search"]
  const result: Record<string, any> = {
    module: moduleName,
    currency: "PHP",
    date_field: mod.dateKind === "timestamp" ? `${mod.dateColumn} (Philippine time)` : mod.dateColumn,
    filters: Object.fromEntries(filterKeys.filter((k) => String(args[k] ?? "").trim()).map((k) => [k, args[k]])),
    ...toPesos(overall, 5),
  }
  if (ledger && overall.checks?.hasFlags) result.data_checks_note = invoiceChecksNote(ledger)
  if (groupBy !== "none") {
    const labelOf = (key: string) => {
      const seen = spellings.get(key)
      if (!seen) return { group: key }
      const names = [...seen.entries()].sort((a, b) => b[1] - a[1])
      return { group: names[0][0], ...(names.length > 1 ? { spellings_merged: names.slice(0, 5).map(([n]) => n) } : {}) }
    }
    const rankCents = (b: Bucket) => b.cents[mod.rankAmount] ?? 0
    const entries = [...groups.entries()]
      .sort(groupBy === "month" ? (a, b) => a[0].localeCompare(b[0]) : (a, b) => rankCents(b[1]) - rankCents(a[1]))
      .map(([key, b], i) => ({ ...(groupBy === "month" ? {} : { rank: i + 1 }), ...labelOf(key), ...toPesos(b) }))
    const limit = extraGroup ? clampLimit(args.limit, 25) : entries.length
    result.group_by = groupBy
    if (groupBy !== "month") result.ranked_by = mod.rankAmount
    result.groups_total = entries.length
    if (entries.length > limit) result.showing = limit
    result.groups = entries.slice(0, limit)
    if (extraGroup && extraGroup.kind !== "category") {
      result.grouping_note =
        extraGroup.kind === "company"
          ? "Names are merged ignoring case, punctuation, spacing and Inc./Corp.; spellings_merged shows what was combined. Different spellings beyond that (typos, branch names) stay separate."
          : "Names are merged ignoring case and spacing; spellings_merged shows what was combined."
    }
  }
  if (mod.totalsNote) result.note = mod.totalsNote
  if (truncated) {
    result.truncated = true
    result.total_matching = total
    result.warning = `Only the first ${rows.length} of ${total} matching records were added up. Narrow the date range for an exact total.`
  }
  const hint = mod.areaColumn ? await emptyAreaHint(supabase, args, rows.length) : undefined
  if (hint) result.hint = hint
  return textResult(result)
}

async function logMcpAudit(auth: McpAuthContext, toolName: string, description: string, meta: Record<string, any>) {
  try {
    const supabase = getSupabaseAdmin()
    await supabase.from("notifications").insert([
      {
        action: `mcp_${toolName}`,
        description: `[MCP: ${auth.keyName}] ${description}`,
        user_uuid: auth.userId || null,
        user_name: auth.source === "oauth" ? `${auth.keyName} (via MCP)` : `MCP (${auth.keyName})`,
        user_email: auth.userEmail || auth.accessLevel,
        meta: { ...meta, mcp_key_id: auth.keyId, mcp_access_level: auth.accessLevel, mcp_auth_source: auth.source },
      },
    ])
  } catch (err) {
    console.warn("MCP audit log warning:", err)
  }
}

export async function executeMcpTool(
  toolName: string,
  args: Record<string, any>,
  auth: McpAuthContext
): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> {
  const toolDef = MCP_TOOLS.find((t) => t.name === toolName)
  if (!toolDef) {
    return {
      isError: true,
      content: [{ type: "text", text: `Unknown MCP tool: ${toolName}` }],
    }
  }

  if (toolDef.staffOnly && !isStaffAuth(auth)) {
    return {
      isError: true,
      content: [{ type: "text", text: `Forbidden: Tool "${toolName}" is only for Admin and Super Admin accounts.` }],
    }
  }

  if (toolDef.accessLevel === "admin_full" && auth.accessLevel !== "admin_full") {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `Forbidden: Tool "${toolName}" requires an Admin Full Access MCP key. Your current key has Read-Only access.`,
        },
      ],
    }
  }

  const supabase = getSupabaseAdmin()

  try {
    if (COMMISSION_TOOL_NAMES.has(toolName)) {
      return await executeCommissionTool(toolName, args, supabase)
    }
    if (COMMISSION_REPORT_TOOL_NAMES.has(toolName)) {
      return await executeCommissionReportTool(toolName, args, supabase)
    }
    if (DEVELOPER_TOOL_NAMES.has(toolName)) {
      return await executeDeveloperTool(toolName, args, supabase, isStaffAuth(auth))
    }

    switch (toolName) {
      case "get_dashboard_summary": {
        const [
          sales,
          purchases,
          expReqs,
          expVouchers,
          commReports,
          commVouchers,
          commReleases,
          cheques,
          tins,
        ] = await Promise.all([
          supabase.from("sales").select("id", { count: "exact", head: true }).eq("is_deleted", false),
          supabase.from("purchases").select("id", { count: "exact", head: true }).eq("is_deleted", false),
          supabase.from("expense_requests").select("id", { count: "exact", head: true }).eq("is_deleted", false),
          supabase.from("expense_request_invoices").select("id", { count: "exact", head: true }).eq("is_deleted", false),
          supabase.from("commission_report").select("uuid", { count: "exact", head: true }).is("deleted_at", null),
          supabase.from("commission_vouchers").select("id", { count: "exact", head: true }).eq("is_deleted", false),
          supabase.from("commission_releases").select("id", { count: "exact", head: true }),
          supabase.from("collector_transactions").select("id", { count: "exact", head: true }).eq("is_deleted", false),
          supabase.from("taxpayer_listings").select("id", { count: "exact", head: true }),
        ])

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  access_level: auth.accessLevel,
                  counts: {
                    sales: sales.count ?? 0,
                    purchases: purchases.count ?? 0,
                    expense_requests: expReqs.count ?? 0,
                    expense_vouchers: expVouchers.count ?? 0,
                    commission_reports: commReports.count ?? 0,
                    commission_vouchers: commVouchers.count ?? 0,
                    commission_releases: commReleases.count ?? 0,
                    cheque_verification_batches: cheques.count ?? 0,
                    tin_library: tins.count ?? 0,
                  },
                },
                null,
                2
              ),
            },
          ],
        }
      }

      case "get_totals": {
        return await computeTotals(supabase, args)
      }

      case "list_sales": {
        const mod = DATA_MODULES.sales
        const range = readDateRange(args)
        // Always load profiles: they give each row its area (sales has no area column)
        const { profiles, areaUserIds } = await resolveArea(supabase, mod, args, true)
        let q: any = supabase
          .from(mod.table)
          .select(
            "id, tax_month, tin, name, tax_type, invoice_number, gross_taxable, total_actual_amount, pickup_date, remarks, user_uuid, created_at",
            { count: "exact" }
          )
          .order("created_at", { ascending: false })
          .limit(clampLimit(args.limit))
        q = applyModuleFilters(q, mod, args, range, areaUserIds)
        const { data, error, count } = await q
        if (error) throw error
        const areaOf = areaByUserId(profiles)
        const rows = (data || []).map(({ user_uuid, ...row }: any) => ({ ...row, area: areaOf.get(user_uuid) ?? null }))
        return listResult("sales", rows, count, { totalsModule: "sales" })
      }

      case "list_purchases": {
        const mod = DATA_MODULES.purchases
        const range = readDateRange(args)
        // Always load profiles: they give each row its area (purchases has no area column)
        const { profiles, areaUserIds } = await resolveArea(supabase, mod, args, true)
        const categoryNames = await loadCategoryNames(supabase)
        const categoryText = String(args.category ?? "").trim().toLowerCase()
        let categoryIds: string[] | null = null
        if (categoryText) {
          categoryIds = [...categoryNames].filter(([, name]) => name.toLowerCase().includes(categoryText)).map(([id]) => id)
          if (!categoryIds.length) {
            const known = [...new Set(categoryNames.values())].filter(Boolean).sort()
            return listResult("purchases", [], 0, { hint: `No purchase category matches "${args.category}". Categories: ${known.join(", ")}.` })
          }
        }
        const largest = String(args.sort ?? "").trim() === "largest"
        let q: any = supabase
          .from(mod.table)
          .select(
            "id, tax_month, tin, name, tax_type, invoice_number, gross_taxable, total_actual_amount, category_id, user_full_name, remarks, user_uuid, created_at",
            { count: "exact" }
          )
        q = largest
          ? q.order("gross_taxable", { ascending: false, nullsFirst: false }).order("created_at", { ascending: false })
          : q.order("created_at", { ascending: false })
        q = q.limit(clampLimit(args.limit))
        q = applyModuleFilters(q, mod, args, range, areaUserIds)
        if (categoryIds) q = q.in("category_id", categoryIds)
        const { data, error, count } = await q
        if (error) throw error
        const found = data || []
        // Flags only, for accounting to confirm: other records with the same supplier and invoice number
        // (any tax month) and gross/actual typos
        const copies = otherCopies(found, await loadInvoiceContext(supabase, found, undefined, PURCHASES_LEDGER), PURCHASES_LEDGER)
        const areaOf = areaByUserId(profiles)
        let flagged = 0
        const rows = found.map(({ user_uuid, category_id, user_full_name, created_at, ...row }: any) => {
          const checks = rowChecks(row, copies.get(String(row.id)))
          if (checks) flagged++
          return {
            ...row,
            category: category_id ? categoryNames.get(String(category_id)) || "(unknown category)" : null,
            encoder: user_full_name ?? null,
            area: areaOf.get(user_uuid) ?? null,
            created_at,
            ...(checks ? { data_checks: checks } : {}),
          }
        })
        return listResult("purchases", rows, count, {
          totalsModule: "purchases",
          extra: {
            sorted_by: largest ? "gross_taxable, largest first" : "newest entered first",
            ...(flagged ? { records_with_data_checks: flagged, data_checks_note: PURCHASES_LIST_CHECKS_NOTE } : {}),
            amounts_note: PURCHASES_AMOUNTS_NOTE,
          },
        })
      }

      case "list_expense_requests": {
        const isItems = args.type === "items"
        const moduleName = isItems ? "expense_items" : "expense_vouchers"
        const mod = DATA_MODULES[moduleName]
        const range = readDateRange(args)
        const columns: string = isItems
          ? "id, item_name, name, tin, tax_month, tax_type, total_actual_amount, status, user_full_name, user_assigned_area, created_at"
          : "id, invoice_number, invoice_date, payee_name, purpose, total, status, requested_by_name, assigned_area, signed_at, signed_via, created_at"
        let q: any = supabase
          .from(mod.table)
          .select(columns, { count: "exact" })
          .order("created_at", { ascending: false })
          .limit(clampLimit(args.limit))
        q = applyModuleFilters(q, mod, args, range, null)
        const { data, error, count } = await q
        if (error) throw error
        return listResult(isItems ? "items" : "vouchers", data, count, {
          totalsModule: moduleName,
          hint: await emptyAreaHint(supabase, args, count),
        })
      }

      case "list_commission_reports": {
        let q: any = supabase
          .from("commission_report")
          .select("uuid, report_number, status, remarks, sales_uuids, created_at, updated_at", { count: "exact" })
          .is("deleted_at", null)
          .order("created_at", { ascending: false })
          .limit(clampLimit(args.limit))
        q = applyDateRange(q, "created_at", "timestamp", readDateRange(args))
        if (args.status) q = q.eq("status", toReportStatus(args.status))
        const reportDigits = String(args.report_number ?? "").replace(/\D/g, "")
        if (reportDigits.length >= 13) {
          q = q.eq("report_number", reportDigits)
        } else if (reportDigits) {
          // report_number is numeric, so a partial number is matched here instead of with ilike
          const { rows } = await fetchAllRows((withCount) =>
            supabase
              .from("commission_report")
              .select("uuid, report_number", withCount ? { count: "exact" } : undefined)
              .is("deleted_at", null)
              .order("uuid", { ascending: true })
          )
          const uuids = rows.filter((r) => String(r.report_number).includes(reportDigits)).map((r) => r.uuid)
          q = q.in("uuid", uuids.length ? uuids.slice(0, 500) : [NO_MATCH_UUID])
        }
        const { data, error, count } = await q
        if (error) throw error
        return listResult("reports", data, count)
      }

      case "list_commission_vouchers": {
        const mod = DATA_MODULES.commission_vouchers
        let q: any = supabase
          .from(mod.table)
          .select(
            "id, voucher_number, slip_type, developer_name, agent_name, recipient_role, client_name, project_name, unit_number, released_from_developer:amount_released, total_amount, vat_amount, withholding_tax, assigned_area, created_at",
            { count: "exact" }
          )
          .order("created_at", { ascending: false })
          .limit(clampLimit(args.limit))
        q = applyModuleFilters(q, mod, args, readDateRange(args), null)
        const { data, error, count } = await q
        if (error) throw error
        return listResult("vouchers", data, count, {
          totalsModule: "commission_vouchers",
          hint: await emptyAreaHint(supabase, args, count),
        })
      }

      case "list_commission_releases": {
        const mod = DATA_MODULES.commission_releases
        let q: any = supabase
          .from(mod.table)
          .select(
            "id, title, remarks, voucher_numbers, total_gross_comm, total_net_comm, assigned_area, created_by_name, created_at",
            { count: "exact" }
          )
          .order("created_at", { ascending: false })
          .limit(clampLimit(args.limit))
        q = applyModuleFilters(q, mod, args, readDateRange(args), null)
        const { data, error, count } = await q
        if (error) throw error
        return listResult("releases", data, count, {
          totalsModule: "commission_releases",
          hint: await emptyAreaHint(supabase, args, count),
        })
      }

      case "list_cheque_verification": {
        const mod = DATA_MODULES.cheque_verification
        let q: any = supabase
          .from(mod.table)
          .select(
            "id, workflow_status, cheque_status, voucher_number, developer_name, developer_tin, invoice_date, commission_amount, cheque_number, cheque_bank, cheque_amount, deposit_bank, deposit_reference_no, deposit_amount, assigned_area, accounting_remarks, updated_at",
            { count: "exact" }
          )
          .order("updated_at", { ascending: false })
          .limit(clampLimit(args.limit))
        // This tool's status argument is named workflow_status
        q = applyModuleFilters(q, mod, { ...args, status: args.workflow_status }, readDateRange(args), null)
        const { data, error, count } = await q
        if (error) throw error
        return listResult("records", data, count, {
          totalsModule: "cheque_verification",
          hint: await emptyAreaHint(supabase, args, count),
        })
      }

      case "search_tin_library": {
        const limit = clampLimit(args.limit)
        let q = supabase
          .from("taxpayer_listings")
          .select("id, tin, registered_name, type, substreet_street_brgy, district_city_zip")
          .order("registered_name", { ascending: true })
          .limit(limit)
        if (args.type) q = q.eq("type", args.type)
        if (args.search) {
          const s = String(args.search).replace(/,/g, "").trim()
          q = q.or(`registered_name.ilike.%${s}%,tin.ilike.%${s}%`)
        }
        const { data, error } = await q
        if (error) throw error
        return { content: [{ type: "text", text: JSON.stringify({ count: data?.length || 0, taxpayers: data || [] }, null, 2) }] }
      }

      case "list_notifications": {
        let q: any = supabase
          .from("notifications")
          .select("id, action, description, user_name, user_email, created_at", { count: "exact" })
          .order("id", { ascending: false })
          .limit(clampLimit(args.limit))
        q = applyDateRange(q, "created_at", "timestamp", readDateRange(args))
        if (args.action) q = q.eq("action", args.action)
        const { data, error, count } = await q
        if (error) throw error
        return listResult("notifications", data, count)
      }

      // ================= ADMIN WRITE TOOLS =================
      case "list_users": {
        const limit = clampLimit(args.limit, 50)
        let q = supabase
          .from("user_profiles")
          .select("id, auth_user_id, full_name, email, role, status, assigned_area, created_at")
          .order("full_name", { ascending: true })
          .limit(limit)
        if (args.role) q = q.eq("role", args.role)
        if (args.search) {
          const s = String(args.search).replace(/,/g, "").trim()
          q = q.or(`full_name.ilike.%${s}%,email.ilike.%${s}%`)
        }
        const { data, error } = await q
        if (error) throw error
        return { content: [{ type: "text", text: JSON.stringify({ count: data?.length || 0, users: data || [] }, null, 2) }] }
      }

      case "update_cheque_verification": {
        const id = String(args.id || "").trim()
        if (!id) throw new Error("id is required")
        const patch: Record<string, any> = { updated_at: new Date().toISOString() }
        if (args.voucher_number !== undefined) patch.voucher_number = String(args.voucher_number).trim() || null
        if (args.cheque_status) patch.cheque_status = args.cheque_status
        if (args.workflow_status) patch.workflow_status = args.workflow_status
        if (args.accounting_remarks !== undefined) patch.accounting_remarks = String(args.accounting_remarks).trim() || null

        const { data, error } = await supabase
          .from("collector_transactions")
          .update(patch)
          .eq("id", id)
          .select("id, developer_name, voucher_number, cheque_number, cheque_status, workflow_status, accounting_remarks")
          .single()
        if (error) throw error

        await logMcpAudit(auth, toolName, `Updated cheque verification record ${id}`, { id, patch })
        return { content: [{ type: "text", text: JSON.stringify({ updated: data }, null, 2) }] }
      }

      case "update_commission_report_status": {
        const uuid = String(args.uuid || "").trim()
        if (!uuid || !args.status) throw new Error("uuid and status are required")
        const status = toReportStatus(args.status)

        const { data: existing } = await supabase
          .from("commission_report")
          .select("history, report_number")
          .eq("uuid", uuid)
          .single()

        const nextHistory = [
          ...(Array.isArray(existing?.history) ? existing.history : []),
          {
            action: "status_update",
            status,
            remarks: String(args.remarks || "").trim(),
            user_id: auth.keyId || "mcp",
            user_name: `MCP (${auth.keyName})`,
            timestamp: new Date().toISOString(),
          },
        ]

        const { data, error } = await supabase
          .from("commission_report")
          .update({
            status,
            history: nextHistory,
            updated_at: new Date().toISOString(),
          })
          .eq("uuid", uuid)
          .select("uuid, report_number, status, updated_at")
          .single()
        if (error) throw error

        await logMcpAudit(auth, toolName, `Updated Commission Report #${existing?.report_number || uuid} to ${status}`, { uuid, status })
        return { content: [{ type: "text", text: JSON.stringify({ updated: data }, null, 2) }] }
      }

      case "create_record": {
        const table = String(args.table || "")
        if (!(ALLOWED_MUTATION_TABLES as readonly string[]).includes(table)) {
          throw new Error(`Table "${table}" is not allowed for MCP create_record.`)
        }
        const { data, error } = await supabase.from(table).insert([args.data]).select("*").single()
        if (error) throw error
        await logMcpAudit(auth, toolName, `Created record in ${table}`, { table, id: (data as any)?.id })
        return { content: [{ type: "text", text: JSON.stringify({ created: data }, null, 2) }] }
      }

      case "update_record": {
        const table = String(args.table || "")
        const id = String(args.id || "").trim()
        if (!(ALLOWED_MUTATION_TABLES as readonly string[]).includes(table)) {
          throw new Error(`Table "${table}" is not allowed for MCP update_record.`)
        }
        if (!id) throw new Error("id is required")
        let patch = args.patch
        if (table === "commission_vouchers" && patch && typeof patch === "object") {
          // The Slip PDF is rendered in the browser; if an edit touches anything printed on it,
          // clear the stale PDF so the app regenerates it the next time the voucher is viewed.
          const NON_PDF_FIELDS = new Set([
            "attachments",
            "updated_at",
            "is_deleted",
            "deleted_at",
            "generated_pdf_url",
          ])
          const touchesPdf = Object.keys(patch).some((k) => !NON_PDF_FIELDS.has(k))
          if (touchesPdf && !("generated_pdf_url" in patch)) {
            patch = { ...patch, generated_pdf_url: null }
          }
        }
        const { data, error } = await supabase.from(table).update(patch).eq("id", id).select("*").single()
        if (error) throw error
        await logMcpAudit(auth, toolName, `Updated record ${id} in ${table}`, { table, id })
        return { content: [{ type: "text", text: JSON.stringify({ updated: data }, null, 2) }] }
      }

      case "soft_delete_record": {
        const table = String(args.table || "")
        const id = String(args.id || "").trim()
        const allowedSoft = ["sales", "purchases", "expense_requests", "collector_transactions", "commission_vouchers"]
        if (!allowedSoft.includes(table)) throw new Error(`Table "${table}" does not support MCP soft delete.`)
        if (!id) throw new Error("id is required")

        const { data, error } = await supabase
          .from(table)
          .update({ is_deleted: true, updated_at: new Date().toISOString() })
          .eq("id", id)
          .select("id, is_deleted")
          .single()
        if (error) throw error
        await logMcpAudit(auth, toolName, `Soft-deleted record ${id} in ${table}`, { table, id })
        return { content: [{ type: "text", text: JSON.stringify({ soft_deleted: data }, null, 2) }] }
      }

      default:
        return { isError: true, content: [{ type: "text", text: `Tool "${toolName}" is not implemented.` }] }
    }
  } catch (err: any) {
    return {
      isError: true,
      content: [{ type: "text", text: `Error executing ${toolName}: ${err?.message || String(err)}` }],
    }
  }
}
