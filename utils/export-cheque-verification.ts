import * as XLSX from "xlsx"
import type { CollectorTransaction } from "@/types/collector"

export type ChequeVerificationExportFormat = "csv" | "xlsx"

const WORKFLOW_LABELS: Record<string, string> = {
  invoice_issued: "Draft / Invoice Only",
  cheque_collected: "Cheque Collected",
  deposited: "Deposited — For Check",
  verified: "Verified",
  converted_to_sale: "Converted to Sale",
  returned: "Returned",
}

const CHEQUE_STATUS_LABELS: Record<string, string> = {
  pending: "Pending",
  deposited: "Deposited",
  verified: "Verified",
}

export function getCollectorDisplayName(tx: CollectorTransaction): string {
  return (
    tx.deposited_by_name ||
    tx.cheque_collected_by_name ||
    tx.invoice_collected_by_name ||
    "Unassigned Collector"
  )
}

function formatDateTimeCell(iso: string | null | undefined): string {
  if (!iso) return ""
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return String(iso)
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function num(value: number | null | undefined): number | "" {
  if (value === null || value === undefined || value === ("" as any)) return ""
  const n = Number(value)
  return Number.isFinite(n) ? n : ""
}

const COLUMNS: Array<{
  header: string
  width: number
  money?: boolean
  value: (tx: CollectorTransaction) => string | number
}> = [
  { header: "Uploaded Date", width: 17, value: (tx) => formatDateTimeCell(tx.created_at) },
  { header: "Collector / Uploader", width: 24, value: (tx) => getCollectorDisplayName(tx) },
  { header: "Area", width: 12, value: (tx) => tx.assigned_area || "" },
  { header: "Invoice Date", width: 12, value: (tx) => tx.invoice_date || "" },
  { header: "Developer", width: 36, value: (tx) => tx.developer_name || "" },
  { header: "Developer TIN", width: 16, value: (tx) => tx.developer_tin || "" },
  { header: "Commission Amount", width: 16, money: true, value: (tx) => num(tx.commission_amount) },
  { header: "Voucher #", width: 14, value: (tx) => tx.voucher_number || "" },
  { header: "Cheque #", width: 16, value: (tx) => tx.cheque_number || "" },
  { header: "Cheque Bank", width: 18, value: (tx) => tx.cheque_bank || "" },
  { header: "Cheque Date", width: 12, value: (tx) => tx.cheque_date || "" },
  { header: "Cheque Amount", width: 15, money: true, value: (tx) => num(tx.cheque_amount) },
  { header: "Amount Discrepancy", width: 11, value: (tx) => (tx.amount_discrepancy ? "Yes" : "No") },
  { header: "Deposit Bank", width: 24, value: (tx) => tx.deposit_bank || "" },
  { header: "Deposit Reference #", width: 30, value: (tx) => tx.deposit_reference_no || "" },
  { header: "Deposit Amount", width: 15, money: true, value: (tx) => num(tx.deposit_amount) },
  { header: "Deposit Date", width: 12, value: (tx) => tx.deposit_date || "" },
  { header: "Workflow Status", width: 22, value: (tx) => WORKFLOW_LABELS[tx.workflow_status] || tx.workflow_status || "" },
  { header: "Cheque Status", width: 12, value: (tx) => CHEQUE_STATUS_LABELS[tx.cheque_status] || tx.cheque_status || "" },
  { header: "Sale Linked", width: 10, value: (tx) => (tx.sales_id ? "Yes" : "No") },
  { header: "Invoice Collected By", width: 22, value: (tx) => tx.invoice_collected_by_name || "" },
  { header: "Cheque Collected By", width: 22, value: (tx) => tx.cheque_collected_by_name || "" },
  { header: "Deposited By", width: 22, value: (tx) => tx.deposited_by_name || "" },
  { header: "Verified By", width: 20, value: (tx) => tx.verified_by_name || "" },
  { header: "Verified At", width: 17, value: (tx) => formatDateTimeCell(tx.verified_at) },
  { header: "Invoice Files", width: 9, value: (tx) => tx.invoice_photo_urls?.length || 0 },
  { header: "Cheque Files", width: 9, value: (tx) => tx.cheque_photo_urls?.length || 0 },
  { header: "Deposit Files", width: 9, value: (tx) => tx.deposit_slip_urls?.length || 0 },
  { header: "2307 Files", width: 9, value: (tx) => tx.doc_2307_photo_urls?.length || 0 },
  { header: "Voucher Files", width: 9, value: (tx) => tx.voucher_photo_urls?.length || 0 },
  { header: "AI / Invoice Remarks", width: 50, value: (tx) => tx.invoice_remarks || "" },
  { header: "Accounting Remarks", width: 40, value: (tx) => tx.accounting_remarks || "" },
  { header: "Last Updated", width: 17, value: (tx) => formatDateTimeCell(tx.updated_at) },
]

function downloadBlob(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement("a")
  a.href = url
  a.download = fileName
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/**
 * Export the given (already filtered + sorted) cheque verification rows.
 * Only the rows passed in are written, so the file always matches the on-screen filters.
 */
export function exportChequeVerification(
  rows: CollectorTransaction[],
  format: ChequeVerificationExportFormat,
  fileBaseName: string
): void {
  const header = COLUMNS.map((c) => c.header)
  const body = rows.map((tx) => COLUMNS.map((c) => c.value(tx)))
  const safeBase = fileBaseName.replace(/[^\w\-]+/g, "_")

  if (format === "csv") {
    const ws = XLSX.utils.aoa_to_sheet([header, ...body])
    const csv = XLSX.utils.sheet_to_csv(ws)
    // BOM so Excel opens UTF-8 (₱, ñ, —) correctly
    downloadBlob(new Blob(["﻿" + csv], { type: "text/csv;charset=utf-8" }), `${safeBase}.csv`)
    return
  }

  const sum = (key: "commission_amount" | "cheque_amount" | "deposit_amount") =>
    rows.reduce((acc, tx) => acc + (Number(tx[key]) || 0), 0)
  const totalsRow = COLUMNS.map((c, idx) => {
    if (idx === 0) return `TOTAL (${rows.length} record${rows.length === 1 ? "" : "s"})`
    if (c.header === "Commission Amount") return sum("commission_amount")
    if (c.header === "Cheque Amount") return sum("cheque_amount")
    if (c.header === "Deposit Amount") return sum("deposit_amount")
    return ""
  })

  const ws = XLSX.utils.aoa_to_sheet([header, ...body, [], totalsRow])
  ws["!cols"] = COLUMNS.map((c) => ({ wch: c.width }))
  ws["!autofilter"] = {
    ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: Math.max(body.length, 1), c: COLUMNS.length - 1 } }),
  }

  // Peso amounts as real numbers with 2-decimal formatting
  const lastRow = body.length + 2
  COLUMNS.forEach((c, colIdx) => {
    if (!c.money) return
    for (let r = 1; r <= lastRow; r++) {
      const cell = ws[XLSX.utils.encode_cell({ r, c: colIdx })]
      if (cell && cell.t === "n") cell.z = "#,##0.00"
    }
  })

  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, ws, "Cheque Verification")
  XLSX.writeFile(wb, `${safeBase}.xlsx`)
}
