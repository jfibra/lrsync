import { companyKey, fetchAllRows, toCents, type SupabaseAdmin } from "@/lib/mcp-helpers"
import { peso, pesos, phDate, plural } from "@/lib/mcp-commissions"

/**
 * Checks on Sales (BIR ledger) records that change totals but are easy to miss:
 *  - the same developer and invoice number entered more than once;
 *  - gross taxable and actual amount far apart in the way a typo makes them (an extra digit, the decimal
 *    point left out, mistyped or moved), or gross far above actual.
 * An actual amount far ABOVE gross with no typo pattern is not flagged: one payment's full amount is often
 * stored on each of several records. They only flag records for accounting to confirm. Totals are never
 * changed, so they still match the Sales page.
 */

export const SALES_CHECK_COLUMNS = ["id", "name", "tax_month", "invoice_number", "gross_taxable", "total_actual_amount", "created_at"]

/** Two copies within ₱1 of each other count as the same amount */
const SAME_AMOUNT_CENTS = 100
/** Gross and actual must be at least ₱10,000 apart to be flagged */
const MIN_GAP_CENTS = 1_000_000
/** Without a typo pattern, gross must be this many times the actual amount */
const FAR_APART_RATIO = 5

export const SALES_CHECKS_NOTE =
  "data_checks are flags for accounting to confirm, not corrections: the totals above are as recorded and match the Sales page. Report the recorded total first, then each flag with its amount (e.g. 'gross is ₱X; ₱Y of it is invoices entered again, which accounting should confirm'). Never say for certain that a record is a duplicate or a typo."

export const SALES_ACTUAL_NOTE =
  "Use gross_taxable for Sales totals. total_actual_amount does not add up reliably: one payment's full amount is often stored on each of several records it covers, and some actual amounts have typos."

/** Invoice number for matching: no spaces, upper case, leading zeros dropped. null when there is no real number (blank, 00, N/A). */
export function invoiceKey(value: unknown): string | null {
  const s = String(value ?? "").toUpperCase().replace(/\s+/g, "")
  if (!/[1-9]/.test(s)) return null
  return s.replace(/^0+/, "")
}

export interface InvoiceRepeat {
  /**
   * again: a copy with the same amount was entered earlier and is also in this result, so the result counts the invoice twice.
   * elsewhere: a copy with the same amount exists only outside this result (usually another tax month); which one is right needs checking.
   * different_amount: an earlier copy has a different amount.
   */
  kind: "again" | "elsewhere" | "different_amount"
  /** The other copy */
  other: any
}

/** The copy entered first is the original; later copies are the repeats */
function entryOrder(a: any, b: any): number {
  return (
    String(a.created_at ?? "").localeCompare(String(b.created_at ?? "")) ||
    String(a.tax_month ?? "").localeCompare(String(b.tax_month ?? "")) ||
    String(a.id).localeCompare(String(b.id))
  )
}

/**
 * Records in `rows` whose developer + invoice number appears on another record. `context` holds the other
 * records with the same invoice numbers outside `rows` (e.g. outside the date range).
 */
export function findInvoiceRepeats(rows: any[], context: any[] = []): Map<string, InvoiceRepeat> {
  const inScope = new Set(rows.map((r) => String(r.id)))
  const seen = new Set<string>()
  const groups = new Map<string, any[]>()
  for (const r of [...rows, ...context]) {
    const id = String(r.id)
    if (seen.has(id)) continue
    seen.add(id)
    const inv = invoiceKey(r.invoice_number)
    const dev = companyKey(r.name)
    if (!inv || !dev) continue
    const key = `${dev}|${inv}`
    const group = groups.get(key)
    if (group) group.push(r)
    else groups.set(key, [r])
  }
  const out = new Map<string, InvoiceRepeat>()
  const isIn = (r: any) => inScope.has(String(r.id))
  for (const group of groups.values()) {
    if (group.length < 2) continue
    group.sort(entryOrder)
    group.forEach((row, i) => {
      if (!isIn(row)) return
      const cents = toCents(row.gross_taxable)
      const same = (o: any) => o !== row && Math.abs(toCents(o.gross_taxable) - cents) <= SAME_AMOUNT_CENTS
      const earlierHere = group.slice(0, i).find((o) => isIn(o) && same(o))
      if (earlierHere) return void out.set(String(row.id), { kind: "again", other: earlierHere })
      const outside = group.find((o) => !isIn(o) && same(o))
      if (outside) return void out.set(String(row.id), { kind: "elsewhere", other: outside })
      if (group.some((o) => isIn(o) && same(o))) return // the first copy in this result: the later one is flagged
      if (i > 0) out.set(String(row.id), { kind: "different_amount", other: group[0] })
    })
  }
  return out
}

/** Other Sales records carrying the same invoice numbers as `rows`, whatever their date. `narrow` can limit the search (e.g. to one developer). */
export async function loadInvoiceContext(supabase: SupabaseAdmin, rows: any[], narrow?: (q: any) => any): Promise<any[]> {
  const values = new Set<string>()
  for (const r of rows) {
    const key = invoiceKey(r.invoice_number)
    if (!key) continue
    values.add(String(r.invoice_number))
    values.add(String(r.invoice_number).trim())
    values.add(key)
  }
  const list = [...values]
  const chunks: string[][] = []
  for (let i = 0; i < list.length; i += 150) chunks.push(list.slice(i, i + 150))
  const found = new Map<string, any>()
  for (let i = 0; i < chunks.length; i += 4) {
    const results = await Promise.all(
      chunks.slice(i, i + 4).map((chunk) =>
        fetchAllRows((withCount) => {
          const q: any = supabase
            .from("sales")
            .select(SALES_CHECK_COLUMNS.join(", "), withCount ? { count: "exact" } : undefined)
            .eq("is_deleted", false)
            .in("invoice_number", chunk)
            .order("id", { ascending: true })
          return narrow ? narrow(q) : q
        })
      )
    )
    for (const res of results) for (const r of res.rows) found.set(String(r.id), r)
  }
  return [...found.values()]
}

type TypoKind = "decimal_point" | "decimal_shift" | "extra_digit" | "gross_far_above_actual"

export interface AmountTypo {
  kind: TypoKind
  bigger: "gross_taxable" | "total_actual_amount"
  gapCents: number
}

const LOOKS_LIKE: Record<TypoKind, string> = {
  decimal_point: "the bigger amount reads like the smaller one with its decimal point left out or typed as a digit",
  decimal_shift: "one amount is the other with the decimal point moved",
  extra_digit: "the bigger amount has one more digit than the smaller one, otherwise the same",
  gross_far_above_actual: "gross taxable is 5 times or more the actual amount, with no typo pattern; check which one is right",
}

/** e.g. 22514.01 typed as 2251401, or 7587.14 typed as 7587014 */
function decimalSlip(small: string, big: string): boolean {
  if (!big.endsWith(".00")) return false
  const whole = big.slice(0, -3)
  const [int, dec] = small.split(".")
  if (whole === int + dec) return true
  return whole.length === int.length + 1 + dec.length && whole.startsWith(int) && whole.endsWith(dec)
}

/** e.g. 249375.30 next to 249.38: the same digits 10, 100, 1,000 or 10,000 times apart (centavos) */
function decimalShift(lo: number, hi: number): boolean {
  for (const f of [10, 100, 1000, 10000]) {
    if (Math.round(hi / f) === lo || Math.floor(hi / f) === lo) return true
  }
  return false
}

/** e.g. 220169.25 typed as 2520169.25 */
function extraDigit(small: string, big: string): boolean {
  if (big.length !== small.length + 1) return false
  for (let i = 0; i < big.length; i++) {
    if (big[i] !== "." && big.slice(0, i) + big.slice(i + 1) === small) return true
  }
  return false
}

/**
 * Gross taxable vs actual amount far apart in a way a typo would make. Not flagged: a blank (0) amount on
 * either side, and an actual amount far above gross with no typo pattern (a shared payment, usually).
 */
export function amountTypo(row: any): AmountTypo | null {
  const g = toCents(row.gross_taxable)
  const a = toCents(row.total_actual_amount)
  if (a <= 0 || g <= 0) return null
  const hi = Math.max(g, a)
  const lo = Math.min(g, a)
  if (hi - lo < MIN_GAP_CENTS) return null
  const big = (hi / 100).toFixed(2)
  const small = (lo / 100).toFixed(2)
  const kind: TypoKind | null = decimalSlip(small, big)
    ? "decimal_point"
    : decimalShift(lo, hi)
      ? "decimal_shift"
      : extraDigit(small, big)
        ? "extra_digit"
        : g > a && g >= FAR_APART_RATIO * a
          ? "gross_far_above_actual"
          : null
  return kind ? { kind, bigger: g > a ? "gross_taxable" : "total_actual_amount", gapCents: hi - lo } : null
}

/** Gross taxable 0 or blank while an actual amount of ₱10,000 or more is filled in */
function grossBlank(row: any): boolean {
  return toCents(row.gross_taxable) === 0 && toCents(row.total_actual_amount) >= MIN_GAP_CENTS
}

function month(row: any): string {
  return String(row.tax_month || "").slice(0, 7) || "no tax month"
}

function sortInvoices(list: string[]): string[] {
  return list.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
}

/** Running tally of the checks for one set of Sales records (a whole result, a month or a ranked group) */
export class SalesCheckTally {
  records = 0
  grossCents = 0
  repeatRecords = 0
  repeatCents = 0
  diffRecords = 0
  elsewhereRecords = 0
  elsewhereCents = 0
  typoRecords = 0
  /** On flagged records where gross is the bigger amount: how much bigger */
  grossBiggerCents = 0
  noActualRecords = 0
  noActualCents = 0
  grossBlankRecords = 0
  grossBlankActualCents = 0
  private repeats: { row: any; first: any }[] = []
  private diffs: { row: any; first: any }[] = []
  private elsewhere: { row: any; first: any }[] = []
  private typos: { row: any; typo: AmountTypo }[] = []

  add(row: any, repeat?: InvoiceRepeat) {
    const cents = toCents(row.gross_taxable)
    this.records++
    this.grossCents += cents
    if (repeat?.kind === "again") {
      this.repeatRecords++
      this.repeatCents += cents
      this.repeats.push({ row, first: repeat.other })
    } else if (repeat?.kind === "elsewhere") {
      this.elsewhereRecords++
      this.elsewhereCents += cents
      this.elsewhere.push({ row, first: repeat.other })
    } else if (repeat) {
      this.diffRecords++
      this.diffs.push({ row, first: repeat.other })
    }
    if (toCents(row.total_actual_amount) === 0 && cents !== 0) {
      this.noActualRecords++
      this.noActualCents += cents
    }
    if (grossBlank(row)) {
      this.grossBlankRecords++
      this.grossBlankActualCents += toCents(row.total_actual_amount)
    }
    const typo = amountTypo(row)
    if (typo) {
      this.typoRecords++
      if (typo.bigger === "gross_taxable") this.grossBiggerCents += typo.gapCents
      this.typos.push({ row, typo })
    }
  }

  /** Typo flags split by which amount is the bigger one: only "gross far above actual" can change gross taxable */
  typoSplit(): { grossAbove: string[]; grossAboveByCents: number; actualAbove: string[] } {
    const inv = (row: any) => String(row.invoice_number ?? "").trim() || "(no invoice number)"
    const grossAbove = this.typos.filter((t) => t.typo.bigger === "gross_taxable")
    return {
      grossAbove: grossAbove.map((t) => inv(t.row)),
      grossAboveByCents: grossAbove.reduce((n, t) => n + t.typo.gapCents, 0),
      actualAbove: this.typos.filter((t) => t.typo.bigger === "total_actual_amount").map((t) => inv(t.row)),
    }
  }

  get hasFlags(): boolean {
    return this.repeatRecords + this.elsewhereRecords + this.diffRecords + this.typoRecords + this.grossBlankRecords > 0
  }

  private repeatExample = ({ row, first }: { row: any; first: any }) => ({
    invoice_number: String(row.invoice_number).trim(),
    tax_month: row.tax_month,
    gross_taxable: pesos(toCents(row.gross_taxable)),
    entered: phDate(row.created_at),
    first_entered: { tax_month: first.tax_month, gross_taxable: pesos(toCents(first.gross_taxable)), entered: phDate(first.created_at) },
  })

  private elsewhereExample = ({ row, first }: { row: any; first: any }) => ({
    invoice_number: String(row.invoice_number).trim(),
    tax_month: row.tax_month,
    gross_taxable: pesos(toCents(row.gross_taxable)),
    entered: phDate(row.created_at),
    other_copy: { tax_month: first.tax_month, gross_taxable: pesos(toCents(first.gross_taxable)), entered: phDate(first.created_at) },
  })

  private typoExample = ({ row, typo }: { row: any; typo: AmountTypo }) => ({
    invoice_number: String(row.invoice_number ?? "").trim() || null,
    tax_month: row.tax_month,
    gross_taxable: pesos(toCents(row.gross_taxable)),
    total_actual_amount: pesos(toCents(row.total_actual_amount)),
    looks_like: LOOKS_LIKE[typo.kind],
    bigger_amount: typo.bigger,
    difference: pesos(typo.gapCents),
  })

  /** full: every repeated invoice number and the blank-actual count, for a one-developer view */
  summary(opts: { examples: number; full?: boolean }): Record<string, any> {
    const out: Record<string, any> = {}
    const byGross = (a: { row: any }, b: { row: any }) => toCents(b.row.gross_taxable) - toCents(a.row.gross_taxable)
    if (this.repeatRecords) {
      out.invoice_entered_again = {
        what: "Same developer and invoice number entered earlier with the same amount (within ₱1), and both copies are counted in this total. Probably entered twice; accounting should confirm.",
        records: this.repeatRecords,
        gross_taxable: pesos(this.repeatCents),
        gross_taxable_without_them: pesos(this.grossCents - this.repeatCents),
        ...(opts.full ? { invoice_numbers: sortInvoices([...new Set(this.repeats.map((r) => String(r.row.invoice_number).trim()))]).slice(0, 80) } : {}),
        examples: [...this.repeats].sort(byGross).slice(0, opts.examples).map(this.repeatExample),
      }
    }
    if (this.elsewhereRecords) {
      out.also_recorded_outside_this_result = {
        what: "Same developer, invoice number and amount also recorded on a record outside this date range or filter (usually another tax month). One of the copies is probably extra, but which month is right needs checking, so nothing is taken off this total.",
        records: this.elsewhereRecords,
        gross_taxable: pesos(this.elsewhereCents),
        ...(opts.full ? { invoice_numbers: sortInvoices([...new Set(this.elsewhere.map((r) => String(r.row.invoice_number).trim()))]).slice(0, 80) } : {}),
        examples: [...this.elsewhere].sort(byGross).slice(0, opts.examples).map(this.elsewhereExample),
      }
    }
    if (this.diffRecords) {
      out.same_invoice_number_different_amount = {
        what: "Same developer and invoice number entered earlier with a different amount: two invoices sharing a number, or a typo.",
        records: this.diffRecords,
        examples: [...this.diffs].sort(byGross).slice(0, opts.examples).map(this.repeatExample),
      }
    }
    if (this.typoRecords) {
      out.possible_amount_typos = {
        what: "Gross taxable and actual amount far apart in the way a typo makes them (extra digit, decimal point left out or moved), or gross far above actual. Which of the two is wrong needs checking against the invoice. Only a wrong gross changes gross taxable.",
        records: this.typoRecords,
        ...(this.grossBiggerCents ? { where_gross_is_bigger_it_is_bigger_by: pesos(this.grossBiggerCents) } : {}),
        examples: [...this.typos].sort((a, b) => b.typo.gapCents - a.typo.gapCents).slice(0, opts.examples).map(this.typoExample),
      }
    }
    if (this.grossBlankRecords) {
      out.gross_blank_with_actual_amount = {
        what: "Gross taxable 0 or blank while an actual amount is filled in: check whether the gross was left out.",
        records: this.grossBlankRecords,
        total_actual_amount: pesos(this.grossBlankActualCents),
      }
    }
    if (opts.full && this.noActualRecords) {
      out.records_without_actual_amount = {
        what: "Actual amount blank or 0 (usually just not filled in; not counted as a typo)",
        records: this.noActualRecords,
        gross_taxable: pesos(this.noActualCents),
      }
    }
    return out
  }

  /** Plain sentences for an attention list */
  attention(): string[] {
    const lines: string[] = []
    if (this.repeatRecords) {
      const invoices = sortInvoices([...new Set(this.repeats.map((r) => String(r.row.invoice_number).trim()))])
      const shown = invoices.slice(0, 6).join(", ") + (invoices.length > 6 ? ` and ${invoices.length - 6} more` : "")
      lines.push(
        `${plural(this.repeatRecords, "Sales record")} ${this.repeatRecords === 1 ? "repeats an invoice number" : "repeat invoice numbers"} entered earlier for the same developer with the same amount, both copies counted here (${peso(this.repeatCents)} gross taxable; invoice ${shown}). If ${this.repeatRecords === 1 ? "it is a duplicate" : "they are duplicates"}, gross taxable is ${peso(this.grossCents - this.repeatCents)} rather than ${peso(this.grossCents)}. Accounting should confirm before anything is deleted.`
      )
    }
    if (this.elsewhereRecords) {
      const invoices = sortInvoices([...new Set(this.elsewhere.map((r) => String(r.row.invoice_number).trim()))])
      lines.push(
        `${plural(this.elsewhereRecords, "Sales record")} (${peso(this.elsewhereCents)} gross taxable; invoice ${invoices.slice(0, 6).join(", ")}${invoices.length > 6 ? ` and ${invoices.length - 6} more` : ""}) ${this.elsewhereRecords === 1 ? "has" : "have"} the same invoice number and amount on another record outside this date range, usually another month. One copy is probably extra, but which month is right needs checking.`
      )
    }
    if (this.diffRecords) {
      const invoices = sortInvoices([...new Set(this.diffs.map((r) => String(r.row.invoice_number).trim()))])
      lines.push(
        `${plural(this.diffRecords, "Sales record")} ${this.diffRecords === 1 ? "reuses an invoice number" : "reuse invoice numbers"} already entered for the same developer with a different amount (invoice ${invoices.slice(0, 6).join(", ")}${invoices.length > 6 ? ` and ${invoices.length - 6} more` : ""}). Check whether these are separate invoices or a typo.`
      )
    }
    const grossBigger = this.typos.filter((t) => t.typo.bigger === "gross_taxable").sort((a, b) => b.typo.gapCents - a.typo.gapCents)
    for (const { row, typo } of grossBigger.slice(0, 3)) {
      lines.push(
        `Invoice ${String(row.invoice_number ?? "").trim() || "(none)"} (${month(row)}): gross taxable ${peso(toCents(row.gross_taxable))} but actual amount ${peso(toCents(row.total_actual_amount))}; ${LOOKS_LIKE[typo.kind]}. If the gross is the wrong one, it is overstated by ${peso(typo.gapCents)}.`
      )
    }
    if (grossBigger.length > 3) {
      lines.push(`${grossBigger.length - 3} more Sales ${grossBigger.length - 3 === 1 ? "record has" : "records have"} gross taxable far above the actual amount (see sales.data_checks).`)
    }
    const actualBigger = this.typos.filter((t) => t.typo.bigger === "total_actual_amount")
    if (actualBigger.length) {
      const list = actualBigger
        .sort((a, b) => b.typo.gapCents - a.typo.gapCents)
        .slice(0, 4)
        .map(({ row }) => `${String(row.invoice_number ?? "").trim() || "(none)"} (${month(row)}: gross ${peso(toCents(row.gross_taxable))}, actual ${peso(toCents(row.total_actual_amount))})`)
      lines.push(
        `${plural(actualBigger.length, "Sales record")} ${actualBigger.length === 1 ? "has" : "have"} an actual amount that looks like the gross with a typo (extra digit or decimal point): invoice ${list.join("; ")}${actualBigger.length > 4 ? ` and ${actualBigger.length - 4} more` : ""}. This does not change gross taxable.`
      )
    }
    if (this.grossBlankRecords) {
      lines.push(
        `${plural(this.grossBlankRecords, "Sales record")} ${this.grossBlankRecords === 1 ? "has" : "have"} gross taxable 0 while an actual amount is filled in (${peso(this.grossBlankActualCents)} actual in total). Check whether the gross was left out.`
      )
    }
    return lines
  }
}
