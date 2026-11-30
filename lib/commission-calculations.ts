export type CalculationType =
  | "nonvat with invoice"
  | "nonvat without invoice"
  | "vat with invoice"
  | "vat deduction"

export type CommissionType = "COMM" | "INCENTIVES" | "COMM & INCENTIVES"

export const CALCULATION_TYPES: { value: CalculationType; label: string }[] = [
  { value: "nonvat with invoice", label: "Non-VAT with Invoice" },
  { value: "nonvat without invoice", label: "Non-VAT without Invoice" },
  { value: "vat with invoice", label: "VAT with Invoice" },
  { value: "vat deduction", label: "VAT Deduction" },
]

export const COMMISSION_TYPES: CommissionType[] = [
  "COMM",
  "INCENTIVES",
  "COMM & INCENTIVES",
]

export const EWT_RATE_OPTIONS = ["0", "5", "10", "15"]

export function generateRateOptions(start = 0, max = 12): string[] {
  const options: string[] = []
  for (let i = start; i <= max * 2; i++) {
    options.push((i * 0.5).toFixed(1))
  }
  return options
}

export const AGENT_RATE_OPTIONS = generateRateOptions(0, 12) // 0.0% to 12.0%
export const DEVELOPER_RATE_OPTIONS = generateRateOptions(1, 12) // 0.5% to 12.0%

export function getDefaultEwtRate(calcType: string): string {
  switch (calcType) {
    case "nonvat with invoice":
      return "5"
    case "vat with invoice":
      return "10"
    case "nonvat without invoice":
    case "vat deduction":
    default:
      return "0"
  }
}

export function parseNumericInput(val: string | number | null | undefined): number {
  if (val === null || val === undefined || val === "") return 0
  const num = Number.parseFloat(String(val).replace(/,/g, ""))
  return Number.isFinite(num) ? num : 0
}

export function formatCurrencyInput(value: string): string {
  const cleanValue = value.replace(/[^\d.]/g, "")
  const parts = cleanValue.split(".")
  if (parts.length > 2) {
    return `${parts[0]}.${parts.slice(1).join("")}`
  }
  if (parts[0]) {
    parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ",")
  }
  return parts.length > 1 ? `${parts[0]}.${parts[1].slice(0, 2)}` : parts[0]
}

export function formatPeso(amount: number | string | null | undefined): string {
  const num = parseNumericInput(amount)
  return new Intl.NumberFormat("en-PH", {
    style: "currency",
    currency: "PHP",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(num)
}

export interface CommissionCalcInput {
  comm: string | number
  calculation_type: string
  agents_rate: string | number
  developers_rate: string | number
  agent_ewt_rate: string | number
  um_calculation_type: string
  um_rate: string | number
  um_developers_rate: string | number
  um_ewt_rate: string | number
  tl_calculation_type: string
  tl_rate: string | number
  tl_developers_rate: string | number
  tl_ewt_rate: string | number
}

export interface CommissionCalcResult {
  net_of_vat: string
  agent_amount: string
  agent_vat: string
  agent_ewt: string
  agent_net_comm: string
  um_amount: string
  um_vat: string
  um_ewt: string
  um_net_comm: string
  tl_amount: string
  tl_vat: string
  tl_ewt: string
  tl_net_comm: string
}

/**
 * Exact commission calculation logic matching CommissionGenerationModal.
 */
export function calculateCommissionBreakdown(input: CommissionCalcInput): CommissionCalcResult {
  const calcType = input.calculation_type || "nonvat with invoice"
  const comm = parseNumericInput(input.comm)
  const agentsRate = parseNumericInput(input.agents_rate)
  const developersRate = parseNumericInput(input.developers_rate) || 5
  const agentEwtRatePct = parseNumericInput(input.agent_ewt_rate ?? getDefaultEwtRate(calcType))

  let netOfVat = ""
  let agentAmount = ""
  let agentVat = ""
  let agentEwt = ""
  let agentNetComm = ""

  // Net of VAT is computed whenever calcType is nonvat with invoice
  if (calcType === "nonvat with invoice" && comm > 0) {
    netOfVat = String(comm / 1.02)
  }

  // Agent calculation
  if (comm > 0 && agentsRate > 0 && developersRate > 0) {
    if (calcType === "vat deduction") {
      agentAmount = String((comm * agentsRate) / developersRate)
      agentNetComm = String(Number(agentAmount) / 1.12)
      agentVat = String(Number(agentNetComm) * 0.12)
      agentEwt = ""
    } else if (calcType === "nonvat with invoice") {
      agentAmount = netOfVat ? String((Number(netOfVat) * agentsRate) / developersRate) : ""
      const ewtRate = agentEwtRatePct / 100
      agentEwt = agentAmount ? String(Number(agentAmount) * ewtRate) : ""
      agentNetComm = agentAmount
        ? String(Number(agentAmount) - (agentEwt ? Number(agentEwt) : 0))
        : ""
      agentVat = ""
    } else if (calcType === "nonvat without invoice") {
      agentAmount = ""
      agentVat = ""
      agentEwt = ""
      agentNetComm = String((comm * agentsRate) / developersRate)
    } else if (calcType === "vat with invoice") {
      agentVat = ""
      agentAmount = String((comm * agentsRate) / developersRate)
      agentNetComm = agentAmount
      agentEwt = String((Number(agentNetComm) / 1.02) * 0.10)
    }
  }

  // Shared helper for UM / TL calculation
  const calcOverride = (
    overrideCalcType: string,
    rateRaw: string | number,
    devRateRaw: string | number,
    ewtRateRaw: string | number,
  ) => {
    const rate = parseNumericInput(rateRaw)
    const devRate = parseNumericInput(devRateRaw) || 5
    if (comm <= 0 || rate <= 0 || devRate <= 0 || !overrideCalcType) {
      return { amount: "", vat: "", ewt: "", netComm: "" }
    }

    let amount = ""
    if (
      calcType === "nonvat without invoice" ||
      calcType === "vat deduction" ||
      overrideCalcType === "vat with invoice"
    ) {
      amount = String((comm * rate) / devRate)
    } else if (overrideCalcType === "nonvat with invoice") {
      const base = netOfVat ? Number(netOfVat) : comm / 1.02
      amount = String((base * rate) / devRate)
    } else {
      amount = String((comm * rate) / devRate)
    }

    let vat = ""
    let ewt = ""
    let netComm = ""

    if (overrideCalcType === "nonvat with invoice") {
      const ewtRate = parseNumericInput(ewtRateRaw ?? "5") / 100
      ewt = amount ? String(Number(amount) * ewtRate) : ""
      netComm = amount ? String(Number(amount) - (ewt ? Number(ewt) : 0)) : ""
      vat = ""
    } else if (overrideCalcType === "vat with invoice") {
      vat = ""
      netComm = amount
      ewt = netComm ? String((Number(netComm) / 1.02) * 0.10) : ""
    } else if (overrideCalcType === "vat deduction") {
      netComm = amount ? String(Number(amount) / 1.12) : ""
      vat = netComm ? String(Number(netComm) * 0.12) : ""
      ewt = ""
    } else {
      vat = ""
      ewt = ""
      netComm = amount
    }

    return { amount, vat, ewt, netComm }
  }

  const um = calcOverride(
    input.um_calculation_type,
    input.um_rate,
    input.um_developers_rate,
    input.um_ewt_rate,
  )

  const tl = calcOverride(
    input.tl_calculation_type,
    input.tl_rate,
    input.tl_developers_rate,
    input.tl_ewt_rate,
  )

  return {
    net_of_vat: netOfVat,
    agent_amount: agentAmount,
    agent_vat: agentVat,
    agent_ewt: agentEwt,
    agent_net_comm: agentNetComm,
    um_amount: um.amount,
    um_vat: um.vat,
    um_ewt: um.ewt,
    um_net_comm: um.netComm,
    tl_amount: tl.amount,
    tl_vat: tl.vat,
    tl_ewt: tl.ewt,
    tl_net_comm: tl.netComm,
  }
}
