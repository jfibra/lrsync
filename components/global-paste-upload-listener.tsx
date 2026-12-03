"use client"

import { useEffect, useRef } from "react"
import { toast } from "sonner"
import { isSupportedAttachmentFile } from "@/lib/attachment-types"

function formatPasteTimestamp(): string {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function extensionFromMime(mime: string): string {
  const m = (mime || "").toLowerCase()
  if (m === "image/png") return "png"
  if (m === "image/jpeg" || m === "image/jpg") return "jpg"
  if (m === "image/webp") return "webp"
  if (m === "image/gif") return "gif"
  if (m === "application/pdf") return "pdf"
  if (m === "text/csv" || m === "application/csv") return "csv"
  if (m.includes("spreadsheetml")) return "xlsx"
  if (m.includes("ms-excel") || m.includes("excel")) return "xls"
  return "bin"
}

function normalizePastedFile(rawFile: File, index: number): File {
  const existingName = (rawFile.name || "").trim()
  // Give generic browser screenshot names (like "image.png" or empty) a unique timestamped name
  const isGenericName =
    !existingName ||
    /^image\.(png|jpe?g|webp|gif)$/i.test(existingName) ||
    /^blob$/i.test(existingName)

  if (!isGenericName) return rawFile

  const ext = extensionFromMime(rawFile.type)
  const suffix = index > 0 ? `-${index + 1}` : ""
  const fileName = `pasted-${formatPasteTimestamp()}${suffix}.${ext}`
  return new File([rawFile], fileName, {
    type: rawFile.type || "application/octet-stream",
    lastModified: Date.now(),
  })
}

function isUsableFileInput(input: HTMLInputElement): boolean {
  if (input.disabled) return false
  // Many shadcn/Tailwind upload inputs are `className="hidden"` triggered by a button/label,
  // so check whether the input's nearest container/dialog is actually visible in the DOM.
  let el: HTMLElement | null = input.parentElement
  while (el && el !== document.body) {
    const style = window.getComputedStyle(el)
    if (style.display === "none" || style.visibility === "hidden") {
      return false
    }
    el = el.parentElement
  }
  return true
}

function doesInputAcceptFile(input: HTMLInputElement, file: File): boolean {
  const accept = (input.getAttribute("accept") || "").trim().toLowerCase()
  if (!accept) return true

  const tokens = accept.split(",").map((t) => t.trim()).filter(Boolean)
  const mime = (file.type || "").toLowerCase()
  const name = (file.name || "").toLowerCase()

  return tokens.some((token) => {
    if (token === "*/*") return true
    if (token.endsWith("/*")) {
      const prefix = token.slice(0, -1)
      return mime.startsWith(prefix)
    }
    if (token.startsWith(".")) {
      return name.endsWith(token)
    }
    return mime === token
  })
}

function findTargetFileInput(
  lastInteractedEl: HTMLElement | null,
  pastedFiles: File[]
): HTMLInputElement | null {
  const sampleFile = pastedFiles[0]

  // 1. Check if the topmost open modal/dialog has a file input
  const openDialogs = Array.from(
    document.querySelectorAll<HTMLElement>('[role="dialog"][data-state="open"], [role="dialog"]')
  ).filter((d) => {
    const st = window.getComputedStyle(d)
    return st.display !== "none" && st.visibility !== "hidden"
  })

  const scopeRoot: ParentNode =
    openDialogs.length > 0 ? openDialogs[openDialogs.length - 1] : document

  // 2. If user recently clicked/hovered inside a specific upload slot within scopeRoot, prefer that input
  if (lastInteractedEl && scopeRoot.contains(lastInteractedEl)) {
    let cursor: HTMLElement | null = lastInteractedEl
    for (let depth = 0; depth < 6 && cursor && cursor !== (scopeRoot as unknown as HTMLElement); depth++) {
      const slotInputs = Array.from(
        cursor.querySelectorAll<HTMLInputElement>('input[type="file"]')
      ).filter((inp) => isUsableFileInput(inp) && doesInputAcceptFile(inp, sampleFile))
      if (slotInputs.length === 1) {
        return slotInputs[0]
      }
      cursor = cursor.parentElement
    }
  }

  // 3. Otherwise pick the first usable, compatible file input inside the active scope
  const candidates = Array.from(
    scopeRoot.querySelectorAll<HTMLInputElement>('input[type="file"]')
  ).filter((inp) => isUsableFileInput(inp) && doesInputAcceptFile(inp, sampleFile))

  if (candidates.length === 0) return null

  // Prefer general attachment inputs over signature-only inputs when multiple exist
  const nonSignature = candidates.find(
    (inp) => (inp.getAttribute("accept") || "").toLowerCase() !== "image/*"
  )
  return nonSignature || candidates[0]
}

function assignFilesAndTriggerChange(input: HTMLInputElement, files: File[]) {
  const dt = new DataTransfer()
  const filesToAssign = input.multiple ? files : files.slice(0, 1)
  for (const f of filesToAssign) {
    dt.items.add(f)
  }

  // Use native setter so React's synthetic onChange reliably detects the new FileList
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "files")
  if (descriptor?.set) {
    descriptor.set.call(input, dt.files)
  } else {
    input.files = dt.files
  }

  input.dispatchEvent(new Event("change", { bubbles: true }))
}

export function GlobalPasteUploadListener() {
  const lastInteractedRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    const handlePointerDown = (e: MouseEvent) => {
      if (e.target instanceof HTMLElement) {
        lastInteractedRef.current = e.target
      }
    }

    const handlePaste = (event: ClipboardEvent) => {
      const clipboard = event.clipboardData
      if (!clipboard) return

      const rawFiles: File[] = []
      if (clipboard.files && clipboard.files.length > 0) {
        for (let i = 0; i < clipboard.files.length; i++) {
          const f = clipboard.files[i]
          if (f) rawFiles.push(f)
        }
      } else if (clipboard.items && clipboard.items.length > 0) {
        for (let i = 0; i < clipboard.items.length; i++) {
          const item = clipboard.items[i]
          if (item.kind === "file") {
            const f = item.getAsFile()
            if (f) rawFiles.push(f)
          }
        }
      }

      // If no files were pasted (e.g. plain text paste), let normal browser paste run untouched
      if (rawFiles.length === 0) return

      const normalized = rawFiles.map((f, idx) => normalizePastedFile(f, idx))
      const supported = normalized.filter((f) => isSupportedAttachmentFile(f))

      if (supported.length === 0) {
        // Only show a hint if there is an active file input on screen
        const anyInput = findTargetFileInput(lastInteractedRef.current, normalized)
        if (anyInput) {
          toast.error(
            "Unsupported pasted file type. Only Images, PDF, Excel (.xlsx/.xls), and CSV files are accepted."
          )
        }
        return
      }

      const targetInput = findTargetFileInput(lastInteractedRef.current, supported)
      if (!targetInput) return

      event.preventDefault()
      assignFilesAndTriggerChange(targetInput, supported)

      const names = supported.map((f) => f.name).join(", ")
      toast.success(
        supported.length === 1
          ? `Pasted "${names}" as attachment`
          : `Pasted ${supported.length} files as attachments`
      )
    }

    document.addEventListener("mousedown", handlePointerDown, true)
    window.addEventListener("paste", handlePaste)
    return () => {
      document.removeEventListener("mousedown", handlePointerDown, true)
      window.removeEventListener("paste", handlePaste)
    }
  }, [])

  return null
}
