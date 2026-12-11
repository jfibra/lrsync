import {
  LIMIT_PROP,
  applyDateRange,
  clampLimit,
  dateRangeProps,
  daysSince,
  escapeLike,
  fetchAllRows,
  readDateRange,
  textResult,
  toCents,
  type DateRange,
  type SupabaseAdmin,
  type ToolResult,
} from "@/lib/mcp-helpers"

/**
 * Agent commission tools for the MCP server (Admin / Super Admin only; see staffOnly in lib/mcp-server.ts).
 *
 * Data model, as it stands in the database:
 * - commission_agent_breakdown: one row per agent sale inside a Commission Report, with the agent's,
 *   Team Leader's (tl_*) and Unit Manager's (um_*) shares.
 * - commission_vouchers: one slip per recipient. Only vouchers made with "To Vouchers" point back to their
 *   report row (source_agent_breakdown_uuid); most are made directly and are matched here by client + name.
 * - commission_releases: batches of vouchers (voucher_ids / voucher_numbers) with status, POT files and email history.
 * Bank account columns are never selected.
 */

export interface CommissionToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, any>
}

export type Role = "agent" | "team_leader" | "unit_manager"

export const ROLE_COLUMNS: Record<Role, { name: string; rate: string; share: string; vat: string; ewt: string; net: string }> = {
  agent: { name: "agent_name", rate: "agents_rate", share: "agent_amount", vat: "agent_vat", ewt: "agent_ewt", net: "agent_net_comm" },
  team_leader: { name: "tl_name", rate: "tl_rate", share: "tl_amount", vat: "tl_vat", ewt: "tl_ewt", net: "tl_net_comm" },
  unit_manager: { name: "um_name", rate: "um_rate", share: "um_amount", vat: "um_vat", ewt: "um_ewt", net: "um_net_comm" },
}
export const ROLES = Object.keys(ROLE_COLUMNS) as Role[]
export const ROLE_LABEL: Record<string, string> = { agent: "Agent", team_leader: "Team Leader", unit_manager: "Unit Manager" }

const BREAKDOWN_COLUMNS = [
  "uuid",
  "deleted_at",
  "commission_report_uuid",
  "commission_report_number",
  "developer",
  "client",
  "reservation_date",
  "comm",
  "comm_type",
  "status",
  "calculation_type",
  "developers_rate",
  "created_at",
  "is_unencoded_sale",
  "invoice_number",
  "lrsalesid",
  "sales_uuid",
  "team_name",
  "accounting_remarks",
  "secretary_remarks",
  ...ROLES.flatMap((r) => Object.values(ROLE_COLUMNS[r])),
].join(", ")

const VOUCHER_COLUMNS =
  "id, is_deleted, parent_voucher_id, commission_status, voucher_number, recipient_role, agent_name, developer_name, client_name, project_name, unit_number, slip_type, amount_released, total_amount, withholding_tax, vat_amount, created_at, assigned_area, is_converted_from_report, source_commission_report_number, source_agent_breakdown_uuid, lrsales_id, team_name"

const RELEASE_COLUMNS =
  "id, title, status, created_at, voucher_ids, voucher_numbers, pot_files, email_history, status_history, team_name, team_leader_name, assigned_area, total_net_comm"

const NAME_PROP = {
  type: "string",
  description: "Person's name in any order, e.g. 'Juan dela Cruz' or 'dela cruz juan'. Every word must appear in the name.",
}

export const COMMISSION_TOOLS: CommissionToolDefinition[] = [
  {
    name: "get_agent_commissions",
    description:
      "[Admin / Super Admin] Everything about one person's commissions: the commission lines computed for them in Commission Reports (as agent, Team Leader or Unit Manager: gross commission, share, VAT, EWT, net pay, report status) and the vouchers (slips) issued to them with each voucher's release stage. Includes totals by report status and by release stage, a breakdown of where it came from (by developer, client and month), likely duplicate lines, and other spellings of the name. Use for 'how much commission does X have', 'where did X's commission come from', 'what has been released to X', 'what is still pending for X'. Answer with the totals, then every item in attention, then the by_developer and by_client tables. Bank account numbers are never returned.",
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: NAME_PROP,
        role: {
          type: "string",
          enum: ["any", "agent", "team_leader", "unit_manager"],
          description: "Only lines where the person is this role. Default: any",
        },
        developer: { type: "string", description: "Only this developer (partial name)" },
        client: { type: "string", description: "Only this buyer / client (partial name)" },
        ...dateRangeProps("the report date for report lines and the voucher date for vouchers (Philippine time)"),
        limit: { ...LIMIT_PROP, description: "Max report lines and max vouchers listed (1-100, default 25). Totals always cover everything." },
      },
    },
  },
  {
    name: "track_commission",
    description:
      "[Admin / Super Admin] Follow one commission step by step: developer payment (Sales record) → Commission Report → Voucher → Release (proof of transfer, email to the team), with dates, who changed what, the current stage and the next step. Find it by buyer/client name, report number, voucher number or LR App sale ID; add name or developer to narrow it down.",
    inputSchema: {
      type: "object",
      properties: {
        client: { type: "string", description: "Buyer / client name (any order)" },
        report_number: { type: "string", description: "Commission Report number, e.g. 12112026093015" },
        voucher_number: { type: "string", description: "Voucher number, e.g. CR11252026162150-05" },
        lr_sale_id: { type: "string", description: "LR App sale ID" },
        name: { ...NAME_PROP, description: "Agent, Team Leader or Unit Manager name, to narrow the search" },
        developer: { type: "string", description: "Developer name (partial), to narrow the search" },
      },
    },
  },
  {
    name: "list_pending_commissions",
    description:
      "[Admin / Super Admin] Commission work that is waiting, oldest first: vouchers not yet in a release, releases waiting for invoice/2307 or approval, approved releases without proof of transfer or not yet emailed, reports in verification or for approval, approved reports with no vouchers, and reports still marked new. Default bucket 'summary' gives the count, peso total and oldest items of each.",
    inputSchema: {
      type: "object",
      properties: {
        bucket: {
          type: "string",
          enum: [
            "summary",
            "vouchers_not_in_release",
            "releases_for_invoice_issuance",
            "releases_for_approval",
            "releases_awaiting_transfer",
            "releases_not_emailed",
            "reports_in_progress",
            "approved_reports_without_vouchers",
            "reports_new",
          ],
          description: "Which list. Default: summary of all of them",
        },
        older_than_days: { type: "number", description: "Only items waiting at least this many days" },
        area: { type: "string", description: "Assigned area for vouchers and releases (reports have no area)" },
        limit: LIMIT_PROP,
      },
    },
  },
]

export const COMMISSION_TOOL_NAMES = new Set(COMMISSION_TOOLS.map((t) => t.name))

// ================= small helpers =================

export function normName(value: unknown): string {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
}

/** Search words: letters and digits only, so they are safe inside PostgREST filter strings. */
export function nameWords(value: unknown): string[] {
  return normName(value)
    .split(" ")
    .filter((w) => w.length > 1)
    .slice(0, 6)
}

/**
 * Every search word starts a word of the name ("ana" matches "Ana Reyes", not "Mariana").
 * Names typed without spaces ("AlejandroManalac") match the full search typed in the same order.
 */
export function nameMatches(value: unknown, words: string[]): boolean {
  if (words.length === 0) return false
  const name = normName(value)
  if (words.every((w) => ` ${name}`.includes(` ${w}`))) return true
  return words.length > 1 && name.replace(/ /g, "").includes(words.join(""))
}

/** One key per person however the spaces were typed */
export function personKey(value: unknown): string {
  return normName(value).replace(/ /g, "")
}

export function anyColumnHasWords(columns: string[], words: string[]): string {
  return columns
    .map((c) => (words.length === 1 ? `${c}.ilike.%${words[0]}%` : `and(${words.map((w) => `${c}.ilike.%${w}%`).join(",")})`))
    .join(",")
}

export function ilikeWords(q: any, column: string, words: string[]) {
  for (const w of words) q = q.ilike(column, `%${w}%`)
  return q
}

export function normStatus(value: unknown): string {
  return String(value ?? "").toLowerCase().replace(/_/g, " ").trim()
}

export function clean(value: unknown): string | null {
  const text = String(value ?? "").replace(/\s+/g, " ").trim()
  return text || null
}

export function num(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

export function pesos(cents: number): number {
  return cents / 100
}

export function phDate(value: unknown): string | null {
  if (!value) return null
  const ms = new Date(String(value)).getTime()
  if (Number.isNaN(ms)) return String(value)
  return new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

async function loadByIds(
  supabase: SupabaseAdmin,
  table: string,
  idColumn: string,
  ids: string[],
  columns: string
): Promise<any[]> {
  const unique = [...new Set(ids.filter(Boolean).map(String))]
  const chunks: string[][] = []
  for (let i = 0; i < unique.length; i += 150) chunks.push(unique.slice(i, i + 150))
  const results = await Promise.all(chunks.map((chunk) => supabase.from(table).select(columns).in(idColumn, chunk)))
  const rows: any[] = []
  for (const res of results) {
    if (res.error) throw res.error
    rows.push(...(res.data || []))
  }
  return rows
}

// ================= releases & stages =================

interface ReleaseIndex {
  byVoucherId: Map<string, any>
  byVoucherNumber: Map<string, any>
}

export async function loadReleaseIndex(supabase: SupabaseAdmin): Promise<{ releases: any[]; index: ReleaseIndex }> {
  const { rows } = await fetchAllRows((withCount) =>
    supabase
      .from("commission_releases")
      .select(RELEASE_COLUMNS, withCount ? { count: "exact" } : undefined)
      .order("id", { ascending: true })
  )
  const index: ReleaseIndex = { byVoucherId: new Map(), byVoucherNumber: new Map() }
  for (const rel of rows) {
    const ids = Array.isArray(rel.voucher_ids) ? rel.voucher_ids : []
    for (const id of ids) index.byVoucherId.set(String(id), rel)
    // Voucher numbers are not unique (e.g. one number on dozens of slips), so a release is matched by
    // number only when it has no voucher ids at all
    if (ids.length === 0) {
      for (const n of Array.isArray(rel.voucher_numbers) ? rel.voucher_numbers : []) index.byVoucherNumber.set(String(n), rel)
    }
  }
  return { releases: rows, index }
}

export function releaseOf(voucher: any, index: ReleaseIndex): any | null {
  return index.byVoucherId.get(String(voucher.id)) || index.byVoucherNumber.get(String(voucher.voucher_number)) || null
}

function potCount(rel: any): number {
  return Array.isArray(rel?.pot_files) ? rel.pot_files.length : 0
}

function lastEmail(rel: any): any | null {
  return Array.isArray(rel?.email_history) && rel.email_history.length > 0 ? rel.email_history[0] : null
}

function lastReleaseStatusChange(rel: any): any | null {
  return Array.isArray(rel?.status_history) && rel.status_history.length > 0 ? rel.status_history[0] : null
}

type StageKey =
  | "not_in_release"
  | "for_invoice_issuance"
  | "for_approval"
  | "approved_awaiting_transfer"
  | "released"
  | "in_release_other"

export const STAGE_LABEL: Record<StageKey, string> = {
  not_in_release: "Voucher issued, not yet in a release",
  for_invoice_issuance: "In a release, waiting for invoice / BIR 2307",
  for_approval: "In a release, waiting for approval",
  approved_awaiting_transfer: "Release approved, waiting for proof of transfer or email",
  released: "Released (approved, with proof of transfer or emailed to the team)",
  in_release_other: "In a release",
}

/** Same rule as the agent Commission Assistant: released = approved + (POT uploaded or emailed). */
export function stageOf(rel: any | null): StageKey {
  if (!rel) return "not_in_release"
  const status = normStatus(rel.status).replace(/ /g, "_")
  if (status === "for_invoice_issuance") return "for_invoice_issuance"
  if (status === "for_approval") return "for_approval"
  if (status === "approved") return potCount(rel) > 0 || lastEmail(rel) ? "released" : "approved_awaiting_transfer"
  return "in_release_other"
}

function releaseSummary(rel: any | null) {
  if (!rel) return null
  const email = lastEmail(rel)
  const change = lastReleaseStatusChange(rel)
  return {
    title: rel.title,
    status: normStatus(rel.status),
    team: rel.team_name || null,
    team_leader: rel.team_leader_name || null,
    created: phDate(rel.created_at),
    proof_of_transfer_files: potCount(rel),
    emailed_at: email ? phDate(email.sent_at) : null,
    emailed_to: email ? email.to_name || (Array.isArray(email.to_emails) ? email.to_emails.join(", ") : null) : null,
    last_status_change: change
      ? { from: normStatus(change.from_status), to: normStatus(change.to_status), by: change.changed_by_name, on: phDate(change.changed_at) }
      : null,
  }
}

function voucherOut(v: any, index: ReleaseIndex) {
  const rel = releaseOf(v, index)
  const stage = stageOf(rel)
  return {
    voucher_number: v.voucher_number,
    date: phDate(v.created_at),
    recipient: clean(v.agent_name),
    role: ROLE_LABEL[v.recipient_role || "agent"] || v.recipient_role,
    developer: clean(v.developer_name),
    client: clean(v.client_name),
    project: [v.project_name, v.unit_number].filter(Boolean).join(" ") || null,
    slip_type: v.slip_type,
    release_tranche: v.commission_status || null,
    commission_before_tax: pesos(voucherBeforeTaxCents(v)),
    net_pay: num(v.total_amount),
    withholding_tax: num(v.withholding_tax),
    vat: num(v.vat_amount),
    released_from_developer: num(v.amount_released),
    area: v.assigned_area || null,
    made_from_report: v.is_converted_from_report ? String(v.source_commission_report_number ?? "yes") : null,
    stage: STAGE_LABEL[stage],
    release: releaseSummary(rel),
  }
}

function reportLine(row: any, role: Role, report: any | null, linkedVoucher: any | null, index: ReleaseIndex) {
  const c = ROLE_COLUMNS[role]
  const reportStatus = report ? normStatus(report.status) : "unknown"
  return {
    report_number: String(row.commission_report_number ?? report?.report_number ?? ""),
    report_status: reportStatus,
    report_date: phDate(report?.created_at || row.created_at),
    role: ROLE_LABEL[role],
    name: clean(row[c.name]),
    developer: row.developer,
    client: row.client,
    reservation_date: row.reservation_date || null,
    release_tranche: row.status || null,
    comm_type: row.comm_type || null,
    calculation_type: row.calculation_type || null,
    gross_commission: num(row.comm),
    rate: num(row[c.rate]),
    developer_rate: num(row.developers_rate),
    share: num(row[c.share]),
    vat: num(row[c.vat]),
    ewt: num(row[c.ewt]),
    net_pay: num(row[c.net]),
    unencoded_sale: Boolean(row.is_unencoded_sale),
    voucher: linkedVoucher
      ? { voucher_number: linkedVoucher.voucher_number, stage: STAGE_LABEL[stageOf(releaseOf(linkedVoucher, index))] }
      : null,
  }
}

async function earliestVoucherDate(supabase: SupabaseAdmin): Promise<string | null> {
  const { data } = await supabase
    .from("commission_vouchers")
    .select("created_at")
    .eq("is_deleted", false)
    .order("created_at", { ascending: true })
    .limit(1)
  return phDate(data?.[0]?.created_at)
}

function linkNote(firstVoucher: string | null): string {
  return `Report lines and vouchers are separate records. A voucher is tied to a report line only when it was made from the report ("To Vouchers"); vouchers made directly are matched by client and name where possible. Vouchers in LRSync start on ${
    firstVoucher || "an unknown date"
  }, so most older report lines have no voucher here: they were paid outside LRSync, not necessarily unpaid.`
}

// ================= get_agent_commissions =================

async function getAgentCommissions(supabase: SupabaseAdmin, args: Record<string, any>): Promise<ToolResult> {
  const words = nameWords(args.name)
  if (words.length === 0) throw new Error("name needs at least one word of two or more letters, e.g. 'Juan dela Cruz'.")
  const role = String(args.role || "any")
  if (role !== "any" && !ROLES.includes(role as Role)) {
    throw new Error(`role must be one of: any, ${ROLES.join(", ")}.`)
  }
  const roles: Role[] = role === "any" ? ROLES : [role as Role]
  const range = readDateRange(args)
  const limit = clampLimit(args.limit, 25)
  const devWords = nameWords(args.developer)
  const clientWords = nameWords(args.client)

  const [breakdown, voucherRes, releaseData, firstVoucher] = await Promise.all([
    fetchAllRows((withCount) => {
      let q: any = supabase
        .from("commission_agent_breakdown")
        .select(BREAKDOWN_COLUMNS, withCount ? { count: "exact" } : undefined)
        .is("deleted_at", null)
        .or(anyColumnHasWords(roles.map((r) => ROLE_COLUMNS[r].name), words))
        .order("uuid", { ascending: true })
      q = applyDateRange(q, "created_at", "timestamp", range)
      q = ilikeWords(q, "developer", devWords)
      q = ilikeWords(q, "client", clientWords)
      return q
    }, 20_000),
    fetchAllRows((withCount) => {
      let q: any = supabase
        .from("commission_vouchers")
        .select(VOUCHER_COLUMNS, withCount ? { count: "exact" } : undefined)
        .eq("is_deleted", false)
        .order("id", { ascending: true })
      q = ilikeWords(q, "agent_name", words)
      if (role !== "any") q = q.eq("recipient_role", role)
      q = applyDateRange(q, "created_at", "timestamp", range)
      q = ilikeWords(q, "developer_name", devWords)
      q = ilikeWords(q, "client_name", clientWords)
      return q
    }, 20_000),
    loadReleaseIndex(supabase),
    earliestVoucherDate(supabase),
  ])
  const { index } = releaseData

  const rows = breakdown.rows
  const [reports, linkedVouchers] = await Promise.all([
    loadByIds(supabase, "commission_report", "uuid", rows.map((r) => r.commission_report_uuid), "uuid, report_number, status, created_at, deleted_at"),
    loadByIds(supabase, "commission_vouchers", "source_agent_breakdown_uuid", rows.map((r) => r.uuid), VOUCHER_COLUMNS),
  ])
  const reportByUuid = new Map(reports.map((r) => [r.uuid, r]))
  const voucherBySource = new Map<string, any[]>()
  for (const v of linkedVouchers) {
    if (!v || v.is_deleted) continue
    const list = voucherBySource.get(v.source_agent_breakdown_uuid) || []
    list.push(v)
    voucherBySource.set(v.source_agent_breakdown_uuid, list)
  }

  const vouchers = voucherRes.rows.filter((v) => nameMatches(v.agent_name, words))
  const people = new Map<string, { name: string; roles: Set<string>; report_lines: number; vouchers: number }>()
  const person = (name: string) => {
    const key = personKey(name)
    if (!people.has(key)) people.set(key, { name: clean(name) || "", roles: new Set(), report_lines: 0, vouchers: 0 })
    return people.get(key)!
  }

  // Report lines: one per role the person holds on each row
  const lines: LineEntry[] = []
  for (const row of rows) {
    const report = reportByUuid.get(row.commission_report_uuid) || null
    if (report?.deleted_at) continue
    for (const r of roles) {
      const c = ROLE_COLUMNS[r]
      if (!nameMatches(row[c.name], words)) continue
      const own = (voucherBySource.get(row.uuid) || []).find(
        (v) => (v.recipient_role || "agent") === r && nameMatches(v.agent_name, nameWords(row[c.name]))
      )
      const line = reportLine(row, r, report, own || null, index)
      lines.push({
        sortKey: String(report?.created_at || row.created_at || ""),
        line,
        netCents: toCents(row[c.net]),
        shareCents: toCents(row[c.share]),
        row,
        role: r,
      })
      const p = person(row[c.name])
      p.roles.add(ROLE_LABEL[r])
      p.report_lines++
    }
  }
  lines.sort((a, b) => b.sortKey.localeCompare(a.sortKey))

  // Sales records behind the lines: a line whose Sales record was deleted is probably a leftover
  const saleRows = await loadByIds(supabase, "sales", "id", lines.map((l) => l.row.sales_uuid), "id, is_deleted")
  const deletedSales = new Set(saleRows.filter((s) => s.is_deleted).map((s) => String(s.id)))
  const repeats = findRepeatedLines(lines, deletedSales)

  const byReportStatus: Record<string, { lines: number; share: number; net_pay: number }> = {}
  let totalNet = 0
  let totalShare = 0
  const noAmount = lines.filter((l) => l.line.net_pay === null).length
  for (const l of lines) {
    const k = l.line.report_status
    byReportStatus[k] = byReportStatus[k] || { lines: 0, share: 0, net_pay: 0 }
    byReportStatus[k].lines++
    byReportStatus[k].share += l.shareCents
    byReportStatus[k].net_pay += l.netCents
    totalNet += l.netCents
    totalShare += l.shareCents
  }
  for (const v of Object.values(byReportStatus)) {
    v.share = pesos(v.share)
    v.net_pay = pesos(v.net_pay)
  }

  // Where the report-line commission came from
  const byDeveloper = new Map<string, Source>()
  const byClient = new Map<string, Source>()
  const byMonth = new Map<string, Source>()
  for (const l of lines) {
    const dup = repeats.likely.has(l)
    const developer = clean(l.row.developer) || "(no developer)"
    const client = clean(l.row.client) || "(no client)"
    addToSource(byDeveloper, normName(developer), developer, l, dup)
    addToSource(byClient, `${normName(client)}|${normName(developer)}`, client, l, dup, developer)
    addToSource(byMonth, String(l.line.report_date || "").slice(0, 7) || "unknown", String(l.line.report_date || "").slice(0, 7) || "unknown", l, dup)
  }
  const developers = [...byDeveloper.values()].sort((a, b) => b.netCents - a.netCents)
  const clients = [...byClient.values()].sort((a, b) => b.netCents - a.netCents)

  // Vouchers, with their release stage
  vouchers.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
  const byStage: Record<string, { vouchers: number; commission_before_tax: number; net_pay: number }> = {}
  const voucherDevelopers = new Map<string, { developer: string; vouchers: number; net: number; released: number }>()
  let vNet = 0
  let vBeforeTax = 0
  for (const v of vouchers) {
    const stageKey = stageOf(releaseOf(v, index))
    const stage = STAGE_LABEL[stageKey]
    byStage[stage] = byStage[stage] || { vouchers: 0, commission_before_tax: 0, net_pay: 0 }
    byStage[stage].vouchers++
    byStage[stage].commission_before_tax += voucherBeforeTaxCents(v)
    byStage[stage].net_pay += toCents(v.total_amount)
    vNet += toCents(v.total_amount)
    vBeforeTax += voucherBeforeTaxCents(v)
    const devName = clean(v.developer_name) || "(no developer)"
    const dev = voucherDevelopers.get(normName(devName)) || { developer: devName, vouchers: 0, net: 0, released: 0 }
    dev.vouchers++
    dev.net += toCents(v.total_amount)
    if (stageKey === "released") dev.released += toCents(v.total_amount)
    voucherDevelopers.set(normName(devName), dev)
    const p = person(v.agent_name)
    p.roles.add(ROLE_LABEL[v.recipient_role || "agent"] || v.recipient_role)
    p.vouchers++
  }
  for (const v of Object.values(byStage)) {
    v.commission_before_tax = pesos(v.commission_before_tax)
    v.net_pay = pesos(v.net_pay)
  }

  const matched = [...people.values()].map((p) => ({ name: p.name, as: [...p.roles], report_lines: p.report_lines, vouchers: p.vouchers }))
  const otherNames = await sameSurnameNames(supabase, words, roles, role, people, { range, devWords, clientWords })

  // Things the answer must mention, most important first
  const attention: string[] = []
  if (matched.length === 0) attention.push(`No commission lines or vouchers matched "${args.name}". Try fewer words or another spelling.`)
  if (matched.length > 1) {
    attention.push(`${matched.length} different names matched "${args.name}" (see people_matched). The totals include all of them; search the full name to get one person.`)
  }
  if (otherNames.length > 0) {
    const list = otherNames
      .slice(0, 5)
      .map((o) => `${o.name} (${[o.report_lines ? `${plural(o.report_lines, "report line")}, ${peso(o.report_net_cents)} net` : "", o.vouchers ? `${plural(o.vouchers, "voucher")}, ${peso(o.voucher_net_cents)} net` : ""].filter(Boolean).join("; ")})`)
      .join(", ")
    attention.push(
      `Same surname under other names, NOT included in these totals: ${list}. Some may be this person under a nickname or misspelling. Tell the user, and confirm with accounting before adding them together.`
    )
  }
  if (repeats.likely.size > 0) {
    attention.push(
      `${plural(repeats.likely.size, "report line")} (${peso(repeats.likelyCents)} net) ${repeats.likely.size === 1 ? "looks" : "look"} like the same commission entered more than once: same sale and amount on the same Sales record, on a Sales record that was later deleted, or with no Sales record. Without them the net is ${peso(totalNet - repeats.likelyCents)}.`
    )
  }
  if (repeats.separateLines > 0) {
    attention.push(
      `${plural(repeats.separateLines, "more report line")} (${peso(repeats.separateCents)} net) ${repeats.separateLines === 1 ? "repeats" : "repeat"} the same amount on different active Sales records or installment labels. They may be separate payments of the same size; check before approving.`
    )
  }
  if (noAmount > 0) {
    attention.push(
      `${noAmount} of ${plural(lines.length, "report line")} ${noAmount === 1 ? "has" : "have"} no share or net pay computed (the rate was not filled in), so the totals leave them out.`
    )
  }
  if (breakdown.truncated || voucherRes.truncated) {
    attention.push("Too many matches to add up completely. Search a fuller name or add a date range.")
  }

  const result: Record<string, any> = {
    search: Object.fromEntries(
      ["name", "role", "developer", "client", "date_from", "date_to"].filter((k) => String(args[k] ?? "").trim()).map((k) => [k, args[k]])
    ),
    currency: "PHP",
    ...(attention.length ? { attention } : {}),
    people_matched: matched,
    summary: {
      report_lines: lines.length,
      share_before_vat_ewt: pesos(totalShare),
      net_pay: pesos(totalNet),
      net_pay_without_likely_duplicates: pesos(totalNet - repeats.likelyCents),
      vouchers: vouchers.length,
      voucher_net_pay: pesos(vNet),
    },
    breakdown: {
      by_developer: developers.slice(0, 30).map((s) => sourceOut(s)),
      developers_total: developers.length,
      by_client: clients.slice(0, limit).map((s) => sourceOut(s)),
      clients_total: clients.length,
      by_report_month: [...byMonth.values()].sort((a, b) => a.label.localeCompare(b.label)).map((s) => sourceOut(s)),
    },
    report_lines: {
      total: lines.length,
      share: pesos(totalShare),
      net_pay: pesos(totalNet),
      lines_without_amount: noAmount,
      by_report_status: byReportStatus,
      showing: Math.min(limit, lines.length),
      lines: lines.slice(0, limit).map((l) => l.line),
    },
    vouchers: {
      total: vouchers.length,
      commission_before_tax: pesos(vBeforeTax),
      net_pay: pesos(vNet),
      amounts_note: VOUCHER_AMOUNTS_NOTE,
      by_stage: byStage,
      by_developer: [...voucherDevelopers.values()]
        .sort((a, b) => b.net - a.net)
        .map((d) => ({ developer: d.developer, vouchers: d.vouchers, net_pay: pesos(d.net), released_net_pay: pesos(d.released) })),
      showing: Math.min(limit, vouchers.length),
      list: vouchers.slice(0, limit).map((v) => voucherOut(v, index)),
    },
  }
  if (repeats.likely.size > 0 || repeats.separateLines > 0) result.possible_repeats = repeats.summary
  if (otherNames.length > 0) {
    result.other_names_with_same_surname = otherNames.map(({ report_net_cents, voucher_net_cents, ...o }) => ({
      ...o,
      report_net_pay: pesos(report_net_cents),
      voucher_net_pay: pesos(voucher_net_cents),
    }))
  }
  result.suggested_layout =
    "1) Net total and where it stands (report status, vouchers and release stage). 2) Every attention item, in plain words. 3) A table by developer: developer, lines, clients, net pay, likely duplicates. 4) A table of the top clients: client, developer, lines, net pay, last report. 5) Vouchers by stage, if any."
  result.note = linkNote(firstVoucher)
  return textResult(result)
}

/** The fields of a report line that totals and duplicate checks need; reportLine() returns more. */
export interface LineInfo {
  report_number: string
  report_date: string | null
  report_status: string
  net_pay: number | null
  [key: string]: any
}

export type LineEntry = { sortKey: string; line: LineInfo; netCents: number; shareCents: number; row: any; role: Role }

interface Source {
  label: string
  developer?: string
  lines: number
  reports: Set<string>
  clients: Set<string>
  shareCents: number
  netCents: number
  dupLines: number
  dupCents: number
  last: string
}

function addToSource(map: Map<string, Source>, key: string, label: string, l: LineEntry, dup: boolean, developer?: string) {
  const s = map.get(key) || { label, developer, lines: 0, reports: new Set(), clients: new Set(), shareCents: 0, netCents: 0, dupLines: 0, dupCents: 0, last: "" }
  s.lines++
  s.reports.add(l.line.report_number)
  s.clients.add(normName(l.row.client))
  s.shareCents += l.shareCents
  s.netCents += l.netCents
  if (dup) {
    s.dupLines++
    s.dupCents += l.netCents
  }
  const date = String(l.line.report_date || "")
  if (date > s.last) s.last = date
  map.set(key, s)
}

function sourceOut(s: Source) {
  return {
    name: s.label,
    ...(s.developer ? { developer: s.developer } : { clients: s.clients.size }),
    lines: s.lines,
    reports: s.reports.size,
    share: pesos(s.shareCents),
    net_pay: pesos(s.netCents),
    likely_duplicate_lines: s.dupLines,
    likely_duplicate_net_pay: pesos(s.dupCents),
    net_pay_without_likely_duplicates: pesos(s.netCents - s.dupCents),
    last_report: s.last || null,
  }
}

export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`
}

/**
 * What the recipient earned before VAT and withholding: the "Total" line on the printed voucher
 * ("Total for Release" on VAT w/ Invoice slips, where the withholding is only shown for BIR 2307).
 * amount_released is not this: on vouchers made directly it is the developer's release for the whole sale,
 * repeated on the agent's, Team Leader's and Unit Manager's vouchers; on vouchers made from a report it is
 * the person's share before VAT and EWT.
 */
export function voucherBeforeTaxCents(v: any): number {
  if (v.is_converted_from_report) return toCents(v.amount_released)
  const net = toCents(v.total_amount)
  if (String(v.slip_type || "").trim().toLowerCase() === "vat w/ invoice") return net
  return net + toCents(v.vat_amount) + toCents(v.withholding_tax)
}

export const VOUCHER_AMOUNTS_NOTE =
  "commission_before_tax is what the recipient earned before VAT and withholding (the 'Total' line on the printed voucher); net_pay is what they are paid. released_from_developer is the 'Released from Developer' amount typed on a voucher: the developer's release for the whole sale, repeated on the agent's, Team Leader's and Unit Manager's vouchers, so it is not the recipient's gross and is not added up here. LRSync's voucher form computes no withholding on 'VAT w/o Invoice' and 'VAT without Rate' slips (12% VAT instead) or on 'Rate w/o Invoice' slips; 'Non-VAT' slips withhold 5% and 'VAT w/ Invoice' slips show a 10% withholding for BIR 2307. A withholding of 0 on those first three slip types is the form's rule, not a missing entry."

export function peso(cents: number): string {
  return `₱${(cents / 100).toLocaleString("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

/** Release labels on report lines that do not name an installment */
const GENERIC_LABELS = new Set(["", "new", "pending", "unencoded sale", "na", "n a", "none"])

function installmentLabel(row: any): string {
  const label = normName(row?.status)
  return GENERIC_LABELS.has(label) ? "" : label
}

/**
 * Report lines for the same person, sale, role and amount that appear more than once (usually a report
 * generated again minutes later). One copy is kept per active Sales record and per installment label
 * ("tranche 1", "tranche 2"); the other copies (same Sales record and label, a deleted Sales record, or no
 * Sales record) are "likely duplicates". Kept copies beyond the first may be separate payments of the same
 * size. Nothing is removed; this only flags.
 */
export function findRepeatedLines(lines: LineEntry[], deletedSales: Set<string>) {
  const groups = new Map<string, LineEntry[]>()
  for (const l of lines) {
    // without an LR App sale id, the client, developer and reservation date stand in for the sale
    const sale = l.row.lrsalesid
      ? `lr:${l.row.lrsalesid}`
      : `c:${normName(l.row.client)}|${normName(l.row.developer)}|${l.row.reservation_date ?? ""}`
    const key = `${l.role}|${personKey(l.row[ROLE_COLUMNS[l.role].name])}|${sale}|${toCents(l.row.comm)}|${l.netCents}`
    const list = groups.get(key) || []
    list.push(l)
    groups.set(key, list)
  }
  const liveRecord = (l: LineEntry): string | null => {
    const id = l.row.sales_uuid ? String(l.row.sales_uuid) : null
    return id && !deletedSales.has(id) ? id : null
  }
  const salesRecordState = (l: LineEntry) => (!l.row.sales_uuid ? "none" : deletedSales.has(String(l.row.sales_uuid)) ? "deleted" : "active")

  const likely = new Set<LineEntry>()
  let likelyCents = 0
  let separateLines = 0
  let separateCents = 0
  const found: Array<Record<string, any> & { sort: number }> = []
  for (const list of groups.values()) {
    if (list.length < 2) continue
    // keep the oldest copy for each active Sales record and each installment label (or the oldest copy if none)
    const ordered = [...list].sort((a, b) => Number(!liveRecord(a)) - Number(!liveRecord(b)) || a.sortKey.localeCompare(b.sortKey))
    const kept: LineEntry[] = []
    const keptRecords = new Set<string>()
    const keptLabels = new Set<string>()
    for (const l of ordered) {
      const rec = liveRecord(l)
      const label = installmentLabel(l.row)
      if ((rec && !keptRecords.has(rec)) || (label && !keptLabels.has(label))) {
        kept.push(l)
        if (rec) keptRecords.add(rec)
        if (label) keptLabels.add(label)
      }
    }
    if (kept.length === 0) kept.push(ordered[0])
    const extras = list.filter((l) => !kept.includes(l))
    const each = list[0].netCents
    for (const l of extras) likely.add(l)
    likelyCents += extras.length * each
    separateLines += kept.length - 1
    separateCents += (kept.length - 1) * each
    const first = list[0]
    found.push({
      name: clean(first.row[ROLE_COLUMNS[first.role].name]),
      client: clean(first.row.client),
      developer: clean(first.row.developer),
      role: ROLE_LABEL[first.role],
      lr_sale_id: first.row.lrsalesid || null,
      net_pay_each: first.line.net_pay,
      copies: list.length,
      likely_extra_copies: extras.length,
      verdict:
        kept.length === 1
          ? "likely the same commission entered more than once"
          : extras.length
            ? "partly repeated; copies on different active Sales records or with different installment labels may be separate payments"
            : "same amount on different active Sales records or installments; may be separate payments",
      reports: [...list]
        .sort((a, b) => a.sortKey.localeCompare(b.sortKey))
        .map((l) => ({
          report_number: l.line.report_number,
          date: l.line.report_date,
          status: l.line.report_status,
          installment: clean(l.row.status),
          sales_record: salesRecordState(l),
        })),
      sort: (list.length - 1) * each,
    })
  }
  found.sort((a, b) => b.sort - a.sort)
  return {
    likely,
    likelyCents,
    separateLines,
    separateCents,
    summary: {
      likely_duplicates: { lines: likely.size, net_pay: pesos(likelyCents) },
      maybe_separate_payments: { lines: separateLines, net_pay: pesos(separateCents) },
      meaning:
        "Groups of report lines with the same person, sale, role, gross commission and net pay. One copy per active Sales record and per installment label (e.g. tranche 1, tranche 2) is counted as real; the other copies (same Sales record and label, a deleted Sales record, or no Sales record) are likely duplicates. Other kept copies may be separate payments of the same size. sales_record on each report: active, deleted or none.",
      groups: found.slice(0, 15).map(({ sort, ...g }) => g),
    },
  }
}

/** Other names with the searched surname, e.g. "Andy Manalac" when searching "Alejandro Manalac", with the same filters. */
async function sameSurnameNames(
  supabase: SupabaseAdmin,
  words: string[],
  roles: Role[],
  role: string,
  matched: Map<string, unknown>,
  filters: { range: DateRange; devWords: string[]; clientWords: string[] }
): Promise<Array<{ name: string; report_lines: number; report_net_cents: number; vouchers: number; voucher_net_cents: number }>> {
  const surname = words[words.length - 1]
  if (words.length < 2 || !surname || surname.length < 4) return []
  const cols = roles.map((r) => ROLE_COLUMNS[r])
  const lineColumns: string = ["uuid", "commission_report_uuid", ...cols.flatMap((c) => [c.name, c.net])].join(", ")
  const [lineRes, voucherRes, deletedReports] = await Promise.all([
    fetchAllRows((withCount) => {
      let q: any = supabase
        .from("commission_agent_breakdown")
        .select(lineColumns, withCount ? { count: "exact" } : undefined)
        .is("deleted_at", null)
        .or(cols.map((c) => `${c.name}.ilike.%${surname}%`).join(","))
        .order("uuid", { ascending: true })
      q = applyDateRange(q, "created_at", "timestamp", filters.range)
      q = ilikeWords(q, "developer", filters.devWords)
      q = ilikeWords(q, "client", filters.clientWords)
      return q
    }, 10_000),
    fetchAllRows((withCount) => {
      let q: any = supabase
        .from("commission_vouchers")
        .select("id, agent_name, total_amount", withCount ? { count: "exact" } : undefined)
        .eq("is_deleted", false)
        .ilike("agent_name", `%${surname}%`)
        .order("id", { ascending: true })
      if (role !== "any") q = q.eq("recipient_role", role)
      q = applyDateRange(q, "created_at", "timestamp", filters.range)
      q = ilikeWords(q, "developer_name", filters.devWords)
      q = ilikeWords(q, "client_name", filters.clientWords)
      return q
    }, 10_000),
    supabase.from("commission_report").select("uuid").not("deleted_at", "is", null).limit(5000),
  ])
  if (deletedReports.error) throw deletedReports.error
  const goneReports = new Set((deletedReports.data || []).map((r: any) => r.uuid))
  const others = new Map<string, { name: string; report_lines: number; report_net_cents: number; vouchers: number; voucher_net_cents: number }>()
  const note = (value: unknown, cents: number, kind: "line" | "voucher") => {
    if (!personKey(value).includes(surname) || nameMatches(value, words)) return
    const key = personKey(value)
    if (matched.has(key)) return
    if (!others.has(key)) others.set(key, { name: clean(value) || "", report_lines: 0, report_net_cents: 0, vouchers: 0, voucher_net_cents: 0 })
    const o = others.get(key)!
    if (kind === "line") {
      o.report_lines++
      o.report_net_cents += cents
    } else {
      o.vouchers++
      o.voucher_net_cents += cents
    }
  }
  for (const row of lineRes.rows) {
    if (goneReports.has(row.commission_report_uuid)) continue
    for (const c of cols) note(row[c.name], toCents(row[c.net]), "line")
  }
  for (const v of voucherRes.rows) note(v.agent_name, toCents(v.total_amount), "voucher")
  return [...others.values()].sort((a, b) => b.report_lines + b.vouchers - (a.report_lines + a.vouchers)).slice(0, 10)
}

// ================= track_commission =================

const TRACK_MAX = 15

async function trackCommission(supabase: SupabaseAdmin, args: Record<string, any>): Promise<ToolResult> {
  const reportNumber = String(args.report_number ?? "").replace(/\D/g, "")
  const voucherNumber = String(args.voucher_number ?? "").trim()
  const lrSaleId = String(args.lr_sale_id ?? "").replace(/\D/g, "")
  const clientWords = nameWords(args.client)
  const personWords = nameWords(args.name)
  const devWords = nameWords(args.developer)
  if (!reportNumber && !voucherNumber && !lrSaleId && clientWords.length === 0) {
    throw new Error("Give at least one of: client, report_number, voucher_number or lr_sale_id.")
  }

  // 1. Vouchers that match the search
  let vq: any = supabase
    .from("commission_vouchers")
    .select(VOUCHER_COLUMNS, { count: "exact" })
    .eq("is_deleted", false)
    .order("created_at", { ascending: false })
    .limit(TRACK_MAX)
  if (voucherNumber) vq = vq.ilike("voucher_number", `%${escapeLike(voucherNumber)}%`)
  if (reportNumber) vq = vq.eq("source_commission_report_number", reportNumber)
  if (lrSaleId) vq = vq.eq("lrsales_id", lrSaleId)
  vq = ilikeWords(vq, "client_name", clientWords)
  vq = ilikeWords(vq, "agent_name", personWords)
  vq = ilikeWords(vq, "developer_name", devWords)

  // 2. Report lines that match the search (or the report line a found voucher was made from)
  const searchLines = Boolean(reportNumber || lrSaleId || clientWords.length)
  let bq: any = null
  if (searchLines) {
    bq = supabase
      .from("commission_agent_breakdown")
      .select(BREAKDOWN_COLUMNS, { count: "exact" })
      .is("deleted_at", null)
      .order("created_at", { ascending: false })
      .limit(TRACK_MAX)
    if (reportNumber) bq = bq.eq("commission_report_number", reportNumber)
    if (lrSaleId) bq = bq.eq("lrsalesid", lrSaleId)
    bq = ilikeWords(bq, "client", clientWords)
    if (personWords.length) bq = bq.or(anyColumnHasWords(ROLES.map((r) => ROLE_COLUMNS[r].name), personWords))
    bq = ilikeWords(bq, "developer", devWords)
  }

  const [vRes, bRes, releaseData] = await Promise.all([vq, bq ?? Promise.resolve({ data: [], count: 0 }), loadReleaseIndex(supabase)])
  if (vRes.error) throw vRes.error
  if (bRes.error) throw bRes.error
  const { index } = releaseData
  let vouchers: any[] = (vRes.data || []).filter((v: any) => !personWords.length || nameMatches(v.agent_name, personWords))
  let lines: any[] = bRes.data || []

  // A Team Leader voucher is a child of the agent's voucher (parent_voucher_id): bring the pair together
  if (vouchers.length) {
    const ids = vouchers.map((v) => String(v.id))
    const parentIds = vouchers.map((v) => v.parent_voucher_id).filter(Boolean).map(String)
    const [children, parents] = await Promise.all([
      loadByIds(supabase, "commission_vouchers", "parent_voucher_id", ids, VOUCHER_COLUMNS),
      loadByIds(supabase, "commission_vouchers", "id", parentIds, VOUCHER_COLUMNS),
    ])
    const seen = new Set(ids)
    for (const v of [...parents, ...children]) {
      if (v.is_deleted || seen.has(String(v.id))) continue
      seen.add(String(v.id))
      vouchers.push(v)
    }
  }

  // A voucher made from a report brings its report line along
  const sourceIds = vouchers.map((v) => v.source_agent_breakdown_uuid).filter(Boolean)
  const known = new Set(lines.map((l) => l.uuid))
  if (sourceIds.length) {
    const extra = await loadByIds(supabase, "commission_agent_breakdown", "uuid", sourceIds.filter((id) => !known.has(id)), BREAKDOWN_COLUMNS)
    lines = [...lines, ...extra.filter((l) => !l.deleted_at)]
  }

  // Vouchers for the found report lines: made from them, or the same client + same person
  const lineIds = lines.map((l) => l.uuid)
  const clientsToCheck = [...new Set(lines.map((l) => nameWords(l.client).join(" ")).filter(Boolean))].slice(0, 20)
  const [fromLines, byClient, reports, sales] = await Promise.all([
    loadByIds(supabase, "commission_vouchers", "source_agent_breakdown_uuid", lineIds, VOUCHER_COLUMNS),
    clientsToCheck.length
      ? supabase
          .from("commission_vouchers")
          .select(VOUCHER_COLUMNS)
          .eq("is_deleted", false)
          .or(clientsToCheck.map((c) => anyColumnHasWords(["client_name"], c.split(" "))).join(","))
          .limit(200)
      : Promise.resolve({ data: [] as any[] }),
    loadByIds(supabase, "commission_report", "uuid", lines.map((l) => l.commission_report_uuid), "uuid, report_number, status, created_at, updated_at, deleted_at, history"),
    loadByIds(supabase, "sales", "id", lines.map((l) => l.sales_uuid), "id, invoice_number, tax_month, pickup_date, date_deposited, total_actual_amount, is_deleted"),
  ])
  if ((byClient as any).error) throw (byClient as any).error
  const candidateVouchers = new Map<string, any>()
  for (const v of [...vouchers, ...fromLines, ...((byClient as any).data || [])]) if (v && !v.is_deleted) candidateVouchers.set(v.id, v)
  const reportByUuid = new Map(reports.map((r) => [r.uuid, r]))
  const saleById = new Map(sales.map((s) => [String(s.id), s]))
  const usedVoucherIds = new Set<string>()

  const journeys: any[] = []
  for (const row of lines.slice(0, TRACK_MAX)) {
    const report = reportByUuid.get(row.commission_report_uuid) || null
    if (report?.deleted_at) continue
    const sale = row.sales_uuid ? saleById.get(String(row.sales_uuid)) : null
    const reportStatus = report ? normStatus(report.status) : "unknown"
    const history = Array.isArray(report?.history) ? report.history : []
    const lastChange = history.length ? history[history.length - 1] : null

    const people = ROLES.filter((r) => row[ROLE_COLUMNS[r].name]).map((r) => {
      const c = ROLE_COLUMNS[r]
      const words = nameWords(row[c.name])
      const voucher =
        [...candidateVouchers.values()].find((v) => v.source_agent_breakdown_uuid === row.uuid && (v.recipient_role || "agent") === r) ||
        [...candidateVouchers.values()].find(
          (v) =>
            (v.recipient_role || "agent") === r &&
            nameMatches(v.agent_name, words) &&
            nameWords(v.client_name).join(" ") === nameWords(row.client).join(" ")
        ) ||
        null
      if (voucher) usedVoucherIds.add(voucher.id)
      const rel = voucher ? releaseOf(voucher, index) : null
      return {
        role: ROLE_LABEL[r],
        name: clean(row[c.name]),
        net_pay: num(row[c.net]),
        voucher: voucher
          ? {
              voucher_number: voucher.voucher_number,
              linked_by: voucher.source_agent_breakdown_uuid === row.uuid ? "made from this report" : "same client and name",
              net_pay: num(voucher.total_amount),
              date: phDate(voucher.created_at),
            }
          : null,
        stage: voucher ? STAGE_LABEL[stageOf(rel)] : reportStatus === "cancelled" ? "Report cancelled" : "In commission report, no voucher in LRSync",
        release: releaseSummary(rel),
      }
    })

    journeys.push({
      client: row.client,
      developer: row.developer,
      reservation_date: row.reservation_date || null,
      lr_sale_id: row.lrsalesid || null,
      release_tranche: row.status || null,
      gross_commission: num(row.comm),
      steps: {
        developer_payment: sale
          ? {
              state: sale.is_deleted
                ? "Sales record was deleted, so this report line is probably a leftover"
                : sale.date_deposited
                  ? "deposited"
                  : "recorded",
              invoice_number: sale.invoice_number,
              tax_month: sale.tax_month,
              deposited: sale.date_deposited || null,
            }
          : {
              state: row.is_unencoded_sale
                ? "unencoded sale (not linked to an LR App sale)"
                : row.sales_uuid
                  ? "linked Sales record not found"
                  : "no Sales record linked",
              invoice_number: row.invoice_number || null,
            },
        commission_report: {
          report_number: String(row.commission_report_number ?? report?.report_number ?? ""),
          status: reportStatus,
          created: phDate(report?.created_at || row.created_at),
          last_change: lastChange
            ? {
                status: normStatus(lastChange.status) || clean(lastChange.action),
                by: lastChange.user_name,
                on: phDate(lastChange.timestamp),
                remarks: lastChange.remarks || null,
              }
            : null,
          accounting_remarks: row.accounting_remarks || null,
          secretary_remarks: row.secretary_remarks || null,
        },
        payouts: people,
      },
    })
  }

  // Vouchers with no report line in this search; a Team Leader voucher is shown under its agent voucher
  const leftover = vouchers.filter((v) => !usedVoucherIds.has(v.id))
  const leftoverIds = new Set(leftover.map((v) => String(v.id)))
  const standalone = leftover
    .filter((v) => !v.parent_voucher_id || !leftoverIds.has(String(v.parent_voucher_id)))
    .slice(0, TRACK_MAX)
    .map((v) => {
      const out: Record<string, any> = {
        ...voucherOut(v, index),
        commission_report: v.is_converted_from_report ? `made from report ${v.source_commission_report_number}` : "none (voucher made directly)",
      }
      const kids = leftover.filter((c) => String(c.parent_voucher_id ?? "") === String(v.id))
      if (kids.length) out.team_leader_vouchers = kids.map((c) => voucherOut(c, index))
      return out
    })

  const result: Record<string, any> = {
    search: Object.fromEntries(
      ["client", "report_number", "voucher_number", "lr_sale_id", "name", "developer"].filter((k) => String(args[k] ?? "").trim()).map((k) => [k, args[k]])
    ),
    currency: "PHP",
    found: { report_lines: journeys.length, vouchers_without_report_line: standalone.length },
    commissions: journeys,
    vouchers: standalone,
  }
  const moreLines = (bRes.count ?? 0) > TRACK_MAX
  const moreVouchers = (vRes.count ?? 0) > TRACK_MAX
  if (moreLines || moreVouchers) {
    result.attention = `More than ${TRACK_MAX} matches; showing the newest. Add name, developer or a fuller client name to narrow it down.`
  }
  if (journeys.length === 0 && standalone.length === 0) {
    result.attention = "Nothing matched. Check the spelling, or search by report or voucher number."
  }
  result.note = linkNote(await earliestVoucherDate(supabase))
  result.amounts_note = VOUCHER_AMOUNTS_NOTE
  return textResult(result)
}

// ================= list_pending_commissions =================

const BUCKETS: Record<string, string> = {
  vouchers_not_in_release: "Vouchers not yet in a release",
  releases_for_invoice_issuance: "Releases waiting for invoice / BIR 2307",
  releases_for_approval: "Releases waiting for approval",
  releases_awaiting_transfer: "Approved releases without proof of transfer",
  releases_not_emailed: "Approved releases not yet emailed to the team",
  reports_in_progress: "Reports in verification or for approval",
  approved_reports_without_vouchers: "Approved reports with no vouchers made from them",
  reports_new: "Reports still marked new",
}

const PESO_MEANING: Record<string, string> = {
  vouchers: "net pay on the vouchers",
  releases: "net total of the releases",
  reports: "agent net pay on the report lines (Team Leader and Unit Manager shares not included; lines with no computed amount count as 0)",
  approved: "agent net pay on the report lines (Team Leader and Unit Manager shares not included; lines with no computed amount count as 0)",
}

interface PendingItem {
  age_days: number | null
  net_cents: number
  area: string | null
  data: Record<string, any>
}

async function listPendingCommissions(supabase: SupabaseAdmin, args: Record<string, any>): Promise<ToolResult> {
  const bucket = String(args.bucket || "summary")
  if (bucket !== "summary" && !BUCKETS[bucket]) {
    throw new Error(`bucket must be summary or one of: ${Object.keys(BUCKETS).join(", ")}.`)
  }
  const minAge = Math.max(0, Number(args.older_than_days) || 0)
  const limit = clampLimit(args.limit, 25)
  const area = normName(args.area)
  const wants = (b: string) => bucket === "summary" || bucket === b
  const cutoff = minAge ? new Date(Date.now() - minAge * 86_400_000).toISOString() : null
  const newReports = () => {
    let q: any = supabase.from("commission_report")
    q = bucket === "reports_new"
      ? q.select("uuid, report_number, created_at", { count: "exact" }).order("created_at", { ascending: true }).limit(limit)
      : q.select("uuid", { count: "exact", head: true })
    q = q.is("deleted_at", null).eq("status", "new")
    return cutoff ? q.lt("created_at", cutoff) : q
  }

  const needVouchers = wants("vouchers_not_in_release") || wants("approved_reports_without_vouchers")
  const needReleases = needVouchers || Object.keys(BUCKETS).some((b) => b.startsWith("releases_") && wants(b))
  const needReports = wants("reports_in_progress") || wants("approved_reports_without_vouchers")

  const [releaseData, voucherRes, reportRes, newCount] = await Promise.all([
    needReleases ? loadReleaseIndex(supabase) : Promise.resolve({ releases: [] as any[], index: { byVoucherId: new Map(), byVoucherNumber: new Map() } }),
    needVouchers
      ? fetchAllRows((withCount) =>
          supabase.from("commission_vouchers").select(VOUCHER_COLUMNS + ", source_commission_report_uuid", withCount ? { count: "exact" } : undefined).eq("is_deleted", false).order("id", { ascending: true })
        )
      : Promise.resolve({ rows: [] as any[], total: 0, truncated: false }),
    needReports
      ? fetchAllRows((withCount) =>
          supabase
            .from("commission_report")
            .select("uuid, report_number, status, created_at, updated_at, history", withCount ? { count: "exact" } : undefined)
            .is("deleted_at", null)
            .neq("status", "new")
            .order("uuid", { ascending: true })
        )
      : Promise.resolve({ rows: [] as any[], total: 0, truncated: false }),
    wants("reports_new") ? newReports() : Promise.resolve({ data: null, error: null, count: null as number | null }),
  ])
  if ((newCount as any).error) throw (newCount as any).error
  const { releases, index } = releaseData

  const items: Record<string, PendingItem[]> = {}
  const add = (b: string, item: PendingItem) => {
    if (!wants(b)) return
    if (area && item.area !== null && normName(item.area) !== area) return
    if (area && item.area === null && b !== "reports_in_progress" && b !== "approved_reports_without_vouchers" && b !== "reports_new") return
    if (minAge && (item.age_days ?? 0) < minAge) return
    ;(items[b] = items[b] || []).push(item)
  }

  for (const v of voucherRes.rows) {
    if (releaseOf(v, index)) continue
    add("vouchers_not_in_release", {
      age_days: daysSince(v.created_at),
      net_cents: toCents(v.total_amount),
      area: v.assigned_area || null,
      data: {
        voucher_number: v.voucher_number,
        recipient: v.agent_name,
        role: ROLE_LABEL[v.recipient_role || "agent"] || v.recipient_role,
        developer: v.developer_name,
        client: v.client_name,
        net_pay: num(v.total_amount),
        date: phDate(v.created_at),
        area: v.assigned_area || null,
      },
    })
  }

  for (const rel of releases) {
    const status = normStatus(rel.status).replace(/ /g, "_")
    const change = lastReleaseStatusChange(rel)
    const since = change?.changed_at || rel.created_at
    const base: PendingItem = {
      age_days: daysSince(since),
      net_cents: toCents(rel.total_net_comm),
      area: rel.assigned_area || null,
      data: {
        release: rel.title,
        team: rel.team_name || null,
        team_leader: rel.team_leader_name || null,
        vouchers: Array.isArray(rel.voucher_ids) ? rel.voucher_ids.length : 0,
        net_total: num(rel.total_net_comm),
        status: normStatus(rel.status),
        status_since: phDate(since),
        proof_of_transfer_files: potCount(rel),
        emailed_at: lastEmail(rel) ? phDate(lastEmail(rel).sent_at) : null,
        area: rel.assigned_area || null,
      },
    }
    if (status === "for_invoice_issuance") add("releases_for_invoice_issuance", base)
    if (status === "for_approval") add("releases_for_approval", base)
    if (status === "approved" && potCount(rel) === 0) add("releases_awaiting_transfer", base)
    if (status === "approved" && !lastEmail(rel)) add("releases_not_emailed", base)
  }

  if (reportRes.rows.length) {
    const reportsOfInterest = reportRes.rows.filter((r) => ["ongoing verification", "for approval", "approved"].includes(normStatus(r.status)))
    const lineRows = await loadByIds(
      supabase,
      "commission_agent_breakdown",
      "commission_report_uuid",
      reportsOfInterest.map((r) => r.uuid),
      "uuid, commission_report_uuid, agent_net_comm, deleted_at"
    )
    const lineStats = new Map<string, { lines: number; cents: number }>()
    for (const l of lineRows) {
      if (l.deleted_at) continue
      const s = lineStats.get(l.commission_report_uuid) || { lines: 0, cents: 0 }
      s.lines++
      s.cents += toCents(l.agent_net_comm)
      lineStats.set(l.commission_report_uuid, s)
    }
    const reportsWithVouchers = new Set(voucherRes.rows.map((v) => v.source_commission_report_uuid).filter(Boolean))
    for (const r of reportsOfInterest) {
      const status = normStatus(r.status)
      const history = Array.isArray(r.history) ? r.history : []
      const last = history.length ? history[history.length - 1] : null
      const since = last?.timestamp || r.updated_at || r.created_at
      const stats = lineStats.get(r.uuid) || { lines: 0, cents: 0 }
      const item: PendingItem = {
        age_days: daysSince(since),
        net_cents: stats.cents,
        area: null,
        data: {
          report_number: String(r.report_number),
          status,
          status_since: phDate(since),
          created: phDate(r.created_at),
          agent_lines: stats.lines,
          agent_net_total: pesos(stats.cents),
          last_remark: last?.remarks || null,
          last_changed_by: last?.user_name || null,
        },
      }
      if (status === "ongoing verification" || status === "for approval") add("reports_in_progress", item)
      if (status === "approved" && !reportsWithVouchers.has(r.uuid)) add("approved_reports_without_vouchers", item)
    }
  }

  if (bucket === "reports_new") {
    items.reports_new = ((newCount as any).data || []).map((r: any) => ({
      age_days: daysSince(r.created_at),
      net_cents: 0,
      area: null,
      data: { report_number: String(r.report_number), created: phDate(r.created_at) },
    }))
  }

  const summarize = (b: string, max: number) => {
    const list = (items[b] || []).sort((x, y) => (y.age_days ?? 0) - (x.age_days ?? 0))
    return {
      bucket: b,
      label: BUCKETS[b],
      count: list.length,
      peso_total: pesos(list.reduce((s, i) => s + i.net_cents, 0)),
      peso_total_is: PESO_MEANING[b.split("_")[0]] ?? null,
      oldest_days: list.length ? list[0].age_days : null,
      items: list.slice(0, max).map((i) => ({ waiting_days: i.age_days, ...i.data })),
    }
  }

  const result: Record<string, any> = {
    filters: Object.fromEntries(["bucket", "older_than_days", "area"].filter((k) => String(args[k] ?? "").trim()).map((k) => [k, args[k]])),
    currency: "PHP",
  }
  if (bucket === "summary") {
    result.buckets = Object.keys(BUCKETS)
      .filter((b) => b !== "reports_new")
      .map((b) => summarize(b, 3))
    result.reports_still_new = {
      count: (newCount as any).count ?? null,
      note: "Most reports are never moved past 'new', so they are not listed here. Ask for bucket reports_new to list them.",
    }
  } else {
    const s = summarize(bucket, limit)
    result[bucket] = s
    if (bucket === "reports_new") {
      s.count = (newCount as any).count ?? s.count
      ;(s as any).peso_total = null
      ;(s as any).peso_total_is = null
      result.note_on_new = "Reports never moved past 'new' may simply not have been updated; they are not necessarily unpaid."
    }
    if (s.count > limit) result.note = `Showing the ${limit} that have waited longest.`
  }
  if (area) result.area_note = "Reports have no area, so the area filter applies to vouchers and releases only."
  result.how_age_is_counted =
    "Vouchers: days since created. Releases: days since their last status change. Reports: days since their last status change."
  return textResult(result)
}

export async function executeCommissionTool(
  toolName: string,
  args: Record<string, any>,
  supabase: SupabaseAdmin
): Promise<ToolResult> {
  switch (toolName) {
    case "get_agent_commissions":
      return getAgentCommissions(supabase, args)
    case "track_commission":
      return trackCommission(supabase, args)
    case "list_pending_commissions":
      return listPendingCommissions(supabase, args)
    default:
      throw new Error(`Unknown commission tool: ${toolName}`)
  }
}
