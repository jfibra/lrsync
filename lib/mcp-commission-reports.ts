import {
  LIMIT_PROP,
  applyDateRange,
  clampLimit,
  dateRangeProps,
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
  anyColumnHasWords,
  clean,
  findRepeatedLines,
  ilikeWords,
  loadReleaseIndex,
  nameMatches,
  nameWords,
  normName,
  normStatus,
  num,
  personKey,
  peso,
  pesos,
  phDate,
  plural,
  releaseOf,
  stageOf,
  voucherBeforeTaxCents,
  VOUCHER_AMOUNTS_NOTE,
  type CommissionToolDefinition,
  type LineEntry,
  type Role,
} from "@/lib/mcp-commissions"

/**
 * Commission totals, rankings and data checks for the MCP server (Admin / Super Admin only, read-only).
 * Report lines come from commission_agent_breakdown (one row per sale in a Commission Report, with the
 * agent's, Team Leader's and Unit Manager's shares); vouchers and releases from commission_vouchers and
 * commission_releases. Bank account columns are never selected.
 */

const REPORT_STATUSES = ["new", "ongoing verification", "for approval", "approved", "cancelled"]
const LINE_GROUPS = ["person", "developer", "client", "team", "month", "report_status", "role"]
const VOUCHER_GROUPS = ["person", "developer", "client", "team", "month", "role", "stage", "area", "slip_type"]

const CHECKS: Record<string, { label: string; severity: "high" | "medium" | "low"; what_to_do: string }> = {
  voucher_in_multiple_releases: {
    label: "Vouchers listed in more than one release",
    severity: "high",
    what_to_do: "The same voucher could be paid twice. Remove it from all but one release before approving.",
  },
  duplicate_vouchers: {
    label: "Vouchers that look issued twice",
    severity: "high",
    what_to_do:
      "Same recipient, role, client, developer, unit, net pay and installment label. Keep one and delete the extra copies, unless they really are two separate payments.",
  },
  reused_voucher_numbers: {
    label: "Voucher numbers shared by more than one voucher",
    severity: "medium",
    what_to_do:
      "Anything that finds a voucher by its number (releases, emails, the agent Commission Assistant) can pick the wrong one. Give each voucher its own number, or confirm the shared number is intended (e.g. one developer voucher covering many slips).",
  },
  release_total_mismatch: {
    label: "Releases whose total does not match their vouchers",
    severity: "high",
    what_to_do: "Recompute the release total, or fix the vouchers it lists (a listed voucher may have been deleted).",
  },
  duplicate_report_lines: {
    label: "Commission report lines entered more than once",
    severity: "high",
    what_to_do:
      "Usually a report generated twice minutes apart. Delete the extra report or lines before the reports move to approval. Copies on different active Sales records may be separate payments; check those.",
  },
  report_lines_on_deleted_sales: {
    label: "Report lines whose Sales record was deleted",
    severity: "medium",
    what_to_do: "The Sales record behind these lines was deleted (often re-entered). Remove the lines or point them at the current Sales record.",
  },
  report_lines_without_amount: {
    label: "Report lines with no share or net pay computed",
    severity: "medium",
    what_to_do: "The rate was not filled in, so the commission was never computed. Fill in the rate in the Commission Report.",
  },
  vouchers_zero_or_negative: {
    label: "Vouchers with zero or negative net pay",
    severity: "medium",
    what_to_do: "Check the amounts on the voucher, or delete it if it was a test.",
  },
  vouchers_with_two_names: {
    label: "Vouchers with two names in the recipient field",
    severity: "low",
    what_to_do: "Put one person per voucher, so lookups and totals by person are right.",
  },
  name_spelling_variants: {
    label: "Names spelled more than one way",
    severity: "low",
    what_to_do:
      "Lookups and rankings by person treat each spelling as a different person. Use one spelling (confirm first: some pairs may really be two people).",
  },
}

export const COMMISSION_REPORT_TOOLS: CommissionToolDefinition[] = [
  {
    name: "get_commission_totals",
    description:
      "[Admin / Super Admin] Commission totals and rankings across everyone. Adds up Commission Report lines (net pay computed for agents, Team Leaders and Unit Managers) or vouchers (issued and released), grouped by person, developer, client, team, month, report status, role, release stage, area or slip type. Use for 'top agents by commission', 'commission per developer this year', 'how much was released in December', 'commission by team'. Report-line totals show likely duplicate lines and the net without them. Answer with the totals, then the attention items, then the ranking as a table.",
    inputSchema: {
      type: "object",
      properties: {
        source: {
          type: "string",
          enum: ["report_lines", "vouchers"],
          description: "report_lines: commission computed in Commission Reports (default). vouchers: slips issued, with release stage.",
        },
        group_by: {
          type: "string",
          enum: ["person", "developer", "client", "team", "month", "report_status", "role", "stage", "area", "slip_type"],
          description:
            "How to group (default person). report_status is for report_lines; stage, area and slip_type are for vouchers.",
        },
        role: { type: "string", enum: ["any", "agent", "team_leader", "unit_manager"], description: "Only this role. Default: any" },
        report_status: {
          type: "string",
          enum: ["all", ...REPORT_STATUSES],
          description: "report_lines only. Default: every status except cancelled",
        },
        name: { type: "string", description: "Only this person (any word order)" },
        developer: { type: "string", description: "Only this developer (partial name)" },
        team: { type: "string", description: "Only this team (partial name)" },
        area: { type: "string", description: "vouchers only: assigned area" },
        ...dateRangeProps("the report date for report lines, the voucher date for vouchers (Philippine time)"),
        limit: { ...LIMIT_PROP, description: "How many groups to list, top first (1-100, default 20). Totals cover everything." },
      },
    },
  },
  {
    name: "check_commission_data",
    description:
      "[Admin / Super Admin] Data checks on commissions, worst first: vouchers in more than one release, vouchers issued twice, reused voucher numbers, releases whose total does not match their vouchers, report lines entered more than once, report lines on deleted Sales records, report lines with no amount computed, vouchers with zero net pay, vouchers with two names, and names spelled more than one way. Default 'summary' gives each check's count, peso amount and top examples; name a check to list its cases. Read-only: it changes nothing.",
    inputSchema: {
      type: "object",
      properties: {
        check: { type: "string", enum: ["summary", ...Object.keys(CHECKS)], description: "Which check. Default: summary of all" },
        ...dateRangeProps("the report date for report lines and the voucher date for vouchers (releases are always checked in full)"),
        limit: { ...LIMIT_PROP, description: "Examples to list for one check (1-100, default 25)" },
      },
    },
  },
]

export const COMMISSION_REPORT_TOOL_NAMES = new Set(COMMISSION_REPORT_TOOLS.map((t) => t.name))

// ================= loading =================

async function loadDeletedSales(supabase: SupabaseAdmin): Promise<Set<string>> {
  const { rows } = await fetchAllRows((withCount) =>
    supabase.from("sales").select("id", withCount ? { count: "exact" } : undefined).eq("is_deleted", true).order("id", { ascending: true })
  )
  return new Set(rows.map((r) => String(r.id)))
}

interface LineFilters {
  range: DateRange
  roles: Role[]
  nameWords: string[]
  devWords: string[]
  teamWords: string[]
  statuses: Set<string> | null
}

/** Report lines, one per role per breakdown row (a row can pay an agent, a Team Leader and a Unit Manager). */
export async function loadReportLines(supabase: SupabaseAdmin, f: LineFilters) {
  const columns: string = [
    "uuid, commission_report_uuid, commission_report_number, developer, client, comm, status, lrsalesid, sales_uuid, reservation_date, team_name, created_at",
    ...f.roles.flatMap((r) => [ROLE_COLUMNS[r].name, ROLE_COLUMNS[r].share, ROLE_COLUMNS[r].net]),
  ].join(", ")
  const [lineRes, reportRes, deletedSales] = await Promise.all([
    fetchAllRows((withCount) => {
      let q: any = supabase
        .from("commission_agent_breakdown")
        .select(columns, withCount ? { count: "exact" } : undefined)
        .is("deleted_at", null)
        .order("uuid", { ascending: true })
      q = applyDateRange(q, "created_at", "timestamp", f.range)
      q = ilikeWords(q, "developer", f.devWords)
      q = ilikeWords(q, "team_name", f.teamWords)
      if (f.nameWords.length) q = q.or(anyColumnHasWords(f.roles.map((r) => ROLE_COLUMNS[r].name), f.nameWords))
      return q
    }, 60_000),
    fetchAllRows((withCount) =>
      supabase
        .from("commission_report")
        .select("uuid, report_number, status, created_at, deleted_at", withCount ? { count: "exact" } : undefined)
        .order("uuid", { ascending: true })
    ),
    loadDeletedSales(supabase),
  ])
  const reports = new Map(reportRes.rows.map((r) => [r.uuid, r]))
  const entries: LineEntry[] = []
  for (const row of lineRes.rows) {
    const report = reports.get(row.commission_report_uuid)
    if (report?.deleted_at) continue
    const status = report ? normStatus(report.status) : "unknown"
    if (f.statuses && !f.statuses.has(status)) continue
    for (const r of f.roles) {
      const c = ROLE_COLUMNS[r]
      if (!clean(row[c.name])) continue
      if (f.nameWords.length && !nameMatches(row[c.name], f.nameWords)) continue
      entries.push({
        sortKey: String(report?.created_at || row.created_at || ""),
        line: {
          report_number: String(row.commission_report_number ?? report?.report_number ?? ""),
          report_date: phDate(report?.created_at || row.created_at),
          report_status: status,
          net_pay: num(row[c.net]),
        },
        netCents: toCents(row[c.net]),
        shareCents: toCents(row[c.share]),
        row,
        role: r,
      })
    }
  }
  return { entries, truncated: lineRes.truncated, deletedSales, repeats: findRepeatedLines(entries, deletedSales) }
}

const VOUCHER_COLUMNS =
  "id, voucher_number, recipient_role, agent_name, developer_name, client_name, project_name, unit_number, slip_type, commission_status, amount_released, total_amount, withholding_tax, vat_amount, created_at, assigned_area, team_name, team_leader_name, is_converted_from_report"

export async function loadVouchers(supabase: SupabaseAdmin, apply: (q: any) => any = (q) => q) {
  return fetchAllRows((withCount) =>
    apply(
      supabase
        .from("commission_vouchers")
        .select(VOUCHER_COLUMNS, withCount ? { count: "exact" } : undefined)
        .eq("is_deleted", false)
        .order("id", { ascending: true })
    )
  , 60_000)
}

function inRange(value: unknown, range: DateRange): boolean {
  if (!range.from && !range.to) return true
  const day = phDate(value)
  if (!day) return false
  return (!range.from || day >= range.from) && (!range.to || day <= range.to)
}

function readRole(args: Record<string, any>): { role: string; roles: Role[] } {
  const role = String(args.role || "any")
  if (role !== "any" && !ROLES.includes(role as Role)) throw new Error(`role must be one of: any, ${ROLES.join(", ")}.`)
  return { role, roles: role === "any" ? ROLES : [role as Role] }
}

function filtersUsed(args: Record<string, any>, keys: string[]) {
  return Object.fromEntries(keys.filter((k) => String(args[k] ?? "").trim()).map((k) => [k, args[k]]))
}

// ================= get_commission_totals =================

interface Group {
  label: string
  developer?: string
  lines: number
  people: Set<string>
  reports: Set<string>
  roles: Set<string>
  shareCents: number
  netCents: number
  dupLines: number
  dupCents: number
  noAmount: number
}

async function getCommissionTotals(supabase: SupabaseAdmin, args: Record<string, any>): Promise<ToolResult> {
  const source = String(args.source || "report_lines")
  if (source !== "report_lines" && source !== "vouchers") throw new Error("source must be report_lines or vouchers.")
  const groupBy = String(args.group_by || "person")
  const allowed = source === "report_lines" ? LINE_GROUPS : VOUCHER_GROUPS
  if (!allowed.includes(groupBy)) {
    throw new Error(`For ${source}, group_by must be one of: ${allowed.join(", ")}.`)
  }
  return source === "report_lines" ? reportLineTotals(supabase, args, groupBy) : voucherTotals(supabase, args, groupBy)
}

async function reportLineTotals(supabase: SupabaseAdmin, args: Record<string, any>, groupBy: string): Promise<ToolResult> {
  const { roles } = readRole(args)
  const limit = clampLimit(args.limit, 20)
  const statusArg = normStatus(args.report_status || "")
  let statuses: Set<string> | null = new Set(REPORT_STATUSES.filter((s) => s !== "cancelled").concat("unknown"))
  if (statusArg === "all") statuses = null
  else if (statusArg) {
    if (!REPORT_STATUSES.includes(statusArg)) throw new Error(`report_status must be all or one of: ${REPORT_STATUSES.join(", ")}.`)
    statuses = new Set([statusArg])
  }
  const { entries, truncated, repeats } = await loadReportLines(supabase, {
    range: readDateRange(args),
    roles,
    nameWords: nameWords(args.name),
    devWords: nameWords(args.developer),
    teamWords: nameWords(args.team),
    statuses,
  })

  const groups = new Map<string, Group>()
  const total: Group = { label: "all", lines: 0, people: new Set(), reports: new Set(), roles: new Set(), shareCents: 0, netCents: 0, dupLines: 0, dupCents: 0, noAmount: 0 }
  const add = (g: Group, l: LineEntry, dup: boolean) => {
    g.lines++
    g.people.add(personKey(l.row[ROLE_COLUMNS[l.role].name]))
    g.reports.add(l.line.report_number)
    g.roles.add(ROLE_LABEL[l.role])
    g.shareCents += l.shareCents
    g.netCents += l.netCents
    if (dup) {
      g.dupLines++
      g.dupCents += l.netCents
    }
    if (l.line.net_pay === null) g.noAmount++
  }
  for (const l of entries) {
    const name = clean(l.row[ROLE_COLUMNS[l.role].name]) || ""
    const developer = clean(l.row.developer) || "(no developer)"
    const [key, label] =
      groupBy === "person"
        ? [personKey(name), name]
        : groupBy === "developer"
          ? [normName(developer), developer]
          : groupBy === "client"
            ? [`${normName(l.row.client)}|${normName(developer)}`, clean(l.row.client) || "(no client)"]
            : groupBy === "team"
              ? [normName(l.row.team_name) || "-", clean(l.row.team_name) || "(no team)"]
              : groupBy === "month"
                ? [String(l.line.report_date || "").slice(0, 7) || "unknown", String(l.line.report_date || "").slice(0, 7) || "unknown"]
                : groupBy === "report_status"
                  ? [l.line.report_status, l.line.report_status]
                  : [l.role, ROLE_LABEL[l.role]]
    if (!groups.has(key)) {
      groups.set(key, {
        label,
        developer: groupBy === "client" ? developer : undefined,
        lines: 0,
        people: new Set(),
        reports: new Set(),
        roles: new Set(),
        shareCents: 0,
        netCents: 0,
        dupLines: 0,
        dupCents: 0,
        noAmount: 0,
      })
    }
    const dup = repeats.likely.has(l)
    add(groups.get(key)!, l, dup)
    add(total, l, dup)
  }

  const list = [...groups.values()]
  if (groupBy === "month") list.sort((a, b) => a.label.localeCompare(b.label))
  else list.sort((a, b) => b.netCents - b.dupCents - (a.netCents - a.dupCents))

  const out = (g: Group, rank?: number) => ({
    ...(rank ? { rank } : {}),
    name: g.label,
    ...(g.developer ? { developer: g.developer } : {}),
    ...(groupBy === "person" ? { as: [...g.roles] } : { people: g.people.size }),
    lines: g.lines,
    reports: g.reports.size,
    share_before_vat_ewt: pesos(g.shareCents),
    net_pay: pesos(g.netCents),
    likely_duplicate_net_pay: pesos(g.dupCents),
    net_pay_without_likely_duplicates: pesos(g.netCents - g.dupCents),
    lines_without_amount: g.noAmount,
  })

  const attention: string[] = []
  if (total.dupLines > 0) {
    attention.push(
      `${plural(total.dupLines, "report line")} (${peso(total.dupCents)} net) ${total.dupLines === 1 ? "looks" : "look"} like the same commission entered more than once. The ranking uses the net without them (${peso(total.netCents - total.dupCents)} in total). Run check_commission_data for the list.`
    )
  }
  if (repeats.separateLines > 0) {
    attention.push(
      `${plural(repeats.separateLines, "more report line")} (${peso(repeats.separateCents)} net) ${repeats.separateLines === 1 ? "repeats" : "repeat"} an amount on a different active Sales record or under a different installment label; they may be separate payments and are kept in the totals.`
    )
  }
  if (total.noAmount > 0) {
    attention.push(
      `${total.noAmount} of ${plural(total.lines, "report line")} ${total.noAmount === 1 ? "has" : "have"} no share or net pay computed (rate not filled in), so the peso totals leave them out.`
    )
  }
  if (groupBy === "person") {
    attention.push(
      "People are grouped by name as typed. One person under two spellings or a nickname (e.g. Andy and Alejandro Manalac) appears twice; check_commission_data lists spelling variants."
    )
  }
  if (!statusArg) attention.push("Lines in cancelled reports are left out (report_status: all includes them).")
  if (truncated) attention.push("Too many report lines to add up completely. Narrow it with a date range, developer or team.")

  return textResult({
    source: "Commission Report lines",
    group_by: groupBy,
    filters: filtersUsed(args, ["role", "report_status", "name", "developer", "team", "date_from", "date_to"]),
    currency: "PHP",
    ...(attention.length ? { attention } : {}),
    totals: {
      lines: total.lines,
      people: total.people.size,
      reports: total.reports.size,
      share_before_vat_ewt: pesos(total.shareCents),
      net_pay: pesos(total.netCents),
      likely_duplicate_net_pay: pesos(total.dupCents),
      net_pay_without_likely_duplicates: pesos(total.netCents - total.dupCents),
      lines_without_amount: total.noAmount,
    },
    groups_total: list.length,
    showing: Math.min(limit, list.length),
    ranked_by: groupBy === "month" ? "month" : "net pay without likely duplicates",
    groups: list.slice(0, limit).map((g, i) => out(g, groupBy === "month" ? undefined : i + 1)),
    note: "Net pay is what the Commission Report computed for each person (after VAT and EWT); it is not proof of payment. Use source vouchers for what was issued and released.",
  })
}

interface VoucherGroup {
  label: string
  vouchers: number
  people: Set<string>
  roles: Set<string>
  teamLeaders: Map<string, string>
  beforeTaxCents: number
  netCents: number
  paidOutCents: number
  ewtCents: number
  vatCents: number
}

/** Recipient names written "A / B": groups whose name starts with the same person, e.g. "Michelle Guinto / Ava Nieva" and "Michelle Guinto /" */
function namesBeforeSlash(list: VoucherGroup[]) {
  const byKey = new Map<string, { name: string; names: string[]; vouchers: number; netCents: number; slashed: boolean }>()
  for (const g of list) {
    const before = g.label.includes("/") ? g.label.split("/")[0].trim() : g.label
    const key = personKey(before)
    if (!key) continue
    const e = byKey.get(key) || { name: before, names: [], vouchers: 0, netCents: 0, slashed: false }
    e.names.push(g.label)
    e.vouchers += g.vouchers
    e.netCents += g.netCents
    if (g.label.includes("/")) e.slashed = true
    byKey.set(key, e)
  }
  return [...byKey.values()]
    .filter((e) => e.slashed && e.names.length > 1)
    .sort((a, b) => b.netCents - a.netCents)
    .map(({ slashed, ...e }) => ({ ...e, written_ways: e.names.length, names: e.names.slice(0, 10) }))
}

async function voucherTotals(supabase: SupabaseAdmin, args: Record<string, any>, groupBy: string): Promise<ToolResult> {
  const { role } = readRole(args)
  const limit = clampLimit(args.limit, 20)
  const range = readDateRange(args)
  const personWords = nameWords(args.name)
  const [{ rows, truncated }, { index }] = await Promise.all([
    loadVouchers(supabase, (q) => {
      q = applyDateRange(q, "created_at", "timestamp", range)
      q = ilikeWords(q, "agent_name", personWords)
      q = ilikeWords(q, "developer_name", nameWords(args.developer))
      q = ilikeWords(q, "team_name", nameWords(args.team))
      if (String(args.area ?? "").trim()) q = q.ilike("assigned_area", `%${nameWords(args.area).join("%")}%`)
      if (role !== "any") q = q.eq("recipient_role", role)
      return q
    }),
    loadReleaseIndex(supabase),
  ])
  const vouchers = rows.filter((v) => !personWords.length || nameMatches(v.agent_name, personWords))

  const groups = new Map<string, VoucherGroup>()
  const newGroup = (label: string): VoucherGroup => ({
    label,
    vouchers: 0,
    people: new Set(),
    roles: new Set(),
    teamLeaders: new Map(),
    beforeTaxCents: 0,
    netCents: 0,
    paidOutCents: 0,
    ewtCents: 0,
    vatCents: 0,
  })
  const total = newGroup("all")
  const add = (g: VoucherGroup, v: any, paidOut: boolean) => {
    g.vouchers++
    g.people.add(personKey(v.agent_name))
    g.roles.add(ROLE_LABEL[v.recipient_role || "agent"] || v.recipient_role)
    const tl = clean(v.team_leader_name)
    if (tl && v.recipient_role !== "team_leader") g.teamLeaders.set(personKey(tl), tl)
    g.beforeTaxCents += voucherBeforeTaxCents(v)
    g.netCents += toCents(v.total_amount)
    g.ewtCents += toCents(v.withholding_tax)
    g.vatCents += toCents(v.vat_amount)
    if (paidOut) g.paidOutCents += toCents(v.total_amount)
  }
  for (const v of vouchers) {
    const stage = stageOf(releaseOf(v, index))
    const developer = clean(v.developer_name) || "(no developer)"
    const [key, label] =
      groupBy === "person"
        ? [personKey(v.agent_name), clean(v.agent_name) || "(no name)"]
        : groupBy === "developer"
          ? [normName(developer), developer]
          : groupBy === "client"
            ? [`${normName(v.client_name)}|${normName(developer)}`, `${clean(v.client_name) || "(no client)"} (${developer})`]
            : groupBy === "team"
              ? [normName(v.team_name) || "-", clean(v.team_name) || "(no team)"]
              : groupBy === "month"
                ? [String(phDate(v.created_at) || "").slice(0, 7), String(phDate(v.created_at) || "").slice(0, 7)]
                : groupBy === "role"
                  ? [v.recipient_role || "agent", ROLE_LABEL[v.recipient_role || "agent"] || v.recipient_role]
                  : groupBy === "stage"
                    ? [stage, STAGE_LABEL[stage]]
                    : groupBy === "area"
                      ? [normName(v.assigned_area) || "-", clean(v.assigned_area) || "(no area)"]
                      : [normName(v.slip_type) || "-", clean(v.slip_type) || "(no slip type)"]
    if (!groups.has(key)) groups.set(key, newGroup(label))
    add(groups.get(key)!, v, stage === "released")
    add(total, v, stage === "released")
  }
  const list = [...groups.values()]
  if (groupBy === "month") list.sort((a, b) => a.label.localeCompare(b.label))
  else list.sort((a, b) => b.netCents - a.netCents)
  const out = (g: VoucherGroup, rank?: number) => ({
    ...(rank ? { rank } : {}),
    name: g.label,
    ...(groupBy === "person" && rank
      ? { as: [...g.roles], ...(g.teamLeaders.size ? { team_leaders: [...g.teamLeaders.values()].slice(0, 3) } : {}) }
      : { people: g.people.size }),
    vouchers: g.vouchers,
    commission_before_tax: pesos(g.beforeTaxCents),
    net_pay: pesos(g.netCents),
    paid_out_net_pay: pesos(g.paidOutCents),
    not_yet_paid_out_net_pay: pesos(g.netCents - g.paidOutCents),
    withholding_tax: pesos(g.ewtCents),
    vat: pesos(g.vatCents),
  })

  const dupes = voucherDuplicateGroups(vouchers)
  const attention: string[] = []
  if (dupes.extra > 0) {
    attention.push(
      `${plural(dupes.extra, "voucher")} (${peso(dupes.extraCents)} net) ${dupes.extra === 1 ? "looks" : "look"} issued twice and are counted in these totals. Run check_commission_data with check duplicate_vouchers for the list.`
    )
  }
  const slashNames = groupBy === "person" ? namesBeforeSlash(list) : []
  for (const n of slashNames.slice(0, 5)) {
    attention.push(
      `"${n.name}" is the start of ${n.written_ways} recipient names (${n.names.slice(0, 4).map((x) => `"${x}"`).join(", ")}${n.names.length > 4 ? " and more" : ""}): ${plural(n.vouchers, "voucher")}, ${peso(n.netCents)} net in total. They are listed separately as typed; check each voucher's role and Team Leader before treating them as one person.`
    )
  }
  if (groupBy === "person") attention.push("People are grouped by name as typed; some vouchers carry two names (e.g. 'A / B').")
  if (truncated) attention.push("Too many vouchers to add up completely. Narrow it with a date range.")

  return textResult({
    source: "Commission vouchers",
    group_by: groupBy,
    filters: filtersUsed(args, ["role", "name", "developer", "team", "area", "date_from", "date_to"]),
    currency: "PHP",
    ...(attention.length ? { attention } : {}),
    totals: out(total),
    groups_total: list.length,
    showing: Math.min(limit, list.length),
    ranked_by: groupBy === "month" ? "month" : "net pay",
    groups: list.slice(0, limit).map((g, i) => out(g, groupBy === "month" ? undefined : i + 1)),
    ...(slashNames.length
      ? { same_name_before_slash: slashNames.map(({ netCents, ...n }) => ({ ...n, net_pay: pesos(netCents) })) }
      : {}),
    note: `Paid out = in an approved release with proof of transfer or emailed to the team (same rule as the agent Commission Assistant). ${VOUCHER_AMOUNTS_NOTE}`,
  })
}

export function voucherDuplicateGroups(vouchers: any[]) {
  const groups = new Map<string, any[]>()
  for (const v of vouchers) {
    const key = [
      personKey(v.agent_name),
      v.recipient_role || "agent",
      normName(v.client_name),
      normName(v.developer_name),
      normName(`${v.project_name ?? ""} ${v.unit_number ?? ""}`),
      toCents(v.total_amount),
      normName(v.commission_status),
    ].join("|")
    const list = groups.get(key) || []
    list.push(v)
    groups.set(key, list)
  }
  const found = [...groups.values()].filter((g) => g.length > 1)
  return {
    groups: found,
    extra: found.reduce((n, g) => n + g.length - 1, 0),
    extraCents: found.reduce((n, g) => n + (g.length - 1) * toCents(g[0].total_amount), 0),
  }
}

// ================= check_commission_data =================

interface CheckResult {
  check: string
  count: number
  cents: number
  examples: any[]
  extra?: Record<string, any>
}

async function checkCommissionData(supabase: SupabaseAdmin, args: Record<string, any>): Promise<ToolResult> {
  const which = String(args.check || "summary")
  if (which !== "summary" && !CHECKS[which]) throw new Error(`check must be summary or one of: ${Object.keys(CHECKS).join(", ")}.`)
  const limit = clampLimit(args.limit, 25)
  const range = readDateRange(args)
  const needLines = ["summary", "duplicate_report_lines", "report_lines_on_deleted_sales", "report_lines_without_amount", "name_spelling_variants"].includes(which)

  const [voucherRes, releaseData, lineData] = await Promise.all([
    loadVouchers(supabase),
    loadReleaseIndex(supabase),
    needLines
      ? loadReportLines(supabase, { range, roles: ROLES, nameWords: [], devWords: [], teamWords: [], statuses: null })
      : Promise.resolve(null),
  ])
  const allVouchers = voucherRes.rows
  const vouchers = allVouchers.filter((v) => inRange(v.created_at, range))
  const { releases, index } = releaseData
  const voucherById = new Map(allVouchers.map((v) => [String(v.id), v]))
  const results: CheckResult[] = []
  const wants = (c: string) => which === "summary" || which === c
  const voucherBrief = (v: any) => ({
    voucher_number: v.voucher_number,
    date: phDate(v.created_at),
    recipient: clean(v.agent_name),
    role: ROLE_LABEL[v.recipient_role || "agent"] || v.recipient_role,
    client: clean(v.client_name),
    developer: clean(v.developer_name),
    unit: clean(`${v.project_name ?? ""} ${v.unit_number ?? ""}`),
    installment: clean(v.commission_status),
    net_pay: num(v.total_amount),
    release: releaseOf(v, index)?.title ?? null,
    stage: STAGE_LABEL[stageOf(releaseOf(v, index))],
  })

  // Vouchers listed in more than one release (by id, or by number when a release has no ids)
  if (wants("voucher_in_multiple_releases")) {
    const byVoucher = new Map<string, any[]>()
    const numberToIds = new Map<string, string[]>()
    for (const v of allVouchers) numberToIds.set(String(v.voucher_number), [...(numberToIds.get(String(v.voucher_number)) || []), String(v.id)])
    for (const rel of releases) {
      const ids = new Set<string>((Array.isArray(rel.voucher_ids) ? rel.voucher_ids : []).map(String))
      if (ids.size === 0) for (const n of Array.isArray(rel.voucher_numbers) ? rel.voucher_numbers : []) for (const id of numberToIds.get(String(n)) || []) ids.add(id)
      for (const id of ids) byVoucher.set(id, [...(byVoucher.get(id) || []), rel])
    }
    const hits = [...byVoucher.entries()].filter(([, rels]) => rels.length > 1)
    results.push({
      check: "voucher_in_multiple_releases",
      count: hits.length,
      cents: hits.reduce((n, [id, rels]) => n + (rels.length - 1) * toCents(voucherById.get(id)?.total_amount), 0),
      examples: hits.map(([id, rels]) => ({
        ...(voucherById.get(id) ? voucherBrief(voucherById.get(id)) : { voucher_id: id, note: "voucher not found or deleted" }),
        releases: rels.map((r) => ({ title: r.title, status: normStatus(r.status), created: phDate(r.created_at) })),
      })),
    })
  }

  if (wants("duplicate_vouchers")) {
    const d = voucherDuplicateGroups(vouchers)
    results.push({
      check: "duplicate_vouchers",
      count: d.extra,
      cents: d.extraCents,
      examples: d.groups
        .sort((a, b) => (b.length - 1) * toCents(b[0].total_amount) - (a.length - 1) * toCents(a[0].total_amount))
        .map((g) => ({ copies: g.length, vouchers: g.map(voucherBrief) })),
    })
  }

  if (wants("reused_voucher_numbers")) {
    const byNumber = new Map<string, any[]>()
    for (const v of vouchers) byNumber.set(String(v.voucher_number).trim(), [...(byNumber.get(String(v.voucher_number).trim()) || []), v])
    const hits = [...byNumber.entries()].filter(([, list]) => list.length > 1).sort((a, b) => b[1].length - a[1].length)
    results.push({
      check: "reused_voucher_numbers",
      count: hits.length,
      cents: 0,
      examples: hits.map(([n, list]) => ({
        voucher_number: n,
        used_by: list.length,
        developers: new Set(list.map((v) => normName(v.developer_name))).size,
        clients: new Set(list.map((v) => normName(v.client_name))).size,
        vouchers: list.slice(0, 10).map(voucherBrief),
      })),
      extra: { vouchers_involved: hits.reduce((n, [, list]) => n + list.length, 0) },
    })
  }

  if (wants("release_total_mismatch")) {
    const hits: any[] = []
    for (const rel of releases) {
      const ids: string[] = (Array.isArray(rel.voucher_ids) ? rel.voucher_ids : []).map(String)
      if (ids.length === 0) continue
      const missing = ids.filter((id) => !voucherById.has(id))
      const sum = ids.reduce((n, id) => n + toCents(voucherById.get(id)?.total_amount), 0)
      const diff = toCents(rel.total_net_comm) - sum
      if (Math.abs(diff) > 100 || missing.length) {
        hits.push({
          release: rel.title,
          status: normStatus(rel.status),
          release_net_total: num(rel.total_net_comm),
          vouchers_net_total: pesos(sum),
          difference: pesos(diff),
          vouchers_not_found_or_deleted: missing.length,
          sort: Math.abs(diff),
        })
      }
    }
    hits.sort((a, b) => b.sort - a.sort)
    results.push({
      check: "release_total_mismatch",
      count: hits.length,
      cents: hits.reduce((n, h) => n + h.sort, 0),
      examples: hits.map(({ sort, ...h }) => h),
    })
  }

  if (lineData && wants("duplicate_report_lines")) {
    const r = lineData.repeats
    results.push({
      check: "duplicate_report_lines",
      count: r.likely.size,
      cents: r.likelyCents,
      examples: r.summary.groups,
      extra: {
        maybe_separate_payments: r.summary.maybe_separate_payments,
        meaning: r.summary.meaning,
        ...(r.summary.groups.length >= 15 ? { examples_note: "The 15 largest groups are listed; filter by date to see others." } : {}),
      },
    })
  }

  if (lineData && wants("report_lines_on_deleted_sales")) {
    const hits = lineData.entries.filter((l) => l.row.sales_uuid && lineData.deletedSales.has(String(l.row.sales_uuid)))
    results.push({
      check: "report_lines_on_deleted_sales",
      count: hits.length,
      cents: hits.reduce((n, l) => n + l.netCents, 0),
      examples: byReport(hits),
    })
  }

  if (lineData && wants("report_lines_without_amount")) {
    const hits = lineData.entries.filter((l) => l.line.net_pay === null)
    const byStatus: Record<string, number> = {}
    for (const l of hits) byStatus[l.line.report_status] = (byStatus[l.line.report_status] || 0) + 1
    results.push({
      check: "report_lines_without_amount",
      count: hits.length,
      cents: 0,
      examples: byReport(hits, (a, b) => statusRank(b.status) - statusRank(a.status) || b.lines - a.lines),
      extra: { of_all_lines: lineData.entries.length, by_report_status: byStatus, sorted: "approved and for-approval reports first" },
    })
  }

  if (wants("vouchers_zero_or_negative")) {
    const hits = vouchers.filter((v) => !(Number(v.total_amount) > 0))
    results.push({ check: "vouchers_zero_or_negative", count: hits.length, cents: 0, examples: hits.map(voucherBrief) })
  }

  if (wants("vouchers_with_two_names")) {
    const hits = vouchers.filter((v) => /\s\/|\/\s|\s-\s/.test(String(v.agent_name ?? "")))
    results.push({
      check: "vouchers_with_two_names",
      count: hits.length,
      cents: hits.reduce((n, v) => n + toCents(v.total_amount), 0),
      examples: hits.map(voucherBrief),
    })
  }

  if (lineData && wants("name_spelling_variants")) {
    const variants = spellingVariants(lineData.entries, vouchers)
    results.push({ check: "name_spelling_variants", count: variants.length, cents: 0, examples: variants })
  }

  const severityRank = { high: 0, medium: 1, low: 2 }
  results.sort(
    (a, b) =>
      severityRank[CHECKS[a.check].severity] - severityRank[CHECKS[b.check].severity] ||
      Number(b.count > 0) - Number(a.count > 0) ||
      b.cents - a.cents
  )
  // In the summary, long lists inside an example are cut to 3 items
  const brief = (e: any) =>
    Object.fromEntries(Object.entries(e).map(([k, v]) => [k, Array.isArray(v) && v.length > 3 ? [...v.slice(0, 3), `… ${v.length - 3} more`] : v]))
  const describe = (r: CheckResult, examples: number, short = false) => ({
    check: r.check,
    label: CHECKS[r.check].label,
    severity: CHECKS[r.check].severity,
    status: r.count > 0 ? "problem" : "ok",
    count: r.count,
    ...(r.cents ? { peso_amount: pesos(r.cents) } : {}),
    what_to_do: r.count > 0 ? CHECKS[r.check].what_to_do : undefined,
    ...(r.extra && r.count > 0 ? r.extra : {}),
    ...(r.count > 0 ? { examples_total: r.examples.length, examples: r.examples.slice(0, examples).map((e) => (short ? brief(e) : e)) } : {}),
  })

  const checked = {
    report_lines: lineData?.entries.length ?? null,
    vouchers: vouchers.length,
    releases: releases.length,
  }
  if (which === "summary") {
    const problems = results.filter((r) => r.count > 0)
    return textResult({
      filters: filtersUsed(args, ["date_from", "date_to"]),
      currency: "PHP",
      checked,
      problems_found: problems.length,
      checks: results.map((r) => describe(r, 2, true)),
      how_to_read:
        "Worst first: high = money could be paid twice or totals are wrong; medium = amounts missing or doubtful; low = cleanup. Ask for one check by name to list all its cases. Nothing here changes any data.",
    })
  }
  return textResult({
    filters: filtersUsed(args, ["check", "date_from", "date_to"]),
    currency: "PHP",
    checked,
    ...describe(results[0], limit),
  })
}

function statusRank(status: string): number {
  return { approved: 4, "for approval": 3, "ongoing verification": 2, new: 1 }[status] ?? 0
}

/** Report lines grouped by report, largest first */
function byReport(lines: LineEntry[], sort?: (a: any, b: any) => number) {
  const map = new Map<string, any>()
  for (const l of lines) {
    const k = l.line.report_number
    const r = map.get(k) || { report_number: k, date: l.line.report_date, status: l.line.report_status, lines: 0, cents: 0, clients: new Set<string>(), people: new Set<string>() }
    r.lines++
    r.cents += l.netCents
    if (clean(l.row.client)) r.clients.add(clean(l.row.client))
    r.people.add(clean(l.row[ROLE_COLUMNS[l.role].name]))
    map.set(k, r)
  }
  const list = [...map.values()].sort(sort || ((a, b) => b.cents - a.cents || b.lines - a.lines))
  return list.map((r) => ({
    report_number: r.report_number,
    date: r.date,
    status: r.status,
    lines: r.lines,
    net_pay: pesos(r.cents),
    clients: [...r.clients].slice(0, 5),
    people: [...r.people].slice(0, 5),
  }))
}

function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    let best = i
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
      best = Math.min(best, cur[j])
    }
    if (best > max) return max + 1
    prev = cur
  }
  return prev[b.length]
}

/**
 * Names that are probably one person typed differently: the same letters with different spacing
 * ("AlejandroManalac"), a typo of one or two letters with the same surname ("Alejandreo Manalac"),
 * or one name inside the other with the same first name and surname (a middle name, or a couple's name).
 */
function spellingVariants(lines: LineEntry[], vouchers: any[]) {
  const names = new Map<string, { name: string; report_lines: number; vouchers: number }>()
  const note = (value: unknown, kind: "report_lines" | "vouchers") => {
    const n = normName(value)
    if (!n || /\s\/|\/\s/.test(String(value))) return
    if (!names.has(n)) names.set(n, { name: clean(value) || n, report_lines: 0, vouchers: 0 })
    names.get(n)![kind]++
  }
  for (const l of lines) note(l.row[ROLE_COLUMNS[l.role].name], "report_lines")
  for (const v of vouchers) note(v.agent_name, "vouchers")

  const pairs: Array<{ type: string; names: any[]; uses: number }> = []
  const seen = new Set<string>()
  const addPair = (type: string, a: string, b: string) => {
    const key = [a, b].sort().join("~")
    if (seen.has(key)) return
    seen.add(key)
    const x = names.get(a)!
    const y = names.get(b)!
    pairs.push({ type, names: [x, y], uses: x.report_lines + x.vouchers + y.report_lines + y.vouchers })
  }
  const byCompact = new Map<string, string[]>()
  const bySurname = new Map<string, string[]>()
  for (const n of names.keys()) {
    const compact = n.replace(/ /g, "")
    byCompact.set(compact, [...(byCompact.get(compact) || []), n])
    const parts = n.split(" ")
    if (parts.length > 1) bySurname.set(parts[parts.length - 1], [...(bySurname.get(parts[parts.length - 1]) || []), n])
  }
  for (const list of byCompact.values()) for (let i = 1; i < list.length; i++) addPair("different spacing", list[0], list[i])
  for (const list of bySurname.values()) {
    if (list.length > 300) continue
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i]
        const b = list[j]
        const pa = a.split(" ")
        const pb = b.split(" ")
        const max = Math.max(a.length, b.length) >= 12 ? 2 : 1
        if (pa[0] === pb[0] && pa.length !== pb.length && (pa.length > pb.length ? pb.every((w) => pa.includes(w)) : pa.every((w) => pb.includes(w)))) {
          addPair("one name contains the other (a middle name, or a couple's name)", a, b)
        } else if (pa.length === pb.length && editDistance(a, b, max) <= max) {
          addPair("one or two letters different", a, b)
        }
      }
    }
  }
  return pairs.sort((a, b) => b.uses - a.uses).map(({ uses, ...p }) => p)
}

export async function executeCommissionReportTool(
  toolName: string,
  args: Record<string, any>,
  supabase: SupabaseAdmin
): Promise<ToolResult> {
  switch (toolName) {
    case "get_commission_totals":
      return getCommissionTotals(supabase, args)
    case "check_commission_data":
      return checkCommissionData(supabase, args)
    default:
      throw new Error(`Unknown commission tool: ${toolName}`)
  }
}
