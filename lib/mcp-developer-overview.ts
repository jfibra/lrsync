import {
  COMPANY_SUFFIXES,
  applyDateRange,
  companyKey,
  dateRangeProps,
  daysSince,
  fetchAllRows,
  readDateRange,
  textResult,
  toCents,
  type DateRange,
  type SupabaseAdmin,
  type ToolResult,
} from "@/lib/mcp-helpers"
import {
  ROLES,
  ROLE_COLUMNS,
  ROLE_LABEL,
  STAGE_LABEL,
  clean,
  ilikeWords,
  loadReleaseIndex,
  nameMatches,
  nameWords,
  normName,
  num,
  peso,
  personKey,
  pesos,
  plural,
  releaseOf,
  stageOf,
  type CommissionToolDefinition,
} from "@/lib/mcp-commissions"
import { loadReportLines, loadVouchers, voucherDuplicateGroups } from "@/lib/mcp-commission-reports"
import {
  SALES_ACTUAL_NOTE,
  SALES_CHECKS_NOTE,
  INVOICE_CHECK_COLUMNS,
  InvoiceCheckTally,
  findInvoiceRepeats,
  invoiceKey,
  loadInvoiceContext,
} from "@/lib/mcp-invoice-checks"

/**
 * One developer across LRSync: payments recorded in Sales, cheques in Cheque Verification and, for Admin /
 * Super Admin, commission computed in Commission Reports and commission vouchers. Read-only; bank account
 * columns are never selected.
 */

export const DEVELOPER_TOOLS: CommissionToolDefinition[] = [
  {
    name: "get_developer_overview",
    description:
      "Everything about one developer across LRSync: payments recorded in Sales (BIR ledger) with totals by month and checks for invoice numbers entered twice and amount typos, cheques collected and where they are in Cheque Verification, and (Admin / Super Admin only) the commission computed in Commission Reports with the top agents and likely duplicates, and commission vouchers by release stage. Use for 'give me everything about Cebu Landmasters', 'how is Primeworld doing this year', 'what do we have from 8990 Housing'. Lists the spellings of the developer name that were included. Answer with the names included, then each section, then the attention items.",
    inputSchema: {
      type: "object",
      required: ["developer"],
      properties: {
        developer: { type: "string", description: "Developer name, e.g. 'Cebu Landmasters' (Inc., Corp. and punctuation are ignored)" },
        ...dateRangeProps("the sales tax month, the cheque invoice date, the commission report date and the voucher date"),
      },
    },
  },
]

export const DEVELOPER_TOOL_NAMES = new Set(DEVELOPER_TOOLS.map((t) => t.name))

const STOP_WORDS = new Set([...COMPANY_SUFFIXES, "and", "of"])
const WAITING_CHEQUE_STATUSES = new Set(["invoice_issued", "cheque_collected"])

function developerWords(value: unknown): string[] {
  const words = nameWords(value)
  const kept = words.filter((w) => !STOP_WORDS.has(w))
  return kept.length ? kept : words
}

/**
 * The same developer is often spelled with and without a space ("PRIMARYHOMES INC" in Sales,
 * "Primary Homes, Inc." in commissions), so matching ignores spacing for searches of 8+ letters.
 */
function devMatches(value: unknown, words: string[]): boolean {
  if (nameMatches(value, words)) return true
  const joined = words.join("")
  return joined.length >= 8 && normName(value).replace(/ /g, "").includes(joined)
}

/** Database filter wide enough for devMatches: a single long word is matched by its first 5 letters */
function dbWords(words: string[]): string[] {
  return words.length === 1 && words[0].length >= 8 ? [words[0].slice(0, 5)] : words
}

/** Every spelling of the developer seen in each module */
class NamesSeen {
  private byKey = new Map<string, Map<string, Map<string, number>>>()
  add(module: string, value: unknown) {
    const raw = clean(value)
    if (!raw) return
    const key = companyKey(raw)
    const spellings = this.byKey.get(key) || new Map<string, Map<string, number>>()
    const perModule = spellings.get(raw) || new Map<string, number>()
    perModule.set(module, (perModule.get(module) || 0) + 1)
    spellings.set(raw, perModule)
    this.byKey.set(key, spellings)
  }
  get size() {
    return this.byKey.size
  }
  list() {
    return [...this.byKey.values()]
      .map((spellings) => {
        const counts: Record<string, number> = {}
        let uses = 0
        for (const perModule of spellings.values()) {
          for (const [m, n] of perModule) {
            counts[m] = (counts[m] || 0) + n
            uses += n
          }
        }
        const names = [...spellings.entries()].sort((a, b) => sum(b[1]) - sum(a[1])).map(([n]) => n)
        return { name: names[0], ...(names.length > 1 ? { also_written_as: names.slice(1, 5) } : {}), records: counts, uses }
      })
      .sort((a, b) => b.uses - a.uses)
      .map(({ uses, ...n }) => n)
  }
}

function sum(m: Map<string, number>): number {
  let n = 0
  for (const v of m.values()) n += v
  return n
}

async function salesSection(supabase: SupabaseAdmin, words: string[], range: DateRange, names: NamesSeen) {
  const { rows, truncated } = await fetchAllRows((withCount) => {
    let q: any = supabase
      .from("sales")
      .select(
        [...INVOICE_CHECK_COLUMNS, "tax_type", "date_deposited", "user_full_name"].join(", "),
        withCount ? { count: "exact" } : undefined
      )
      .eq("is_deleted", false)
      .order("id", { ascending: true })
    q = applyDateRange(q, "tax_month", "date", range)
    return ilikeWords(q, "name", dbWords(words))
  })
  const sales = rows.filter((r) => devMatches(r.name, words))
  for (const r of sales) names.add("sales", r.name)

  // Copies of the same invoice outside the date range are looked up so they can be flagged too
  const narrowed = Boolean(range.from || range.to)
  const context = narrowed
    ? (await loadInvoiceContext(supabase, sales, (q) => ilikeWords(q, "name", dbWords(words)))).filter((r) => devMatches(r.name, words))
    : []
  const repeats = findInvoiceRepeats(sales, context)
  const checks = new InvoiceCheckTally()
  const monthChecks = new Map<string, InvoiceCheckTally>()

  const months = new Map<string, { records: number; gross: number; actual: number }>()
  const taxTypes = new Map<string, { records: number; gross: number }>()
  let gross = 0
  let actual = 0
  let noInvoice = 0
  for (const r of sales) {
    gross += toCents(r.gross_taxable)
    actual += toCents(r.total_actual_amount)
    const month = String(r.tax_month || "").slice(0, 7) || "unknown"
    const repeat = repeats.get(String(r.id))
    checks.add(r, repeat)
    const mc = monthChecks.get(month) || new InvoiceCheckTally()
    mc.add(r, repeat)
    monthChecks.set(month, mc)
    const m = months.get(month) || { records: 0, gross: 0, actual: 0 }
    m.records++
    m.gross += toCents(r.gross_taxable)
    m.actual += toCents(r.total_actual_amount)
    months.set(month, m)
    const tt = String(r.tax_type || "unknown")
    const t = taxTypes.get(tt) || { records: 0, gross: 0 }
    t.records++
    t.gross += toCents(r.gross_taxable)
    taxTypes.set(tt, t)
    if (!invoiceKey(r.invoice_number)) noInvoice++
  }
  const byMonth = [...months.entries()].sort((a, b) => a[0].localeCompare(b[0]))
  const latest = [...sales]
    .sort((a, b) => String(b.tax_month).localeCompare(String(a.tax_month)) || String(b.created_at).localeCompare(String(a.created_at)))
    .slice(0, 5)
  return {
    section: {
      what: "Payments from this developer recorded in the Sales (BIR) ledger",
      records: sales.length,
      gross_taxable: pesos(gross),
      total_actual_amount: pesos(actual),
      by_tax_type: Object.fromEntries([...taxTypes].map(([k, v]) => [k, { records: v.records, gross_taxable: pesos(v.gross) }])),
      by_month: byMonth.slice(-18).map(([month, m]) => {
        const mc = monthChecks.get(month)
        const typos = mc?.typoSplit()
        return {
          month,
          records: m.records,
          gross_taxable: pesos(m.gross),
          total_actual_amount: pesos(m.actual),
          ...(mc?.repeatRecords
            ? { invoice_entered_again: { records: mc.repeatRecords, gross_taxable: pesos(mc.repeatCents) }, gross_taxable_without_them: pesos(m.gross - mc.repeatCents) }
            : {}),
          ...(typos?.grossAbove.length
            ? { gross_far_above_actual: { invoices: typos.grossAbove, gross_bigger_by: pesos(typos.grossAboveByCents) } }
            : {}),
          ...(typos?.actualAbove.length ? { actual_far_above_gross_invoices: typos.actualAbove } : {}),
        }
      }),
      ...(byMonth.length > 18 ? { months_note: `Showing the last 18 of ${byMonth.length} months.` } : {}),
      latest: latest.map((r) => ({
        tax_month: r.tax_month,
        invoice_number: r.invoice_number || null,
        gross_taxable: num(r.gross_taxable),
        total_actual_amount: num(r.total_actual_amount),
        tax_type: r.tax_type,
        deposited: r.date_deposited || null,
        encoded_by: clean(r.user_full_name),
      })),
      records_without_invoice_number: noInvoice,
      ...(checks.hasFlags || checks.noActualRecords ? { data_checks: checks.summary({ examples: 8, full: true }) } : {}),
    },
    checks,
    truncated,
  }
}

async function chequesSection(supabase: SupabaseAdmin, words: string[], range: DateRange, names: NamesSeen) {
  const { rows } = await fetchAllRows((withCount) => {
    let q: any = supabase
      .from("collector_transactions")
      .select(
        "id, developer_name, workflow_status, invoice_date, commission_amount, cheque_amount, cheque_number, cheque_collected_by_name, invoice_collected_by_name, amount_discrepancy, voucher_number, created_at",
        withCount ? { count: "exact" } : undefined
      )
      .eq("is_deleted", false)
      .order("id", { ascending: true })
    q = applyDateRange(q, "invoice_date", "date", range)
    return ilikeWords(q, "developer_name", dbWords(words))
  })
  const cheques = rows.filter((r) => devMatches(r.developer_name, words))
  for (const r of cheques) names.add("cheques", r.developer_name)

  const byStatus = new Map<string, { records: number; cheque: number; commission: number }>()
  let commission = 0
  let cheque = 0
  let discrepancies = 0
  for (const r of cheques) {
    commission += toCents(r.commission_amount)
    cheque += toCents(r.cheque_amount)
    const st = String(r.workflow_status || "unknown")
    const b = byStatus.get(st) || { records: 0, cheque: 0, commission: 0 }
    b.records++
    b.cheque += toCents(r.cheque_amount)
    b.commission += toCents(r.commission_amount)
    byStatus.set(st, b)
    const d = r.amount_discrepancy
    if (typeof d === "boolean" ? d : Math.abs(Number(d) || 0) >= 0.01) discrepancies++
  }
  const waiting = cheques
    .filter((r) => WAITING_CHEQUE_STATUSES.has(String(r.workflow_status)))
    .sort((a, b) => String(a.invoice_date || a.created_at).localeCompare(String(b.invoice_date || b.created_at)))
  return {
    what: "Commission invoices and cheques for this developer in Cheque Verification (collector daily batches)",
    records: cheques.length,
    commission_amount: pesos(commission),
    cheque_amount: pesos(cheque),
    by_status: Object.fromEntries(
      [...byStatus].map(([k, v]) => [k, { records: v.records, cheque_amount: pesos(v.cheque), commission_amount: pesos(v.commission) }])
    ),
    not_yet_deposited: {
      records: waiting.length,
      cheque_amount: pesos(waiting.reduce((n, r) => n + toCents(r.cheque_amount), 0)),
      oldest: waiting.slice(0, 5).map((r) => ({
        invoice_date: r.invoice_date,
        status: r.workflow_status,
        days_waiting: daysSince(r.invoice_date || r.created_at),
        cheque_number: r.cheque_number || null,
        cheque_amount: num(r.cheque_amount),
        collected_by: clean(r.cheque_collected_by_name) || clean(r.invoice_collected_by_name),
      })),
    },
    records_with_amount_discrepancy: discrepancies,
  }
}

async function commissionSection(supabase: SupabaseAdmin, words: string[], range: DateRange, names: NamesSeen) {
  const statuses = new Set(["new", "ongoing verification", "for approval", "approved", "unknown"])
  const { entries: all, repeats, deletedSales, truncated } = await loadReportLines(supabase, {
    range,
    roles: ROLES,
    nameWords: [],
    devWords: dbWords(words),
    teamWords: [],
    statuses,
  })
  const entries = all.filter((l) => devMatches(l.row.developer, words))
  const seenRows = new Set<string>()
  for (const l of entries) {
    if (seenRows.has(l.row.uuid)) continue
    seenRows.add(l.row.uuid)
    names.add("commission_reports", l.row.developer)
  }
  let net = 0
  let share = 0
  let dupCents = 0
  let dupLines = 0
  let noAmount = 0
  let onDeleted = 0
  const byStatus: Record<string, { lines: number; net_pay: number }> = {}
  const people = new Map<string, { name: string; roles: Set<string>; lines: number; net: number; dup: number }>()
  const clients = new Set<string>()
  const reports = new Set<string>()
  for (const l of entries) {
    const dup = repeats.likely.has(l)
    net += l.netCents
    share += l.shareCents
    if (dup) {
      dupLines++
      dupCents += l.netCents
    }
    if (l.line.net_pay === null) noAmount++
    if (l.row.sales_uuid && deletedSales.has(String(l.row.sales_uuid))) onDeleted++
    const st = l.line.report_status
    byStatus[st] = byStatus[st] || { lines: 0, net_pay: 0 }
    byStatus[st].lines++
    byStatus[st].net_pay += l.netCents
    const name = l.row[ROLE_COLUMNS[l.role].name]
    const p = people.get(personKey(name)) || { name: clean(name) || "", roles: new Set<string>(), lines: 0, net: 0, dup: 0 }
    p.roles.add(ROLE_LABEL[l.role])
    p.lines++
    p.net += l.netCents
    if (dup) p.dup += l.netCents
    people.set(personKey(name), p)
    if (clean(l.row.client)) clients.add(clean(l.row.client)!.toLowerCase())
    reports.add(l.line.report_number)
  }
  for (const v of Object.values(byStatus)) v.net_pay = pesos(v.net_pay)
  const top = [...people.values()].sort((a, b) => b.net - b.dup - (a.net - a.dup)).slice(0, 5)
  return {
    section: {
      what: "Commission computed in Commission Reports for this developer's sales (agents, Team Leaders and Unit Managers; cancelled reports left out)",
      report_lines: entries.length,
      reports: reports.size,
      clients: clients.size,
      people: people.size,
      share_before_vat_ewt: pesos(share),
      net_pay: pesos(net),
      likely_duplicate_lines: dupLines,
      likely_duplicate_net_pay: pesos(dupCents),
      net_pay_without_likely_duplicates: pesos(net - dupCents),
      by_report_status: byStatus,
      top_people: top.map((p) => ({
        name: p.name,
        as: [...p.roles],
        lines: p.lines,
        net_pay_without_likely_duplicates: pesos(p.net - p.dup),
      })),
      lines_without_amount: noAmount,
      lines_on_deleted_sales_records: onDeleted,
    },
    problems: { dupLines, dupCents, noAmount, onDeleted, lines: entries.length },
    truncated,
  }
}

async function voucherSection(supabase: SupabaseAdmin, words: string[], range: DateRange, names: NamesSeen) {
  const [{ rows }, { index }] = await Promise.all([
    loadVouchers(supabase, (q) => ilikeWords(applyDateRange(q, "created_at", "timestamp", range), "developer_name", dbWords(words))),
    loadReleaseIndex(supabase),
  ])
  const vouchers = rows.filter((v) => devMatches(v.developer_name, words))
  for (const v of vouchers) names.add("commission_vouchers", v.developer_name)
  const byStage: Record<string, { vouchers: number; net_pay: number }> = {}
  const people = new Map<string, { name: string; vouchers: number; net: number }>()
  let net = 0
  for (const v of vouchers) {
    const stage = STAGE_LABEL[stageOf(releaseOf(v, index))]
    byStage[stage] = byStage[stage] || { vouchers: 0, net_pay: 0 }
    byStage[stage].vouchers++
    byStage[stage].net_pay += toCents(v.total_amount)
    net += toCents(v.total_amount)
    const p = people.get(personKey(v.agent_name)) || { name: clean(v.agent_name) || "", vouchers: 0, net: 0 }
    p.vouchers++
    p.net += toCents(v.total_amount)
    people.set(personKey(v.agent_name), p)
  }
  for (const s of Object.values(byStage)) s.net_pay = pesos(s.net_pay)
  const dupes = voucherDuplicateGroups(vouchers)
  return {
    section: {
      what: "Commission vouchers issued for this developer's sales, with release stage",
      vouchers: vouchers.length,
      net_pay: pesos(net),
      by_stage: byStage,
      top_recipients: [...people.values()]
        .sort((a, b) => b.net - a.net)
        .slice(0, 5)
        .map((p) => ({ name: p.name, vouchers: p.vouchers, net_pay: pesos(p.net) })),
    },
    dupes,
  }
}

async function getDeveloperOverview(supabase: SupabaseAdmin, args: Record<string, any>, isStaff: boolean): Promise<ToolResult> {
  const words = developerWords(args.developer)
  if (words.length === 0) throw new Error("developer is required, e.g. 'Cebu Landmasters'.")
  const range = readDateRange(args)
  const names = new NamesSeen()

  const [sales, cheques, commission, vouchers] = await Promise.all([
    salesSection(supabase, words, range, names),
    chequesSection(supabase, words, range, names),
    isStaff ? commissionSection(supabase, words, range, names) : Promise.resolve(null),
    isStaff ? voucherSection(supabase, words, range, names) : Promise.resolve(null),
  ])

  const attention: string[] = []
  const matched = names.list()
  if (matched.length === 0) {
    attention.push(`Nothing matched "${args.developer}" in any module. Try fewer words or another spelling.`)
  } else if (matched.length > 1) {
    attention.push(
      `The search matched ${matched.length} different developer names (see names_included); the totals include all of them. If some are a different company, search a fuller name.`
    )
  }
  // Sales flags first: they change the headline total
  attention.push(...sales.checks.attention())
  if (commission && commission.problems.dupLines > 0) {
    attention.push(
      `${plural(commission.problems.dupLines, "commission report line")} (${peso(commission.problems.dupCents)} net) ${commission.problems.dupLines === 1 ? "looks" : "look"} like the same commission entered more than once; the commission net without them is shown.`
    )
  }
  if (commission && commission.problems.onDeleted > 0) {
    attention.push(`${plural(commission.problems.onDeleted, "commission report line")} ${commission.problems.onDeleted === 1 ? "sits on a Sales record that was" : "sit on Sales records that were"} deleted.`)
  }
  if (commission && commission.problems.noAmount > 0) {
    attention.push(`${commission.problems.noAmount} of ${plural(commission.problems.lines, "commission report line")} ${commission.problems.noAmount === 1 ? "has" : "have"} no amount computed (rate not filled in).`)
  }
  if (vouchers && vouchers.dupes.extra > 0) {
    attention.push(`${plural(vouchers.dupes.extra, "commission voucher")} (${peso(vouchers.dupes.extraCents)} net) ${vouchers.dupes.extra === 1 ? "looks" : "look"} issued twice.`)
  }
  if (cheques.records_with_amount_discrepancy > 0) {
    attention.push(`${plural(cheques.records_with_amount_discrepancy, "cheque record")} ${cheques.records_with_amount_discrepancy === 1 ? "has" : "have"} an amount discrepancy.`)
  }
  if (sales.section.records_without_invoice_number > 0) {
    attention.push(`${plural(sales.section.records_without_invoice_number, "Sales record")} ${sales.section.records_without_invoice_number === 1 ? "has" : "have"} no real invoice number (blank or 00).`)
  }
  if (sales.truncated || commission?.truncated) attention.push("Too many records to add up completely. Add a date range.")
  if (!isStaff) attention.push("Commission sections are only shown to Admin and Super Admin accounts.")

  return textResult({
    developer_searched: args.developer,
    filters: Object.fromEntries(["date_from", "date_to"].filter((k) => String(args[k] ?? "").trim()).map((k) => [k, args[k]])),
    currency: "PHP",
    ...(attention.length ? { attention } : {}),
    names_included: matched.slice(0, 15),
    ...(matched.length > 15 ? { names_included_total: matched.length } : {}),
    sales: sales.section,
    cheque_verification: cheques,
    ...(commission ? { commission_reports: commission.section } : {}),
    ...(vouchers ? { commission_vouchers: vouchers.section } : {}),
    notes: [
      ...(sales.checks.hasFlags ? [SALES_CHECKS_NOTE.replace("data_checks", "sales.data_checks")] : []),
      SALES_ACTUAL_NOTE,
      "Sales are dated by tax month; cheques by invoice date; commission lines by report date; vouchers by voucher date.",
      "Cheque amounts are used rather than deposit amounts: one deposit slip often covers several cheques and its full amount is stored on each.",
    ],
    suggested_layout:
      "1) Which developer names were included. 2) Sales: total as recorded (and, if sales.data_checks has flags, what it would be without the repeated invoices), then a table by month. 3) Cheques: by status, and the ones not yet deposited. 4) Commission (if shown): total, net without duplicates, top people. 5) Vouchers by release stage. 6) The attention items.",
  })
}

export async function executeDeveloperTool(
  toolName: string,
  args: Record<string, any>,
  supabase: SupabaseAdmin,
  isStaff: boolean
): Promise<ToolResult> {
  switch (toolName) {
    case "get_developer_overview":
      return getDeveloperOverview(supabase, args, isStaff)
    default:
      throw new Error(`Unknown developer tool: ${toolName}`)
  }
}
