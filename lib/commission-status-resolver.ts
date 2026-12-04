import { createClient } from "@supabase/supabase-js"
import {
  isRentalOrBrokerageDeveloper,
  type LrAgentSession,
} from "@/lib/lrapp-agent-session"

export interface CommissionStageStep {
  key: "payment" | "report" | "voucher" | "release"
  label: string
  state: "completed" | "current" | "pending" | "issue"
  detail: string
  timestamp?: string | null
}

export interface ResolvedSaleCommissionStatus {
  breakdownUuid: string
  lrsalesid?: string | null
  agentName: string
  client: string
  developer: string
  reservationDate?: string | null
  commType?: string | null
  grossComm: number
  netComm: number
  stageIndex: number // 1..4
  overallBadge: string
  overallTone: "emerald" | "blue" | "amber" | "rose" | "slate"
  headline: string
  friendlyExplanation: string
  nextAction: string
  reportNumber?: number | string | null
  reportStatus?: string | null
  breakdownStatus?: string | null
  voucherNumber?: string | null
  releaseTitle?: string | null
  releaseStatus?: string | null
  potUploaded: boolean
  emailedToTeamAt?: string | null
  secretaryRemarks?: string | null
  accountingRemarks?: string | null
  attachmentCategories: string[]
  stages: CommissionStageStep[]
}

export interface AgentSaleListItem {
  key: string
  breakdownUuid?: string | null
  lrsalesid?: string | null
  client: string
  developer: string
  project?: string | null
  unitNumber?: string | null
  reservationDate?: string | null
  dateAdded?: string | null
  tcp?: number | null
  grossComm?: number | null
  netComm?: number | null
  reportNumber?: number | string | null
  voucherNumber?: string | null
  lrStatus?: string | null
  isCancelled?: boolean
  validationCode?: string | null
  validationLabel?: string | null
  quickStatus: string
  quickTone: "emerald" | "blue" | "amber" | "rose" | "slate"
  hasLrsyncRecord: boolean
}

function getAdminClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key =
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  if (!url || !key) {
    throw new Error("Missing Supabase configuration")
  }
  return createClient(url, key, { auth: { persistSession: false } })
}

function normalizeText(v: any): string {
  return String(v || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
}

/**
 * Build safe name variants for an LR agent whose full name often includes a middle name,
 * e.g. "Darling April Paclipan Tamayo" -> ["Darling April Paclipan Tamayo", "Darling April Tamayo", "Darling Tamayo"]
 */
function buildAgentNamePatterns(fullName: string): string[] {
  const clean = String(fullName || "").replace(/\s+/g, " ").trim()
  if (!clean) return []
  const words = clean.split(" ").filter(Boolean)
  const variants = new Set<string>([clean])
  if (words.length >= 3) {
    // First + Last (drop middle name(s))
    variants.add(`${words[0]} ${words[words.length - 1]}`)
    // First two + Last (e.g. "Darling April Tamayo" from "Darling April Paclipan Tamayo")
    if (words.length >= 4) {
      variants.add(`${words[0]} ${words[1]} ${words[words.length - 1]}`)
    }
  }
  return Array.from(variants)
}

function formatPhp(n: number): string {
  return new Intl.NumberFormat("en-PH", {
    style: "currency",
    currency: "PHP",
    minimumFractionDigits: 2,
  }).format(Number(n) || 0)
}

function formatReleaseStatusLabel(status?: string | null): string {
  switch (String(status || "").toLowerCase()) {
    case "for_invoice_issuance":
      return "For Invoice Issuance"
    case "for_approval":
      return "For Approval"
    case "approved":
      return "Approved & Ready for Release"
    default:
      return status || "Processing"
  }
}

function formatReportStatusLabel(status?: string | null): string {
  switch (String(status || "").toLowerCase().replace(/ /g, "_")) {
    case "new":
      return "New (Submitted)"
    case "ongoing_verification":
      return "Ongoing Verification"
    case "for_approval":
      return "For Approval"
    case "approved":
      return "Approved"
    case "cancelled":
      return "Cancelled"
    default:
      return status || "In Review"
  }
}

function parseAttachmentsSafe(raw: any): any[] {
  if (!raw) return []
  if (Array.isArray(raw)) return raw
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw)
      return Array.isArray(parsed) ? parsed : []
    } catch {
      return []
    }
  }
  return []
}

/**
 * Strictly fetch ONLY commission_agent_breakdown rows belonging to the signed-in LR agent.
 */
async function fetchScopedBreakdownRows(session: LrAgentSession): Promise<any[]> {
  const sb = getAdminClient()
  const rowsById = new Map<string, any>()

  if (session.memberid) {
    const { data } = await sb
      .from("commission_agent_breakdown")
      .select("*")
      .eq("memberid", session.memberid)
      .is("deleted_at", null)
      .order("created_at", { ascending: false })
      .limit(150)
    if (Array.isArray(data)) {
      for (const r of data) rowsById.set(r.uuid, r)
    }
  }

  const patterns = buildAgentNamePatterns(session.name)
  for (const pat of patterns) {
    if (pat.length < 3) continue
    const { data } = await sb
      .from("commission_agent_breakdown")
      .select("*")
      .ilike("agent_name", pat)
      .is("deleted_at", null)
      .order("created_at", { ascending: false })
      .limit(100)
    if (Array.isArray(data)) {
      for (const r of data) {
        if (!rowsById.has(r.uuid)) rowsById.set(r.uuid, r)
      }
    }
  }

  return Array.from(rowsById.values())
}

/**
 * Strictly fetch ONLY commission_vouchers rows belonging to the signed-in LR agent
 * (covers direct vouchers created without a commission_report breakdown, like #17804!).
 */
async function fetchScopedDirectVouchers(session: LrAgentSession): Promise<any[]> {
  const sb = getAdminClient()
  const vouchersById = new Map<string, any>()

  if (session.memberid) {
    const { data } = await sb
      .from("commission_vouchers")
      .select("*")
      .eq("member_id", session.memberid)
      .eq("is_deleted", false)
      .order("created_at", { ascending: false })
      .limit(150)
    if (Array.isArray(data)) {
      for (const v of data) vouchersById.set(v.id, v)
    }
  }

  const patterns = buildAgentNamePatterns(session.name)
  for (const pat of patterns) {
    if (pat.length < 3) continue
    const { data } = await sb
      .from("commission_vouchers")
      .select("*")
      .ilike("agent_name", pat)
      .eq("is_deleted", false)
      .order("created_at", { ascending: false })
      .limit(100)
    if (Array.isArray(data)) {
      for (const v of data) {
        if (!vouchersById.has(v.id)) vouchersById.set(v.id, v)
      }
    }
  }

  return Array.from(vouchersById.values())
}

function buildStatusFromDirectVoucher(
  voucher: any,
  matchedRelease: any | null,
  session: LrAgentSession
): ResolvedSaleCommissionStatus {
  const grossComm = Number(voucher.amount_released) || 0
  const netComm = Number(voucher.total_amount) || 0
  const client = String(voucher.client_name || "Unknown Client").replace(/\s+/g, " ").trim()
  const developer = String(voucher.developer_name || "Unknown Developer").replace(/\s+/g, " ").trim()
  const voucherNum = String(voucher.voucher_number || "")
  const commStatusLabel = voucher.commission_status || voucher.slip_type || "Commission Voucher"

  const potFiles = Array.isArray(matchedRelease?.pot_files) ? matchedRelease.pot_files : []
  const hasPot = potFiles.length > 0
  const emailHistory = Array.isArray(matchedRelease?.email_history) ? matchedRelease.email_history : []
  const latestEmail = emailHistory.length > 0 ? emailHistory[0] : null
  const emailedAt = latestEmail?.sent_at || null

  const releaseStatusKey = String(matchedRelease?.status || "").toLowerCase()
  const isReleased = Boolean(matchedRelease && releaseStatusKey === "approved" && (hasPot || emailedAt))

  const stage1: CommissionStageStep = {
    key: "payment",
    label: "Developer Payment / Sale",
    state: "completed",
    detail: voucher.project_name
      ? `${developer} • ${voucher.project_name}${voucher.unit_number ? ` (${voucher.unit_number})` : ""}`
      : `Verified under ${developer}`,
    timestamp: voucher.reservation_date || null,
  }

  const stage2: CommissionStageStep = {
    key: "report",
    label: "Commission Report",
    state: "completed",
    detail: voucher.source_commission_report_number
      ? `Report #${voucher.source_commission_report_number}`
      : `Processed directly to Voucher (${commStatusLabel})`,
    timestamp: voucher.created_at || null,
  }

  const stage3: CommissionStageStep = {
    key: "voucher",
    label: "Commission Voucher",
    state: "completed",
    detail: `Voucher #${voucherNum} (${formatPhp(netComm)} Net • ${voucher.slip_type || commStatusLabel})`,
    timestamp: voucher.created_at || null,
  }

  const stage4: CommissionStageStep = {
    key: "release",
    label: "Commission Release & POT",
    state: isReleased ? "completed" : matchedRelease ? "current" : "pending",
    detail: matchedRelease
      ? `${matchedRelease.title} — ${formatReleaseStatusLabel(matchedRelease.status)}${
          hasPot ? " • POT Attached" : ""
        }${emailedAt ? " • Sent to Team" : ""}`
      : "Not yet merged into a Commission Release batch",
    timestamp: emailedAt || matchedRelease?.updated_at || matchedRelease?.created_at || null,
  }

  let stageIndex = 3
  let overallBadge = "Voucher Created"
  let overallTone: ResolvedSaleCommissionStatus["overallTone"] = "blue"
  let headline = `Voucher #${voucherNum} created (${formatPhp(netComm)} Net)`
  let friendlyExplanation = `Great news! Your commission for ${client} (${developer}) already has **Commission Voucher #${voucherNum}** created on ${
    voucher.created_at ? new Date(voucher.created_at).toLocaleDateString() : "file"
  } — Gross ${formatPhp(grossComm)}, Net ${formatPhp(netComm)} (${commStatusLabel}). It is currently waiting to be merged into a Commission Release batch.`
  let nextAction = "Accounting will include this voucher in the next team release batch."

  if (isReleased) {
    stageIndex = 4
    overallBadge = "Released & Sent"
    overallTone = "emerald"
    headline = `Released under "${matchedRelease.title}"`
    friendlyExplanation = `Great news! Your commission for ${client} (${developer}) — Net ${formatPhp(netComm)} under **Voucher #${voucherNum}** — is already **Approved & Released** in "${matchedRelease.title}"${
      hasPot ? " with Proof of Transfer attached" : ""
    }${emailedAt ? ` and emailed to your team on ${new Date(emailedAt).toLocaleDateString()}` : ""}.`
    nextAction = "Check with your Team Leader for the release copy/POT, or message Accounting below if you still haven't received your payout."
  } else if (matchedRelease) {
    stageIndex = 4
    overallBadge = formatReleaseStatusLabel(matchedRelease.status)
    overallTone = releaseStatusKey === "approved" ? "emerald" : "amber"
    headline = `In Release "${matchedRelease.title}" — ${formatReleaseStatusLabel(matchedRelease.status)}`
    if (releaseStatusKey === "for_invoice_issuance") {
      friendlyExplanation = `Your commission for ${client} (${developer}) is under **Voucher #${voucherNum}** (Net ${formatPhp(netComm)}) and batched in Release "${matchedRelease.title}". It is currently waiting for **Invoice Issuance / BIR Form 2307** before final approval and transfer.`
      nextAction = "Make sure your Official Sales Invoice / BIR Form 2307 has been submitted to Accounting or your Team Leader."
    } else if (releaseStatusKey === "for_approval") {
      friendlyExplanation = `Your commission for ${client} (${developer}) is batched under Release "${matchedRelease.title}" (**Voucher #${voucherNum}**, Net ${formatPhp(netComm)}) and is currently **For Approval** by management.`
      nextAction = "No action needed from you right now — once approved, Accounting will process the transfer and attach the POT."
    } else {
      friendlyExplanation = `Your commission for ${client} (${developer}) is **Approved** under Release "${matchedRelease.title}" (**Voucher #${voucherNum}**, Net ${formatPhp(netComm)}) and is queued for bank transfer / POT upload.`
      nextAction = "Accounting is finalizing the transfer and Proof of Transfer."
    }
  }

  return {
    breakdownUuid: `voucher-${voucher.id}`,
    lrsalesid: voucher.lrsales_id ? String(voucher.lrsales_id) : null,
    agentName: voucher.agent_name || session.name,
    client,
    developer,
    reservationDate: voucher.reservation_date || null,
    commType: commStatusLabel,
    grossComm,
    netComm,
    stageIndex,
    overallBadge,
    overallTone,
    headline,
    friendlyExplanation,
    nextAction,
    reportNumber: voucher.source_commission_report_number || null,
    reportStatus: null,
    breakdownStatus: commStatusLabel,
    voucherNumber: voucherNum,
    releaseTitle: matchedRelease?.title || null,
    releaseStatus: matchedRelease?.status || null,
    potUploaded: hasPot,
    emailedToTeamAt: emailedAt,
    secretaryRemarks: null,
    accountingRemarks: null,
    attachmentCategories: [],
    stages: [stage1, stage2, stage3, stage4],
  }
}

/**
 * Enrich scoped breakdown rows AND direct vouchers across all 4 stages:
 * Sale/Cheque -> Commission Report -> Commission Voucher -> Commission Release
 */
async function fetchAllScopedCommissionStatuses(
  session: LrAgentSession
): Promise<ResolvedSaleCommissionStatus[]> {
  const sb = getAdminClient()
  const [rows, directVouchers] = await Promise.all([
    fetchScopedBreakdownRows(session),
    fetchScopedDirectVouchers(session),
  ])

  if (rows.length === 0 && directVouchers.length === 0) return []

  const reportUuids = Array.from(new Set(rows.map((r) => r.commission_report_uuid).filter(Boolean)))
  const salesUuids = Array.from(new Set(rows.map((r) => r.sales_uuid).filter(Boolean)))
  const breakdownUuids = rows.map((r) => r.uuid).filter(Boolean)

  const [reportsRes, salesRes, linkedVouchersRes] = await Promise.all([
    reportUuids.length > 0
      ? sb
          .from("commission_report")
          .select("uuid, report_number, status, remarks, accounting_pot, secretary_pot, created_at, updated_at")
          .in("uuid", reportUuids)
      : Promise.resolve({ data: [] as any[] }),
    salesUuids.length > 0
      ? sb
          .from("sales")
          .select("id, invoice_number, pickup_date, date_deposited, bank_name, total_actual_amount")
          .in("id", salesUuids)
      : Promise.resolve({ data: [] as any[] }),
    breakdownUuids.length > 0
      ? sb
          .from("commission_vouchers")
          .select("*")
          .in("source_agent_breakdown_uuid", breakdownUuids)
          .eq("is_deleted", false)
      : Promise.resolve({ data: [] as any[] }),
  ])

  const reportMap = new Map<string, any>()
  for (const r of reportsRes.data || []) reportMap.set(r.uuid, r)

  const salesMap = new Map<string, any>()
  for (const s of salesRes.data || []) salesMap.set(String(s.id), s)

  const allVouchersMap = new Map<string, any>()
  for (const v of linkedVouchersRes.data || []) allVouchersMap.set(v.id, v)
  for (const v of directVouchers) allVouchersMap.set(v.id, v)

  const vouchersByBreakdown = new Map<string, any[]>()
  const vouchersByLrSalesId = new Map<string, any[]>()
  const allVoucherIds: string[] = []
  const allVoucherNums: string[] = []

  allVouchersMap.forEach((v) => {
    if (v.id) allVoucherIds.push(v.id)
    if (v.voucher_number) allVoucherNums.push(String(v.voucher_number))
    if (v.source_agent_breakdown_uuid) {
      const k = v.source_agent_breakdown_uuid
      if (!vouchersByBreakdown.has(k)) vouchersByBreakdown.set(k, [])
      vouchersByBreakdown.get(k)!.push(v)
    }
    if (v.lrsales_id) {
      const lk = String(v.lrsales_id)
      if (!vouchersByLrSalesId.has(lk)) vouchersByLrSalesId.set(lk, [])
      vouchersByLrSalesId.get(lk)!.push(v)
    }
  })

  // Fetch releases that contain any of these vouchers
  let releasesList: any[] = []
  if (allVoucherIds.length > 0 || allVoucherNums.length > 0) {
    const { data: relData } = await sb
      .from("commission_releases")
      .select("id, title, status, status_history, email_history, pot_files, voucher_ids, voucher_numbers, team_name, team_leader_name, created_at, updated_at")
      .order("created_at", { ascending: false })
      .limit(250)
    releasesList = relData || []
  }

  const findReleaseForVoucher = (voucher: any | null) => {
    if (!voucher) return null
    return (
      releasesList.find((rel) => {
        const ids = Array.isArray(rel.voucher_ids) ? rel.voucher_ids.map(String) : []
        const nums = Array.isArray(rel.voucher_numbers) ? rel.voucher_numbers.map(String) : []
        return (
          (voucher.id && ids.includes(String(voucher.id))) ||
          (voucher.voucher_number && nums.includes(String(voucher.voucher_number)))
        )
      }) || null
    )
  }

  const consumedVoucherIds = new Set<string>()
  const results: ResolvedSaleCommissionStatus[] = []

  // 1. Build statuses for all commission_agent_breakdown rows
  for (const row of rows) {
    const report = reportMap.get(row.commission_report_uuid)
    const sale = row.sales_uuid ? salesMap.get(String(row.sales_uuid)) : null
    const linkedVouchers =
      vouchersByBreakdown.get(row.uuid) ||
      (row.lrsalesid ? vouchersByLrSalesId.get(String(row.lrsalesid)) : undefined) ||
      []
    const agentVoucher =
      linkedVouchers.find((v) => String(v.recipient_role || "agent") === "agent") ||
      linkedVouchers[0] ||
      null

    if (agentVoucher?.id) consumedVoucherIds.add(agentVoucher.id)

    const matchedRelease = findReleaseForVoucher(agentVoucher)

    const agentAttachments = parseAttachmentsSafe(row.attachments)
    const reportAccAttachments = parseAttachmentsSafe(report?.accounting_pot)
    const reportSecAttachments = parseAttachmentsSafe(report?.secretary_pot)
    const allCategories = Array.from(
      new Set(
        [...agentAttachments, ...reportAccAttachments, ...reportSecAttachments]
          .map((a) => a?.categoryLabel || a?.category)
          .filter(Boolean)
      )
    ) as string[]

    const potFiles = Array.isArray(matchedRelease?.pot_files) ? matchedRelease.pot_files : []
    const hasPot =
      potFiles.length > 0 ||
      allCategories.some((c) => String(c).toLowerCase().includes("proof") || String(c).toLowerCase().includes("pot"))

    const emailHistory = Array.isArray(matchedRelease?.email_history) ? matchedRelease.email_history : []
    const latestEmail = emailHistory.length > 0 ? emailHistory[0] : null
    const emailedAt = latestEmail?.sent_at || null

    const grossComm = Number(row.comm) || Number(agentVoucher?.amount_released) || 0
    const netComm = Number(row.agent_net_comm) || Number(agentVoucher?.total_amount) || 0

    const hasPayment = Boolean(sale?.invoice_number || sale?.date_deposited || row.invoice_number)
    const stage1: CommissionStageStep = {
      key: "payment",
      label: "Developer Payment / Sale",
      state: hasPayment ? "completed" : row.is_unencoded_sale ? "current" : "completed",
      detail: sale?.date_deposited
        ? `Deposited (${sale.bank_name || "Bank"}) • Invoice #${sale.invoice_number || row.invoice_number || "N/A"}`
        : sale?.invoice_number || row.invoice_number
          ? `Recorded under Invoice #${sale?.invoice_number || row.invoice_number}`
          : row.is_unencoded_sale
            ? "Logged as Unencoded Sale (pending official invoice link)"
            : "Included in Commission Report",
      timestamp: sale?.date_deposited || sale?.pickup_date || null,
    }

    const reportStatusKey = String(report?.status || "").toLowerCase().replace(/ /g, "_")
    const reportCancelled = reportStatusKey === "cancelled"
    const reportApproved = reportStatusKey === "approved"
    const stage2: CommissionStageStep = {
      key: "report",
      label: "Commission Report",
      state: reportCancelled
        ? "issue"
        : reportApproved || Boolean(agentVoucher)
          ? "completed"
          : "current",
      detail: report
        ? `Report #${report.report_number} — ${formatReportStatusLabel(report.status)}`
        : `Report #${row.commission_report_number || "N/A"}`,
      timestamp: report?.updated_at || report?.created_at || row.created_at || null,
    }

    const stage3: CommissionStageStep = {
      key: "voucher",
      label: "Commission Voucher",
      state: agentVoucher ? "completed" : reportApproved ? "current" : "pending",
      detail: agentVoucher
        ? `Voucher #${agentVoucher.voucher_number} (${formatPhp(netComm)} Net)`
        : "Waiting for accounting to generate voucher",
      timestamp: agentVoucher?.created_at || null,
    }

    const releaseStatusKey = String(matchedRelease?.status || "").toLowerCase()
    const isReleased = Boolean(matchedRelease && releaseStatusKey === "approved" && (hasPot || emailedAt))
    const stage4: CommissionStageStep = {
      key: "release",
      label: "Commission Release & POT",
      state: isReleased ? "completed" : matchedRelease ? "current" : "pending",
      detail: matchedRelease
        ? `${matchedRelease.title} — ${formatReleaseStatusLabel(matchedRelease.status)}${
            hasPot ? " • POT Attached" : ""
          }${emailedAt ? " • Sent to Team" : ""}`
        : "Not yet batched into a Commission Release",
      timestamp: emailedAt || matchedRelease?.updated_at || matchedRelease?.created_at || null,
    }

    let stageIndex = 2
    let overallBadge = formatReportStatusLabel(report?.status || row.status)
    let overallTone: ResolvedSaleCommissionStatus["overallTone"] = "blue"
    let headline = ""
    let friendlyExplanation = ""
    let nextAction = ""

    if (reportCancelled) {
      stageIndex = 2
      overallBadge = "Cancelled"
      overallTone = "rose"
      headline = `Report #${report?.report_number} was marked Cancelled`
      friendlyExplanation = `I checked your sale for ${row.client || "this client"} (${row.developer || "Developer"}), and Commission Report #${report?.report_number} is currently marked as Cancelled.`
      nextAction = "If you believe this should be reopened or re-processed, click 'Ask Accounting' below to open a support thread."
    } else if (isReleased) {
      stageIndex = 4
      overallBadge = "Released & Sent"
      overallTone = "emerald"
      headline = `Released under "${matchedRelease.title}"`
      friendlyExplanation = `Great news! Your commission for ${row.client || "this client"} (${row.developer || "Developer"}) — Net ${formatPhp(netComm)} under Voucher #${agentVoucher?.voucher_number} — is already Approved & Released in "${matchedRelease.title}"${hasPot ? " with Proof of Transfer attached" : ""}${emailedAt ? ` and emailed to your team on ${new Date(emailedAt).toLocaleDateString()}` : ""}.`
      nextAction = "Check with your Team Leader for the release copy/POT, or message Accounting below if you still haven't received your payout."
    } else if (matchedRelease) {
      stageIndex = 4
      overallBadge = formatReleaseStatusLabel(matchedRelease.status)
      overallTone = releaseStatusKey === "approved" ? "emerald" : "amber"
      headline = `In Release "${matchedRelease.title}" — ${formatReleaseStatusLabel(matchedRelease.status)}`
      if (releaseStatusKey === "for_invoice_issuance") {
        friendlyExplanation = `Your commission for ${row.client || "this client"} (${row.developer || "Developer"}) is already in Voucher #${agentVoucher?.voucher_number} and batched under Release "${matchedRelease.title}". It is currently waiting for **Invoice Issuance / BIR Form 2307** before final approval and transfer.`
        nextAction = "Make sure your Official Sales Invoice / BIR Form 2307 has been submitted to Accounting or your Team Leader."
      } else if (releaseStatusKey === "for_approval") {
        friendlyExplanation = `Your commission for ${row.client || "this client"} (${row.developer || "Developer"}) is batched under Release "${matchedRelease.title}" (Voucher #${agentVoucher?.voucher_number}) and is currently **For Approval** by management.`
        nextAction = "No action needed from you right now — once approved, Accounting will process the transfer and attach the POT."
      } else {
        friendlyExplanation = `Your commission for ${row.client || "this client"} (${row.developer || "Developer"}) is **Approved** under Release "${matchedRelease.title}" (Voucher #${agentVoucher?.voucher_number}) and is queued for bank transfer / POT upload.`
        nextAction = "Accounting is finalizing the transfer and Proof of Transfer."
      }
    } else if (agentVoucher) {
      stageIndex = 3
      overallBadge = "Voucher Created"
      overallTone = "blue"
      headline = `Voucher #${agentVoucher.voucher_number} generated (${formatPhp(netComm)} Net)`
      friendlyExplanation = `Your commission for ${row.client || "this client"} (${row.developer || "Developer"}) already has Commission Voucher #${agentVoucher.voucher_number} created (Gross ${formatPhp(grossComm)}, Net ${formatPhp(netComm)}). It is waiting to be merged into a Commission Release batch.`
      nextAction = "Accounting will group this voucher into the next team release batch."
    } else {
      stageIndex = 2
      overallBadge = formatReportStatusLabel(report?.status || row.status)
      overallTone = reportApproved ? "blue" : "amber"
      headline = `In Commission Report #${report?.report_number || row.commission_report_number}`
      friendlyExplanation = `Your sale for ${row.client || "this client"} (${row.developer || "Developer"}) is logged in Commission Report #${report?.report_number || row.commission_report_number} with status **${formatReportStatusLabel(report?.status || row.status)}** (Gross ${formatPhp(grossComm)}${netComm > 0 ? `, Net ${formatPhp(netComm)}` : ""}). A Commission Voucher has not been generated yet.`
      nextAction =
        row.accounting_remarks || row.secretary_remarks
          ? `Note on file: "${row.accounting_remarks || row.secretary_remarks}"`
          : "Accounting is currently reviewing/verifying this commission report before generating the voucher."
    }

    results.push({
      breakdownUuid: row.uuid,
      lrsalesid: row.lrsalesid ? String(row.lrsalesid) : null,
      agentName: row.agent_name || session.name,
      client: row.client || "Unknown Client",
      developer: row.developer || "Unknown Developer",
      reservationDate: row.reservation_date || null,
      commType: row.comm_type || "COMM",
      grossComm,
      netComm,
      stageIndex,
      overallBadge,
      overallTone,
      headline,
      friendlyExplanation,
      nextAction,
      reportNumber: report?.report_number || row.commission_report_number || null,
      reportStatus: report?.status || null,
      breakdownStatus: row.status || null,
      voucherNumber: agentVoucher?.voucher_number || null,
      releaseTitle: matchedRelease?.title || null,
      releaseStatus: matchedRelease?.status || null,
      potUploaded: hasPot,
      emailedToTeamAt: emailedAt,
      secretaryRemarks: row.secretary_remarks || null,
      accountingRemarks: row.accounting_remarks || null,
      attachmentCategories: allCategories,
      stages: [stage1, stage2, stage3, stage4],
    })
  }

  // 2. Append standalone direct vouchers (created directly on Vouchers page without a report breakdown)
  for (const v of directVouchers) {
    if (consumedVoucherIds.has(v.id)) continue
    const matchedRelease = findReleaseForVoucher(v)
    results.push(buildStatusFromDirectVoucher(v, matchedRelease, session))
  }

  return results
}

export async function getAgentSalesOverview(
  session: LrAgentSession,
  externalSales: Array<{
    lrsalesid: string
    client: string
    developer: string
    project?: string | null
    unit_num?: string | null
    reservation_date?: string | null
    date_added?: string | null
    tcp?: number | null
    commission?: number | null
    status?: string | null
    is_cancelled?: boolean
    validation_code?: string | null
    validation_label?: string | null
  }> = [],
  includeUnmatchedLrsync = true
): Promise<AgentSaleListItem[]> {
  const enriched = await fetchAllScopedCommissionStatuses(session)

  const byLrId = new Map<string, ResolvedSaleCommissionStatus>()
  const byClientDev = new Map<string, ResolvedSaleCommissionStatus>()
  for (const st of enriched) {
    if (st.lrsalesid && !byLrId.has(String(st.lrsalesid))) {
      byLrId.set(String(st.lrsalesid), st)
    }
    const cdKey = `${normalizeText(st.client)}||${normalizeText(st.developer)}`
    if (cdKey !== "||" && !byClientDev.has(cdKey)) {
      byClientDev.set(cdKey, st)
    }
  }

  const items: AgentSaleListItem[] = []
  const usedKeys = new Set<string>()

  for (const ext of externalSales) {
    if (isRentalOrBrokerageDeveloper(ext.developer)) continue
    const cdKey = `${normalizeText(ext.client)}||${normalizeText(ext.developer)}`
    const matched =
      (ext.lrsalesid ? byLrId.get(String(ext.lrsalesid)) : undefined) ||
      byClientDev.get(cdKey)

    if (matched) {
      usedKeys.add(matched.breakdownUuid)
      items.push({
        key: `lr-${ext.lrsalesid || matched.breakdownUuid}`,
        breakdownUuid: matched.breakdownUuid,
        lrsalesid: ext.lrsalesid || matched.lrsalesid,
        client: ext.client || matched.client,
        developer: ext.developer || matched.developer,
        project: ext.project || null,
        unitNumber: ext.unit_num || null,
        reservationDate: ext.reservation_date || matched.reservationDate,
        dateAdded: ext.date_added || null,
        tcp: ext.tcp ?? null,
        grossComm: matched.grossComm,
        netComm: matched.netComm,
        reportNumber: matched.reportNumber,
        voucherNumber: matched.voucherNumber,
        lrStatus: ext.status || null,
        isCancelled: Boolean(ext.is_cancelled),
        validationCode: ext.validation_code || null,
        validationLabel: ext.validation_label || null,
        quickStatus: matched.overallBadge,
        quickTone: matched.overallTone,
        hasLrsyncRecord: true,
      })
    } else {
      items.push({
        key: `ext-${ext.lrsalesid || ext.client}-${ext.reservation_date || ""}`,
        breakdownUuid: null,
        lrsalesid: ext.lrsalesid || null,
        client: ext.client,
        developer: ext.developer,
        project: ext.project || null,
        unitNumber: ext.unit_num || null,
        reservationDate: ext.reservation_date || null,
        dateAdded: ext.date_added || null,
        tcp: ext.tcp ?? null,
        grossComm: ext.commission ?? null,
        netComm: null,
        reportNumber: null,
        voucherNumber: null,
        lrStatus: ext.status || null,
        isCancelled: Boolean(ext.is_cancelled),
        validationCode: ext.validation_code || null,
        validationLabel: ext.validation_label || null,
        quickStatus: ext.is_cancelled
          ? "Cancelled (LR)"
          : ext.status
            ? `LR: ${ext.status}`
            : "No Accounting Record Yet",
        quickTone: ext.is_cancelled ? "rose" : "slate",
        hasLrsyncRecord: false,
      })
    }
  }

  if (includeUnmatchedLrsync) {
    for (const st of enriched) {
      if (usedKeys.has(st.breakdownUuid)) continue
      if (isRentalOrBrokerageDeveloper(st.developer)) continue
      items.push({
        key: `bd-${st.breakdownUuid}`,
        breakdownUuid: st.breakdownUuid,
        lrsalesid: st.lrsalesid,
        client: st.client,
        developer: st.developer,
        reservationDate: st.reservationDate,
        grossComm: st.grossComm,
        netComm: st.netComm,
        reportNumber: st.reportNumber,
        voucherNumber: st.voucherNumber,
        quickStatus: st.overallBadge,
        quickTone: st.overallTone,
        hasLrsyncRecord: true,
      })
    }
  }

  return items
}

export async function resolveCommissionFollowUp(
  session: LrAgentSession,
  params: {
    breakdownUuid?: string | null
    lrsalesid?: string | null
    clientName?: string | null
    developerName?: string | null
    query?: string | null
  }
): Promise<{
  found: boolean
  matches: ResolvedSaleCommissionStatus[]
}> {
  const allStatuses = await fetchAllScopedCommissionStatuses(session)
  if (allStatuses.length === 0) {
    return { found: false, matches: [] }
  }

  const isSpecificSaleLookup = Boolean(
    params.breakdownUuid || params.lrsalesid || params.clientName
  )

  let matched: ResolvedSaleCommissionStatus[] = []

  // 1. Exact breakdownUuid / voucher id match
  if (params.breakdownUuid) {
    matched = allStatuses.filter((s) => s.breakdownUuid === params.breakdownUuid)
  }

  // 2. Exact lrsalesid match (matches BOTH commission_agent_breakdown.lrsalesid AND commission_vouchers.lrsales_id!)
  if (matched.length === 0 && params.lrsalesid) {
    matched = allStatuses.filter((s) => String(s.lrsalesid || "") === String(params.lrsalesid))
  }

  // 3. Strict client (+ developer) match when a specific sale was selected
  if (matched.length === 0 && params.clientName) {
    const clientWords = normalizeText(params.clientName)
      .split(" ")
      .filter((w) => w.length >= 2 && w !== "na" && w !== "n")
    const qClient = normalizeText(params.clientName)
    const qDev = normalizeText(params.developerName)

    if (clientWords.length > 0) {
      matched = allStatuses.filter((s) => {
        const rc = normalizeText(s.client)
        if (!rc) return false
        const exactOrAllWords =
          rc === qClient || clientWords.every((w) => rc.includes(w))
        if (!exactOrAllWords) return false

        if (qDev) {
          const rd = normalizeText(s.developer)
          if (rd && !rd.includes(qDev) && !qDev.includes(rd)) {
            const devWords = qDev.split(" ").filter((w) => w.length >= 3)
            const devOverlap = devWords.some((w) => rd.includes(w))
            if (!devOverlap) return false
          }
        }
        return true
      })
    }
  }

  if (isSpecificSaleLookup) {
    return { found: matched.length > 0, matches: matched.slice(0, 3) }
  }

  // 4. Free-text query match (requires ALL non-stopword tokens to match)
  if (matched.length === 0 && params.query) {
    const stopWords = new Set([
      "hi", "hello", "hey", "please", "pls", "check", "status", "commission", "comm",
      "sale", "sales", "my", "for", "of", "on", "the", "is", "what", "whats", "update",
      "follow", "up", "followup", "client", "developer", "agent", "report", "voucher",
      "release", "can", "you", "me", "about", "any", "na", "po", "ba", "ung", "yung",
    ])
    const words = normalizeText(params.query)
      .split(" ")
      .filter((w) => w.length >= 2 && !stopWords.has(w))

    if (words.length > 0) {
      matched = allStatuses.filter((s) => {
        const hay = normalizeText(
          `${s.client || ""} ${s.developer || ""} ${s.reportNumber || ""} ${s.voucherNumber || ""} ${s.lrsalesid || ""}`
        )
        return words.every((w) => hay.includes(w))
      })
    }
  }

  return { found: matched.length > 0, matches: matched.slice(0, 5) }
}
