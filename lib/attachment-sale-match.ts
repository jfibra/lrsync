// Links an Attachments Reader reading to an agent's LR sale using the LR
// "search-sales-report" API (the same endpoint the Commission Generator uses).
//
// The API's `clientfamilyname` filter is a loose substring match on the full client name
// (e.g. "Abdul" returns 100+ sales across developers), so every candidate is scored here:
//   name   0-45  surname REQUIRED + other given-name tokens
//   unit   0-30  unit code (e.g. "ROM1010D") equal / contained
//   dev   -20..10 developer names normalized ("PrimaryHomes Inc." == "Primary Homes, Inc.")
//   amount 0-15  document TCP (or labeled broker's share) vs LR TCP
// Works in the browser and on the server (plain fetch, no server-only imports).

export type SaleMatchStatus = "matched" | "possible" | "not_found" | "no_buyer" | "error"

export interface LrSaleCandidate {
  lr_sales_id: string
  agent_id: string | null
  agent_name: string | null
  client_name: string | null
  developer: string | null
  project: string | null
  unit: string | null
  tcp: number | null
  reservation_date: string | null
  sale_status: string | null
  score: number
  reasons: string[]
}

export interface SaleMatchResult {
  status: SaleMatchStatus
  best: LrSaleCandidate | null
  candidates: LrSaleCandidate[]
  note: string | null
}

export interface SaleMatchResponse {
  ok: boolean
  match?: SaleMatchResult
  error?: string
  /** scripts/44 has not been run yet */
  migrationMissing?: boolean
  /** a manual confirmation was kept (no `force`) */
  skipped?: boolean
}

export interface SaleMatchInput {
  buyer_name: string | null
  developer_name: string | null
  property_details: string | null
  tcp: number | null
  broker_share: number | null
}

const MATCHED_MIN_SCORE = 70
const MATCHED_MIN_LEAD = 10
const POSSIBLE_MIN_SCORE = 50
const MAX_CANDIDATES = 5
const LR_TIMEOUT_MS = 15_000

const NAME_STOPWORDS = new Set([
  "sps",
  "spouses",
  "spouse",
  "mr",
  "mrs",
  "ms",
  "miss",
  "dr",
  "engr",
  "atty",
  "and",
  "jr",
  "sr",
  "ii",
  "iii",
  "iv",
  "fao",
])

const DEVELOPER_SUFFIXES = /(incorporated|corporation|company|limited|inc|corp|co|ltd)$/

export function lrApiBaseUrl(): string {
  return (process.env.NEXT_PUBLIC_NEXT_API_ROUTE_LR || "").trim().replace(/\/+$/, "")
}

function nameTokens(name: string | null | undefined): string[] {
  return String(name || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/&/g, " ")
    .split(/[^a-z0-9ñ]+/)
    .filter((t) => t.length >= 2 && !NAME_STOPWORDS.has(t))
}

function tokensMatch(a: string, b: string): boolean {
  if (a === b) return true
  return a.length >= 3 && b.length >= 3 && (a.startsWith(b) || b.startsWith(a))
}

function normalizeDeveloper(name: string | null | undefined): string {
  let s = String(name || "").toLowerCase().replace(/[^a-z0-9]/g, "")
  for (let i = 0; i < 2; i++) s = s.replace(DEVELOPER_SUFFIXES, "")
  return s
}

function normalizeUnit(value: string | null | undefined): string {
  return String(value || "").toUpperCase().replace(/[^A-Z0-9]/g, "")
}

function toIsoDate(raw: string | null | undefined): string | null {
  const s = String(raw || "").trim()
  if (!s) return null
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s)
  if (m) return `${m[1]}-${m[2]}-${m[3]}`
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s) // LR uses MM/DD/YYYY
  if (m) return `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`
  return null
}

function toNumber(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null
  const n = typeof v === "number" ? v : Number.parseFloat(String(v).replace(/[^0-9.\-]/g, ""))
  return Number.isFinite(n) && n > 0 ? n : null
}

/** The buyer's surname = last significant token (handles "Sps ... & ... Ocio", "Jr.", initials). */
export function buyerSurname(buyerName: string | null | undefined): string | null {
  const tokens = nameTokens(buyerName).filter((t) => t.length >= 3)
  return tokens.length ? tokens[tokens.length - 1] : null
}

function scoreCandidate(input: SaleMatchInput, raw: any): LrSaleCandidate | null {
  const reasons: string[] = []
  const buyer = nameTokens(input.buyer_name)
  const client = nameTokens(raw?.clientfamilyname)
  const surname = buyerSurname(input.buyer_name)
  if (!surname || client.length === 0) return null
  if (!client.some((c) => tokensMatch(c, surname))) return null

  // Name (0-45)
  const matchedTokens = buyer.filter((b) => client.some((c) => tokensMatch(b, c))).length
  let nameRatio = matchedTokens / Math.max(1, Math.min(buyer.length, client.length))
  if (matchedTokens <= 1) nameRatio = Math.min(nameRatio, 0.5)
  const nameScore = Math.round(45 * Math.min(1, nameRatio))
  reasons.push(nameRatio >= 1 ? "Buyer name matches" : `Buyer name partly matches (${matchedTokens} part${matchedTokens === 1 ? "" : "s"})`)

  // Unit (0-30)
  let unitScore = 0
  const docUnit = normalizeUnit(input.property_details)
  const lrUnit = normalizeUnit(raw?.unitnum)
  if (docUnit && lrUnit.length >= 3) {
    if (docUnit === lrUnit) {
      unitScore = 30
      reasons.push("Unit matches")
    } else if (docUnit.includes(lrUnit) || (docUnit.length >= 3 && lrUnit.includes(docUnit))) {
      unitScore = 20
      reasons.push("Unit partly matches")
    } else {
      // Same unit number, different tower/project prefix spelling ("ROPA2 1421B" vs "ROP2 1421B")
      const core = (u: string) => u.replace(/^[A-Z]+/, "")
      const docCore = core(docUnit)
      if (docCore.length >= 4 && /\d/.test(docCore) && docCore === core(lrUnit)) {
        unitScore = 20
        reasons.push("Unit number matches")
      }
    }
  }

  // Developer (-20..10)
  let devScore = 0
  const docDev = normalizeDeveloper(input.developer_name)
  const lrDev = normalizeDeveloper(raw?.developer)
  if (docDev && lrDev) {
    if (docDev === lrDev || docDev.includes(lrDev) || lrDev.includes(docDev)) {
      devScore = 10
      reasons.push("Developer matches")
    } else {
      devScore = -20
      reasons.push("Different developer")
    }
  }

  // Amount (0-15): document TCP or labeled broker's share vs LR TCP
  let amountScore = 0
  const lrTcp = toNumber(raw?.tcprice)
  const docAmounts = [input.tcp, input.broker_share].filter((n): n is number => typeof n === "number" && n > 0)
  if (lrTcp && docAmounts.length) {
    const diff = Math.min(...docAmounts.map((a) => Math.abs(a - lrTcp) / lrTcp))
    if (diff <= 0.005) {
      amountScore = 15
      reasons.push("TCP matches")
    } else if (diff <= 0.03) {
      amountScore = 10
      reasons.push("TCP within 3%")
    } else if (diff <= 0.12) {
      amountScore = 5
      reasons.push(`TCP within ${Math.ceil(diff * 100)}%`)
    }
  }

  const score = Math.max(0, Math.min(100, nameScore + unitScore + devScore + amountScore))
  return {
    lr_sales_id: String(raw?.id ?? ""),
    agent_id: raw?.agentid !== undefined && raw?.agentid !== null ? String(raw.agentid) : null,
    agent_name: raw?.name ? String(raw.name).trim() : null,
    client_name: raw?.clientfamilyname ? String(raw.clientfamilyname).trim() : null,
    developer: raw?.developer ? String(raw.developer).trim() : null,
    project: raw?.projectname ? String(raw.projectname).trim() : null,
    unit: raw?.unitnum ? String(raw.unitnum).trim() : null,
    tcp: lrTcp,
    reservation_date: toIsoDate(raw?.reservationdate),
    sale_status: raw?.status ? String(raw.status) : null,
    score,
    reasons,
  }
}

async function searchLrSalesByClient(baseUrl: string, query: string): Promise<any[]> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), LR_TIMEOUT_MS)
  try {
    const params = new URLSearchParams({ clientfamilyname: query })
    const res = await fetch(`${baseUrl}/search-sales-report?${params}`, {
      headers: { Accept: "application/json" },
      cache: "no-store",
      signal: controller.signal,
    })
    if (!res.ok) throw new Error(`LR sales search failed (HTTP ${res.status})`)
    const data = await res.json()
    return Array.isArray(data) ? data : []
  } finally {
    clearTimeout(timer)
  }
}

/** Finds the LR sale (agent + LR sales ID) for a read attachment. Never throws. */
export async function findLrSaleForReading(input: SaleMatchInput, baseUrl = lrApiBaseUrl()): Promise<SaleMatchResult> {
  const surname = buyerSurname(input.buyer_name)
  if (!surname) {
    return { status: "no_buyer", best: null, candidates: [], note: "No buyer name on this document." }
  }
  if (!baseUrl) {
    return { status: "error", best: null, candidates: [], note: "LR sales API is not configured." }
  }

  try {
    // 1) Search by surname. 2) If nothing scores well, retry with the longest other name part.
    const queries = [surname]
    const longestOther = nameTokens(input.buyer_name)
      .filter((t) => t !== surname && t.length >= 4)
      .sort((a, b) => b.length - a.length)[0]
    if (longestOther) queries.push(longestOther)

    const seen = new Map<string, LrSaleCandidate>()
    for (const q of queries) {
      const rows = await searchLrSalesByClient(baseUrl, q)
      for (const raw of rows) {
        if (Number(raw?.deleted) === 1) continue
        const scored = scoreCandidate(input, raw)
        if (scored && scored.lr_sales_id && !seen.has(scored.lr_sales_id)) seen.set(scored.lr_sales_id, scored)
      }
      const top = Math.max(0, ...Array.from(seen.values()).map((c) => c.score))
      if (top >= POSSIBLE_MIN_SCORE) break
    }

    const candidates = Array.from(seen.values())
      .filter((c) => c.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, MAX_CANDIDATES)
    const best = candidates[0] || null
    const second = candidates[1] || null

    if (!best || best.score < POSSIBLE_MIN_SCORE) {
      return {
        status: "not_found",
        best: null,
        candidates,
        note: candidates.length ? "No LR sale matched closely enough." : `No LR sale found for "${input.buyer_name}".`,
      }
    }
    const clearLead = !second || best.score - second.score >= MATCHED_MIN_LEAD
    if (best.score >= MATCHED_MIN_SCORE && clearLead) {
      return { status: "matched", best, candidates, note: best.reasons.join(" · ") }
    }
    return {
      status: "possible",
      best,
      candidates,
      note: clearLead ? "Close match, please confirm." : "Several LR sales look similar, please pick one.",
    }
  } catch (err: any) {
    const timedOut = err?.name === "AbortError"
    return {
      status: "error",
      best: null,
      candidates: [],
      note: timedOut ? "LR sales search timed out." : err?.message || "LR sales search failed.",
    }
  }
}

/** sales_attachment_readings columns for a match result (auto) or a manually chosen candidate. */
export function saleMatchToColumns(result: SaleMatchResult, method: "auto" | "manual" = "auto") {
  const best = result.best
  return {
    sale_match_status: result.status,
    sale_match_method: method,
    sale_match_score: best ? best.score : null,
    sale_match_note: result.note,
    sale_match_candidates: result.candidates,
    sale_matched_at: new Date().toISOString(),
    lr_sales_id: best?.lr_sales_id ?? null,
    lr_agent_id: best?.agent_id ?? null,
    lr_agent_name: best?.agent_name ?? null,
    lr_client_name: best?.client_name ?? null,
    lr_developer: best?.developer ?? null,
    lr_project: best?.project ?? null,
    lr_unit: best?.unit ?? null,
    lr_tcp: best?.tcp ?? null,
    lr_reservation_date: best?.reservation_date ?? null,
    lr_sale_status: best?.sale_status ?? null,
  }
}

/** Columns when a user confirms one candidate by hand. */
export function manualSaleColumns(candidate: LrSaleCandidate, candidates: LrSaleCandidate[]) {
  return saleMatchToColumns(
    { status: "matched", best: candidate, candidates, note: "Confirmed manually." },
    "manual"
  )
}
