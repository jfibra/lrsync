"use client"

import { unzip, type Unzipped } from "fflate"
import { PDFDocument } from "pdf-lib"
import { supabase } from "@/lib/supabase/client"
import { compressImageFile, loadPdfJs } from "@/lib/image-compress"
import { formatS3Url } from "@/utils/s3-url"
import type { AnalyzeAttachmentResponse, AttachmentReading } from "@/lib/attachment-reading"
import type { SaleMatchResponse } from "@/lib/attachment-sale-match"

export { readingToColumns } from "@/lib/attachment-reading"

// ---------------------------------------------------------------------------
// Attachments Reader client helpers
//  1. expandReaderSelection: accepts images / PDFs / ZIPs and unzips ZIPs (nested once)
//  2. prepareReaderFile:     reduces file size (JPEG for images, rasterized+JPEG PDF when
//                             that is meaningfully smaller) and builds the AI page images
//  3. uploadReaderFile:      presigned S3 upload (lrsync/attachment_reader/YYYY/MM/DD)
//  4. readAttachmentWithAi:  calls /api/analyze-attachment for the per-file summary
// ---------------------------------------------------------------------------

export const IMAGE_MAX_WIDTH = 1800
export const IMAGE_QUALITY = 0.8
const PDF_RASTER_MAX_WIDTH = 1400
const PDF_RASTER_QUALITY = 0.7
const PDF_RASTER_MIN_BYTES = 400 * 1024 // PDFs smaller than this are already light: keep as-is
const PDF_RASTER_MAX_PAGES = 60 // above this, keep the original (too slow to rebuild in-browser)
const PDF_KEEP_RATIO = 0.8 // use the rebuilt PDF only when it is at most 80% of the original
const AI_MAX_PAGES = 4
const AI_MAX_BASE64_CHARS = 3_200_000 // stay well under Vercel's 4.5 MB request body limit
const PDF_TEXT_MAX_CHARS = 12_000
export const MAX_SOURCE_FILE_BYTES = 60 * 1024 * 1024
export const MAX_ZIP_BYTES = 500 * 1024 * 1024

const IMAGE_EXT_MIME: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  bmp: "image/bmp",
  heic: "image/heic",
  heif: "image/heif",
}

export type ReaderFileKind = "image" | "pdf"

export interface ReaderSourceFile {
  file: File
  sourceZip: string | null
  /**
   * Folder the file came from, relative to what the user picked (e.g. "Old Received 2020/Deca").
   * Known only for folder uploads / dropped folders and for folders inside ZIPs (shown as
   * "batch.zip/OCT"). Browsers never reveal the full path on the computer.
   */
  sourceFolder: string | null
}

/** A picked file plus the folder it was in, when the browser tells us. */
export interface ReaderPick {
  file: File
  folder: string | null
}

const MAX_FOLDER_CHARS = 500

export interface PreparedReaderFile {
  uploadBlob: Blob
  uploadMime: string
  uploadFileName: string
  fileKind: ReaderFileKind
  originalSize: number
  storedSize: number
  pageCount: number
  aiImages: string[]
  pdfText: string | null
}

function extOf(name: string): string {
  const m = /\.([^./\\]+)$/.exec(name)
  return m ? m[1].toLowerCase() : ""
}

function baseNameOf(path: string): string {
  return path.split(/[\\/]/).pop() || path
}

/** "A/B/file.png" -> "A/B"; "file.png" -> null */
function folderOfPath(path: string | null | undefined): string | null {
  if (!path) return null
  const parts = path.split(/[\\/]/).filter(Boolean)
  parts.pop()
  return parts.length > 0 ? parts.join("/") : null
}

function joinFolders(...parts: (string | null | undefined)[]): string | null {
  const joined = parts
    .filter((p): p is string => Boolean(p && p.trim()))
    .map((p) => p.replace(/^[\\/]+|[\\/]+$/g, ""))
    .filter(Boolean)
    .join("/")
  return joined ? joined.slice(0, MAX_FOLDER_CHARS) : null
}

/** OS clutter that sits in folders (never worth reporting as "skipped"). */
function isJunkFile(name: string): boolean {
  const base = baseNameOf(name)
  return !base || base.startsWith(".") || /^(thumbs\.db|desktop\.ini|ehthumbs\.db)$/i.test(base)
}

export function isZipFile(file: File): boolean {
  return (
    extOf(file.name) === "zip" ||
    file.type === "application/zip" ||
    file.type === "application/x-zip-compressed"
  )
}

export function detectReaderKind(file: File): ReaderFileKind | null {
  const ext = extOf(file.name)
  if (file.type === "application/pdf" || ext === "pdf") return "pdf"
  if (file.type.startsWith("image/") || ext in IMAGE_EXT_MIME) return "image"
  return null
}

function unzipAsync(data: Uint8Array): Promise<Unzipped> {
  return new Promise((resolve, reject) => {
    unzip(
      data,
      {
        // Skip folders, macOS metadata and hidden files before inflating them
        filter: (f) => {
          const name = f.name
          if (name.endsWith("/")) return false
          if (name.startsWith("__MACOSX/") || name.includes("/__MACOSX/")) return false
          const base = baseNameOf(name)
          if (!base || base.startsWith(".")) return false
          const ext = extOf(base)
          return ext === "pdf" || ext === "zip" || ext in IMAGE_EXT_MIME
        },
      },
      (err, result) => (err ? reject(err) : resolve(result))
    )
  })
}

/**
 * Turns the user's selection into a flat list of readable files.
 * ZIPs are unzipped (one nested ZIP level is supported); unsupported files are reported in `skipped`.
 * Plain Files from a folder picker carry their folder in `webkitRelativePath`.
 */
export async function expandReaderSelection(
  input: (File | ReaderPick)[],
  parentZip: string | null = null,
  depth = 0
): Promise<{ files: ReaderSourceFile[]; skipped: string[] }> {
  const files: ReaderSourceFile[] = []
  const skipped: string[] = []

  for (const item of input) {
    const pick: ReaderPick =
      item instanceof File ? { file: item, folder: folderOfPath(item.webkitRelativePath) } : item
    const { file } = pick
    if (isJunkFile(file.name)) continue
    if (isZipFile(file)) {
      if (depth >= 2) {
        skipped.push(`${file.name} (ZIP nested too deep)`)
        continue
      }
      if (file.size > MAX_ZIP_BYTES) {
        skipped.push(`${file.name} (ZIP larger than ${Math.round(MAX_ZIP_BYTES / 1024 / 1024)} MB)`)
        continue
      }
      try {
        const entries = await unzipAsync(new Uint8Array(await file.arrayBuffer()))
        const zipLabel = parentZip ? `${parentZip} › ${file.name}` : file.name
        const extracted: ReaderPick[] = Object.entries(entries)
          .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }))
          .map(([path, bytes]) => {
            const base = baseNameOf(path)
            const ext = extOf(base)
            const type = ext === "pdf" ? "application/pdf" : ext === "zip" ? "application/zip" : IMAGE_EXT_MIME[ext] || ""
            // Folder inside the ZIP, after the folder the ZIP itself was in: "Batch 3/batch.zip/OCT"
            return {
              file: new File([bytes as BlobPart], base, { type }),
              folder: joinFolders(pick.folder, file.name, folderOfPath(path)),
            }
          })
        if (extracted.length === 0) {
          skipped.push(`${file.name} (no images or PDFs inside)`)
          continue
        }
        const nested = await expandReaderSelection(extracted, zipLabel, depth + 1)
        files.push(...nested.files)
        skipped.push(...nested.skipped)
      } catch (err) {
        console.error("Unzip failed:", err)
        skipped.push(`${file.name} (could not open ZIP)`)
      }
      continue
    }

    const kind = detectReaderKind(file)
    if (!kind) {
      skipped.push(`${file.name} (not an image or PDF)`)
      continue
    }
    if (file.size > MAX_SOURCE_FILE_BYTES) {
      skipped.push(`${file.name} (larger than ${Math.round(MAX_SOURCE_FILE_BYTES / 1024 / 1024)} MB)`)
      continue
    }
    files.push({ file, sourceZip: parentZip, sourceFolder: pick.folder ? pick.folder.slice(0, MAX_FOLDER_CHARS) : null })
  }

  return { files, skipped }
}

type FsEntry = {
  isFile: boolean
  isDirectory: boolean
  name: string
  fullPath: string
  file?: (ok: (f: File) => void, fail: (e: unknown) => void) => void
  createReader?: () => { readEntries: (ok: (e: FsEntry[]) => void, fail: (e: unknown) => void) => void }
}

async function walkEntry(entry: FsEntry, out: ReaderPick[]): Promise<void> {
  if (entry.isFile && entry.file) {
    const file = await new Promise<File>((resolve, reject) => entry.file!(resolve, reject))
    out.push({ file, folder: folderOfPath(entry.fullPath) })
    return
  }
  if (entry.isDirectory && entry.createReader) {
    const reader = entry.createReader()
    // readEntries returns the folder in chunks (about 100 at a time) until it returns none
    for (;;) {
      const batch = await new Promise<FsEntry[]>((resolve, reject) => reader.readEntries(resolve, reject))
      if (batch.length === 0) break
      for (const child of batch) await walkEntry(child, out)
    }
  }
}

/**
 * Collects dropped files, opening any dropped folders (with their sub-folders) and keeping each
 * file's folder path. Call it synchronously inside the drop handler.
 */
export function collectDroppedFiles(dataTransfer: DataTransfer): Promise<ReaderPick[]> {
  const entries: FsEntry[] = []
  const items = dataTransfer.items
  if (items && items.length > 0 && typeof (items[0] as any).webkitGetAsEntry === "function") {
    // Entries must be taken now: the drop data is cleared once the event handler returns
    for (let i = 0; i < items.length; i++) {
      if (items[i].kind !== "file") continue
      const entry = (items[i] as any).webkitGetAsEntry() as FsEntry | null
      if (entry) entries.push(entry)
    }
  }
  const plainFiles = Array.from(dataTransfer.files || [])
  if (entries.length === 0) return Promise.resolve(plainFiles.map((file) => ({ file, folder: null })))
  return (async () => {
    const out: ReaderPick[] = []
    for (const entry of entries) await walkEntry(entry, out)
    return out
  })()
}

export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = String(reader.result || "")
      resolve(result.includes(",") ? result.split(",")[1] : result)
    }
    reader.onerror = () => reject(new Error("Failed to read file"))
    reader.readAsDataURL(blob)
  })
}

function canvasToJpeg(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("JPEG export failed"))), "image/jpeg", quality)
  })
}

function capAiImages(images: string[]): string[] {
  const out: string[] = []
  let total = 0
  for (const img of images) {
    if (out.length > 0 && total + img.length > AI_MAX_BASE64_CHARS) break
    out.push(img)
    total += img.length
  }
  return out
}

async function renderPdfPage(page: any, maxWidth: number, quality: number) {
  const base = page.getViewport({ scale: 1 })
  const scale = Math.max(1, Math.min(2.5, maxWidth / Math.max(1, base.width)))
  const viewport = page.getViewport({ scale })
  const canvas = document.createElement("canvas")
  canvas.width = Math.max(1, Math.round(viewport.width))
  canvas.height = Math.max(1, Math.round(viewport.height))
  const ctx = canvas.getContext("2d")
  if (!ctx) throw new Error("Canvas 2D context unavailable")
  ctx.fillStyle = "#ffffff"
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  await page.render({ canvasContext: ctx, viewport }).promise
  const jpeg = await canvasToJpeg(canvas, quality)
  canvas.width = 0
  canvas.height = 0
  page.cleanup?.()
  return { jpeg, widthPt: base.width as number, heightPt: base.height as number }
}

async function extractPdfText(pdf: any, maxPages: number): Promise<string | null> {
  let text = ""
  const pages = Math.min(pdf.numPages, maxPages)
  for (let i = 1; i <= pages && text.length < PDF_TEXT_MAX_CHARS; i++) {
    try {
      const page = await pdf.getPage(i)
      const content = await page.getTextContent()
      const pageText = (content.items || [])
        .map((it: any) => (typeof it.str === "string" ? it.str : ""))
        .join(" ")
        .replace(/\s+/g, " ")
        .trim()
      if (pageText) text += `${text ? "\n\n" : ""}[Page ${i}] ${pageText}`
    } catch {
      // ignore unreadable text layers
    }
  }
  const trimmed = text.slice(0, PDF_TEXT_MAX_CHARS).trim()
  return trimmed.length >= 20 ? trimmed : null
}

/** Renders the first pages of a PDF (plus its text layer) for the AI reader. */
export async function buildPdfAiInput(pdfBlob: Blob): Promise<{ images: string[]; text: string | null; pageCount: number }> {
  const pdfjsLib = await loadPdfJs()
  const pdf = await pdfjsLib.getDocument({ data: await pdfBlob.arrayBuffer() }).promise
  try {
    const images: string[] = []
    for (let i = 1; i <= Math.min(pdf.numPages, AI_MAX_PAGES); i++) {
      const rendered = await renderPdfPage(await pdf.getPage(i), PDF_RASTER_MAX_WIDTH, PDF_RASTER_QUALITY)
      images.push(await blobToBase64(rendered.jpeg))
    }
    return { images: capAiImages(images), text: await extractPdfText(pdf, 6), pageCount: pdf.numPages }
  } finally {
    pdf.destroy?.()
  }
}

async function preparePdf(file: File): Promise<PreparedReaderFile> {
  const pdfjsLib = await loadPdfJs()
  const pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer() }).promise
  try {
    const pageCount: number = pdf.numPages
    const text = await extractPdfText(pdf, 6)
    const aiImages: string[] = []

    const shouldRasterize = file.size >= PDF_RASTER_MIN_BYTES && pageCount <= PDF_RASTER_MAX_PAGES
    let uploadBlob: Blob = file

    if (shouldRasterize) {
      // Rebuild the PDF from JPEG page renders (same page sizes). Scanned PDFs shrink a lot.
      const out = await PDFDocument.create()
      for (let i = 1; i <= pageCount; i++) {
        const rendered = await renderPdfPage(await pdf.getPage(i), PDF_RASTER_MAX_WIDTH, PDF_RASTER_QUALITY)
        const bytes = new Uint8Array(await rendered.jpeg.arrayBuffer())
        const img = await out.embedJpg(bytes)
        const page = out.addPage([rendered.widthPt, rendered.heightPt])
        page.drawImage(img, { x: 0, y: 0, width: rendered.widthPt, height: rendered.heightPt })
        if (i <= AI_MAX_PAGES) aiImages.push(await blobToBase64(rendered.jpeg))
      }
      const rebuilt = new Blob([new Uint8Array(await out.save({ useObjectStreams: true }))], {
        type: "application/pdf",
      })
      if (rebuilt.size <= file.size * PDF_KEEP_RATIO) uploadBlob = rebuilt
    } else {
      for (let i = 1; i <= Math.min(pageCount, AI_MAX_PAGES); i++) {
        const rendered = await renderPdfPage(await pdf.getPage(i), PDF_RASTER_MAX_WIDTH, PDF_RASTER_QUALITY)
        aiImages.push(await blobToBase64(rendered.jpeg))
      }
    }

    return {
      uploadBlob,
      uploadMime: "application/pdf",
      uploadFileName: file.name.toLowerCase().endsWith(".pdf") ? file.name : `${file.name}.pdf`,
      fileKind: "pdf",
      originalSize: file.size,
      storedSize: uploadBlob.size,
      pageCount,
      aiImages: capAiImages(aiImages),
      pdfText: text,
    }
  } finally {
    pdf.destroy?.()
  }
}

async function prepareImage(file: File): Promise<PreparedReaderFile> {
  let compressed
  try {
    compressed = await compressImageFile(file, IMAGE_MAX_WIDTH, IMAGE_QUALITY)
  } catch {
    const ext = extOf(file.name)
    throw new Error(
      ext === "heic" || ext === "heif"
        ? "HEIC photos can't be read in this browser. Convert to JPG and upload again."
        : "This image could not be opened."
    )
  }
  if (compressed.previewUrl) URL.revokeObjectURL(compressed.previewUrl)

  // Keep the original only if it is already a JPEG and smaller than the re-encode
  const keepOriginal = file.type === "image/jpeg" && file.size <= compressed.blob.size
  const uploadBlob = keepOriginal ? file : compressed.blob
  const baseName = file.name.replace(/\.[^.]+$/, "")

  return {
    uploadBlob,
    uploadMime: "image/jpeg",
    uploadFileName: `${baseName}.jpg`,
    fileKind: "image",
    originalSize: file.size,
    storedSize: uploadBlob.size,
    pageCount: 1,
    aiImages: [compressed.base64],
    pdfText: null,
  }
}

/** Reduces the file for storage and prepares what the AI needs to read it. */
export async function prepareReaderFile(file: File): Promise<PreparedReaderFile> {
  const kind = detectReaderKind(file)
  if (kind === "pdf") return preparePdf(file)
  if (kind === "image") return prepareImage(file)
  throw new Error("Unsupported file type")
}

/** Rebuilds the AI input from an already-stored attachment (used by Re-read). */
export async function buildAiInputFromStoredFile(
  fileUrl: string,
  fileKind: ReaderFileKind,
  fileName: string
): Promise<{ images: string[]; text: string | null; pageCount: number }> {
  const res = await fetch(formatS3Url(fileUrl), { cache: "no-store" })
  if (!res.ok) throw new Error(`Could not download the stored file (HTTP ${res.status})`)
  const blob = await res.blob()
  if (fileKind === "pdf") return buildPdfAiInput(blob)
  const compressed = await compressImageFile(
    new File([blob], fileName, { type: blob.type || "image/jpeg" }),
    IMAGE_MAX_WIDTH,
    IMAGE_QUALITY
  )
  if (compressed.previewUrl) URL.revokeObjectURL(compressed.previewUrl)
  return { images: [compressed.base64], text: null, pageCount: 1 }
}

export async function uploadReaderFile(
  prepared: PreparedReaderFile,
  category: "attachment-reader" | "old-received" | "old-release" = "attachment-reader"
): Promise<string> {
  const presignedRes = await fetch("/api/get-s3-upload-url", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      fileName: prepared.uploadFileName,
      fileType: prepared.uploadMime,
      category,
    }),
  })
  if (!presignedRes.ok) throw new Error("Could not authorize the upload")
  const { uploadUrl, publicUrl } = await presignedRes.json()
  const putRes = await fetch(uploadUrl, {
    method: "PUT",
    headers: { "Content-Type": prepared.uploadMime },
    body: prepared.uploadBlob,
  })
  if (!putRes.ok) throw new Error(`Upload failed (HTTP ${putRes.status})`)
  return formatS3Url(publicUrl)
}

export class AttachmentReadError extends Error {
  /** true when the server already stored this failure on the record */
  savedByServer: boolean
  constructor(message: string, savedByServer: boolean) {
    super(message)
    this.savedByServer = savedByServer
  }
}

/**
 * Reads one attachment with AI. Pass `recordId` so the server saves the result itself
 * (the reading is stored even if this tab closes mid-request).
 */
export async function readAttachmentWithAi(input: {
  recordId?: string
  fileName: string
  fileKind: ReaderFileKind
  pageCount: number
  images: string[]
  pdfText: string | null
}): Promise<{ reading: AttachmentReading; model: string | null; saved: boolean }> {
  if (input.images.length === 0) throw new AttachmentReadError("Nothing readable in this file", false)
  const {
    data: { session },
  } = await supabase.auth.getSession()
  const res = await fetch("/api/analyze-attachment", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {}),
    },
    body: JSON.stringify({
      recordId: input.recordId,
      fileName: input.fileName,
      fileKind: input.fileKind,
      pageCount: Math.max(1, input.pageCount),
      images: input.images,
      pdfText: input.pdfText,
    }),
  })
  const data = (await res.json().catch(() => null)) as AnalyzeAttachmentResponse | null
  if (!res.ok || !data?.ok || !data.reading) {
    throw new AttachmentReadError(data?.error || `AI reading failed (HTTP ${res.status})`, Boolean(data?.saved))
  }
  return { reading: data.reading, model: data.model || null, saved: Boolean(data.saved) }
}

/** Links a saved reading to an agent's LR sale (server matches + saves). Never throws. */
export async function matchSaleForRecord(recordId: string, force = false): Promise<SaleMatchResponse> {
  try {
    const {
      data: { session },
    } = await supabase.auth.getSession()
    const res = await fetch("/api/attachment-sale-match", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {}),
      },
      body: JSON.stringify({ recordId, force }),
    })
    const data = (await res.json().catch(() => null)) as SaleMatchResponse | null
    return data || { ok: false, error: `Sale match failed (HTTP ${res.status})` }
  } catch (err: any) {
    return { ok: false, error: err?.message || "Sale match failed" }
  }
}

export function formatBytes(bytes: number | null | undefined): string {
  if (!bytes || bytes <= 0) return "—"
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / 1024 / 1024).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`
}

/**
 * Identifies a file in the upload list, so adding the same folder twice does not upload its files
 * twice. (Not lastModified: files unzipped in the browser get a new one each time.)
 */
export function readerSourceKey(source: ReaderSourceFile): string {
  return [source.sourceFolder ?? "", source.sourceZip ?? "", source.file.name, source.file.size].join("|")
}

/**
 * Removes files that are already in the upload list (`queued`) or repeated within this selection.
 * Does not change `queued`.
 */
export function dropQueuedDuplicates(
  files: ReaderSourceFile[],
  queued: ReadonlySet<string>
): { fresh: ReaderSourceFile[]; duplicates: number } {
  const seen = new Set<string>()
  const fresh: ReaderSourceFile[] = []
  for (const source of files) {
    const key = readerSourceKey(source)
    if (queued.has(key) || seen.has(key)) continue
    seen.add(key)
    fresh.push(source)
  }
  return { fresh, duplicates: files.length - fresh.length }
}

/** Short label for a long folder path: keeps the last two folders ("…/2020/OCT"). */
export function shortFolderLabel(path: string, maxChars = 36): string {
  if (path.length <= maxChars) return path
  const parts = path.split("/").filter(Boolean)
  const tail = parts.slice(-2).join("/")
  return `…/${tail.length > maxChars ? tail.slice(-maxChars) : tail}`
}
