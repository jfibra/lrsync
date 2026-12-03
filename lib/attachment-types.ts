/**
 * Shared attachment type definitions & helpers supporting
 * Images, PDFs, Excel (.xlsx, .xls), and CSV (.csv) across LRSync.
 */

export const ATTACHMENT_ACCEPT =
  "image/*,application/pdf,.xls,.xlsx,.csv,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv"

export const ATTACHMENT_ACCEPT_SHORT = "image/*,.pdf,.xls,.xlsx,.csv"

export const SPREADSHEET_MIME_TYPES = new Set([
  "text/csv",
  "application/csv",
  "text/comma-separated-values",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/msexcel",
  "application/x-msexcel",
  "application/x-excel",
])

export const SPREADSHEET_EXTENSIONS_RE = /\.(xlsx|xls|csv)(\?.*)?$/i
export const PDF_EXTENSION_RE = /\.pdf(\?.*)?$/i
export const IMAGE_EXTENSION_RE = /\.(jpg|jpeg|png|gif|webp|bmp|avif|svg|heic|heif)(\?.*)?$/i

export function isSpreadsheetFile(fileOrName: File | string | null | undefined): boolean {
  if (!fileOrName) return false
  if (typeof fileOrName === "string") {
    return SPREADSHEET_EXTENSIONS_RE.test(fileOrName.trim())
  }
  const type = (fileOrName.type || "").toLowerCase()
  return SPREADSHEET_MIME_TYPES.has(type) || SPREADSHEET_EXTENSIONS_RE.test(fileOrName.name || "")
}

export function isPdfFile(fileOrName: File | string | null | undefined): boolean {
  if (!fileOrName) return false
  if (typeof fileOrName === "string") {
    return PDF_EXTENSION_RE.test(fileOrName.trim())
  }
  return (
    (fileOrName.type || "").toLowerCase() === "application/pdf" ||
    PDF_EXTENSION_RE.test(fileOrName.name || "")
  )
}

export function isImageFile(fileOrName: File | string | null | undefined): boolean {
  if (!fileOrName) return false
  if (typeof fileOrName === "string") {
    return IMAGE_EXTENSION_RE.test(fileOrName.trim())
  }
  return (
    (fileOrName.type || "").toLowerCase().startsWith("image/") ||
    IMAGE_EXTENSION_RE.test(fileOrName.name || "")
  )
}

export function isSupportedAttachmentFile(file: File | null | undefined): boolean {
  if (!file) return false
  return isImageFile(file) || isPdfFile(file) || isSpreadsheetFile(file)
}

export function getAttachmentKind(
  urlOrName: string | null | undefined
): "image" | "pdf" | "spreadsheet" | "other" {
  if (!urlOrName) return "other"
  if (isImageFile(urlOrName)) return "image"
  if (isPdfFile(urlOrName)) return "pdf"
  if (isSpreadsheetFile(urlOrName)) return "spreadsheet"
  return "other"
}
