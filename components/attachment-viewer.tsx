"use client"

import React, { useCallback, useEffect, useRef, useState } from "react"
import { loadPdfJs } from "@/lib/image-compress"
import {
  AlertCircle,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  FileText,
  FlipHorizontal2,
  Loader2,
  Maximize,
  Minimize,
  RotateCcw,
  RotateCw,
  Scan,
  SlidersHorizontal,
  Undo2,
  ZoomIn,
  ZoomOut,
} from "lucide-react"

interface AttachmentViewerProps {
  /** Ready-to-load URL of the file (already passed through formatS3Url). */
  src: string
  fileKind: "image" | "pdf"
  fileName: string
  /** Key used to remember this file's rotation on this device. Defaults to src. */
  storageKey?: string
  /** Height (and any extra) classes for the viewer box. */
  className?: string
}

interface Orientation {
  rotation: number
  straighten: number
  flipped: boolean
}

interface ViewState {
  /** Image scale in natural pixels; ignored while fit is on. */
  scale: number
  fit: boolean
  x: number
  y: number
}

const ORIENTATION_STORE_KEY = "lrsync:attachment-viewer:orientation:v1"
const MAX_REMEMBERED = 400
const STAGE_PADDING = 16
const ZOOM_STEP = 1.25
const MIN_ZOOM = 0.25 // relative to fit
const MAX_ZOOM = 12 // relative to fit
const PDF_RENDER_LONG_EDGE = 2400
const DEFAULT_ORIENTATION: Orientation = { rotation: 0, straighten: 0, flipped: false }
const FIT_VIEW: ViewState = { scale: 1, fit: true, x: 0, y: 0 }

function readRemembered(): Record<string, Orientation> {
  try {
    const raw = window.localStorage.getItem(ORIENTATION_STORE_KEY)
    const parsed = raw ? JSON.parse(raw) : null
    return parsed && typeof parsed === "object" ? parsed : {}
  } catch {
    return {}
  }
}

function loadOrientation(key: string): Orientation {
  if (typeof window === "undefined") return DEFAULT_ORIENTATION
  const saved = readRemembered()[key]
  if (!saved) return DEFAULT_ORIENTATION
  return {
    rotation: Number(saved.rotation) || 0,
    straighten: Math.max(-45, Math.min(45, Number(saved.straighten) || 0)),
    flipped: Boolean(saved.flipped),
  }
}

function saveOrientation(key: string, o: Orientation) {
  try {
    const all = readRemembered()
    delete all[key]
    const normalized = { ...o, rotation: ((o.rotation % 360) + 360) % 360 }
    if (normalized.rotation !== 0 || normalized.straighten !== 0 || normalized.flipped) all[key] = normalized
    const keys = Object.keys(all)
    for (const k of keys.slice(0, Math.max(0, keys.length - MAX_REMEMBERED))) delete all[k]
    window.localStorage.setItem(ORIENTATION_STORE_KEY, JSON.stringify(all))
  } catch {
    // storage full or blocked: rotation just won't be remembered
  }
}

function ToolButton({
  title,
  onClick,
  active,
  disabled,
  children,
}: {
  title: string
  onClick: () => void
  active?: boolean
  disabled?: boolean
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      onClick={onClick}
      disabled={disabled}
      className={`inline-flex h-8 min-w-8 items-center justify-center rounded-md px-1.5 text-slate-700 transition-colors hover:bg-slate-100 disabled:pointer-events-none disabled:opacity-40 ${
        active ? "bg-indigo-50 text-indigo-700 hover:bg-indigo-100" : ""
      }`}
    >
      {children}
    </button>
  )
}

function Divider() {
  return <span className="mx-1 h-5 w-px bg-slate-200" aria-hidden />
}

/**
 * Image / PDF viewer with rotate, straighten, flip, zoom (buttons, wheel, double-click), drag to pan,
 * brightness / contrast and full screen. PDF pages are rendered with pdf.js so they get the same tools;
 * the browser's own PDF viewer is one click away. Render it with key={record id} so each file starts fresh.
 */
export function AttachmentViewer({ src, fileKind, fileName, storageKey, className = "h-[70vh]" }: AttachmentViewerProps) {
  const rememberKey = storageKey || src
  const wrapperRef = useRef<HTMLDivElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)

  const [orientation, setOrientation] = useState<Orientation>(() => loadOrientation(rememberKey))
  const [view, setViewState] = useState<ViewState>(FIT_VIEW)
  const viewRef = useRef(view)
  const setView = useCallback((next: ViewState) => {
    viewRef.current = next
    setViewState(next)
  }, [])

  const [stageSize, setStageSize] = useState({ w: 0, h: 0 })
  const [natural, setNatural] = useState<{ src: string; w: number; h: number } | null>(null)
  const [imgError, setImgError] = useState(false)
  const [brightness, setBrightness] = useState(100)
  const [contrast, setContrast] = useState(100)
  const [grayscale, setGrayscale] = useState(false)
  const [showAdjust, setShowAdjust] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [showHint, setShowHint] = useState(true)

  // ----- PDF pages -----
  const isPdf = fileKind === "pdf"
  const [pdfMode, setPdfMode] = useState<"viewer" | "native">("viewer")
  const [pdfInfo, setPdfInfo] = useState<{ status: "loading" | "ready" | "error"; pages: number; error?: string }>({
    status: "loading",
    pages: 0,
  })
  const [pageNumber, setPageNumber] = useState(1)
  const [pageUrl, setPageUrl] = useState<string | null>(null)
  const [pageError, setPageError] = useState<string | null>(null)
  const pdfDocRef = useRef<any>(null)
  const pageCacheRef = useRef<Map<number, string>>(new Map())

  const imageSrc = isPdf ? pageUrl : src
  const showStage = !isPdf || pdfMode === "viewer"

  useEffect(() => {
    saveOrientation(rememberKey, orientation)
  }, [rememberKey, orientation])

  useEffect(() => {
    const t = setTimeout(() => setShowHint(false), 6000)
    return () => clearTimeout(t)
  }, [])

  // Stage size (also changes on full screen)
  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const update = () => setStageSize({ w: el.clientWidth, h: el.clientHeight })
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [showStage])

  useEffect(() => {
    const onChange = () => setIsFullscreen(document.fullscreenElement === wrapperRef.current)
    document.addEventListener("fullscreenchange", onChange)
    return () => document.removeEventListener("fullscreenchange", onChange)
  }, [])

  // Load the PDF once
  useEffect(() => {
    if (!isPdf || pdfMode !== "viewer" || pdfDocRef.current) return
    let cancelled = false
    setPdfInfo({ status: "loading", pages: 0 })
    ;(async () => {
      try {
        const pdfjsLib = await loadPdfJs()
        const res = await fetch(src, { cache: "no-store" })
        if (!res.ok) throw new Error(`Could not download the PDF (HTTP ${res.status})`)
        const doc = await pdfjsLib.getDocument({ data: await res.arrayBuffer() }).promise
        if (cancelled) {
          doc.destroy?.()
          return
        }
        pdfDocRef.current = doc
        setPdfInfo({ status: "ready", pages: doc.numPages })
      } catch (err: any) {
        if (!cancelled) setPdfInfo({ status: "error", pages: 0, error: err?.message || "Could not open the PDF" })
      }
    })()
    return () => {
      cancelled = true
    }
  }, [isPdf, pdfMode, src])

  // Render the current PDF page to an image
  useEffect(() => {
    const doc = pdfDocRef.current
    if (!doc || pdfInfo.status !== "ready") return
    const cached = pageCacheRef.current.get(pageNumber)
    if (cached) {
      setPageUrl(cached)
      setPageError(null)
      return
    }
    let cancelled = false
    setPageUrl(null)
    setPageError(null)
    ;(async () => {
      try {
        const page = await doc.getPage(pageNumber)
        const base = page.getViewport({ scale: 1 })
        const scale = Math.max(1, Math.min(4, PDF_RENDER_LONG_EDGE / Math.max(1, base.width, base.height)))
        const viewport = page.getViewport({ scale })
        const canvas = document.createElement("canvas")
        canvas.width = Math.max(1, Math.round(viewport.width))
        canvas.height = Math.max(1, Math.round(viewport.height))
        const ctx = canvas.getContext("2d")
        if (!ctx) throw new Error("Canvas unavailable")
        ctx.fillStyle = "#ffffff"
        ctx.fillRect(0, 0, canvas.width, canvas.height)
        await page.render({ canvasContext: ctx, viewport }).promise
        const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.92))
        canvas.width = 0
        canvas.height = 0
        if (!blob) throw new Error("Could not draw the page")
        const url = URL.createObjectURL(blob)
        pageCacheRef.current.set(pageNumber, url)
        if (!cancelled) setPageUrl(url)
      } catch (err: any) {
        if (!cancelled) setPageError(err?.message || "Could not draw the page")
      }
    })()
    return () => {
      cancelled = true
    }
  }, [pdfInfo.status, pageNumber])

  useEffect(
    () => () => {
      pageCacheRef.current.forEach((url) => URL.revokeObjectURL(url))
      pageCacheRef.current.clear()
      pdfDocRef.current?.destroy?.()
      pdfDocRef.current = null
    },
    []
  )

  // ----- Geometry -----
  const dims = natural && natural.src === imageSrc ? natural : null
  const quarterTurned = Math.abs(((orientation.rotation % 180) + 180) % 180) === 90
  const boxW = dims ? (quarterTurned ? dims.h : dims.w) : 0
  const boxH = dims ? (quarterTurned ? dims.w : dims.h) : 0
  const fitScale =
    dims && stageSize.w > 0 && stageSize.h > 0
      ? Math.max(
          0.01,
          Math.min((stageSize.w - STAGE_PADDING * 2) / boxW, (stageSize.h - STAGE_PADDING * 2) / boxH)
        )
      : 1
  const fitScaleRef = useRef(fitScale)
  fitScaleRef.current = fitScale
  const scale = view.fit ? fitScale : view.scale
  const zoomPercent = Math.round((scale / fitScale) * 100)

  const zoomTo = useCallback(
    (target: number, anchor?: { x: number; y: number }) => {
      const fs = fitScaleRef.current
      const v = viewRef.current
      const current = v.fit ? fs : v.scale
      const next = Math.min(fs * MAX_ZOOM, Math.max(fs * MIN_ZOOM, target))
      const a = anchor || { x: 0, y: 0 }
      const ratio = next / current
      setView({ scale: next, fit: false, x: a.x - (a.x - v.x) * ratio, y: a.y - (a.y - v.y) * ratio })
    },
    [setView]
  )

  const zoomBy = useCallback(
    (factor: number, anchor?: { x: number; y: number }) => {
      const v = viewRef.current
      zoomTo((v.fit ? fitScaleRef.current : v.scale) * factor, anchor)
    },
    [zoomTo]
  )

  const fitToScreen = useCallback(() => setView(FIT_VIEW), [setView])

  const rotate = useCallback(
    (delta: number) => {
      setOrientation((o) => ({ ...o, rotation: o.rotation + delta }))
      if (viewRef.current.fit) setView(FIT_VIEW)
      else setView({ ...viewRef.current, x: 0, y: 0 })
    },
    [setView]
  )

  const resetAll = () => {
    setOrientation(DEFAULT_ORIENTATION)
    setBrightness(100)
    setContrast(100)
    setGrayscale(false)
    setView(FIT_VIEW)
  }

  const goToPage = (n: number) => {
    if (n < 1 || n > pdfInfo.pages || n === pageNumber) return
    setPageNumber(n)
    setView(FIT_VIEW)
  }

  const toggleFullscreen = async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen()
      else await wrapperRef.current?.requestFullscreen()
    } catch {
      // full screen not allowed here
    }
  }

  const anchorFromClient = (clientX: number, clientY: number) => {
    const rect = stageRef.current?.getBoundingClientRect()
    if (!rect) return { x: 0, y: 0 }
    return { x: clientX - rect.left - rect.width / 2, y: clientY - rect.top - rect.height / 2 }
  }

  // Wheel / trackpad pinch zoom toward the pointer (needs a non-passive listener to stop page scroll)
  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      setShowHint(false)
      const rect = el.getBoundingClientRect()
      const anchor = { x: e.clientX - rect.left - rect.width / 2, y: e.clientY - rect.top - rect.height / 2 }
      const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * 400 : e.deltaY
      const factor = Math.exp(-Math.max(-300, Math.min(300, delta)) * (e.ctrlKey ? 0.01 : 0.0015))
      zoomBy(factor, anchor)
    }
    el.addEventListener("wheel", onWheel, { passive: false })
    return () => el.removeEventListener("wheel", onWheel)
  }, [zoomBy, showStage])

  // Drag to pan
  const dragRef = useRef<{ id: number; sx: number; sy: number; ox: number; oy: number } | null>(null)
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !dims) return
    setShowHint(false)
    stageRef.current?.focus({ preventScroll: true })
    e.currentTarget.setPointerCapture(e.pointerId)
    const v = viewRef.current
    dragRef.current = { id: e.pointerId, sx: e.clientX, sy: e.clientY, ox: v.x, oy: v.y }
    setDragging(true)
  }
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current
    if (!d || d.id !== e.pointerId) return
    const v = viewRef.current
    setView({
      scale: v.fit ? fitScaleRef.current : v.scale,
      fit: false,
      x: d.ox + e.clientX - d.sx,
      y: d.oy + e.clientY - d.sy,
    })
  }
  const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.id !== e.pointerId) return
    dragRef.current = null
    setDragging(false)
  }
  const onDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!dims) return
    if (view.fit || view.scale <= fitScale * 1.05) zoomTo(fitScale * 2.5, anchorFromClient(e.clientX, e.clientY))
    else fitToScreen()
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return
    const v = viewRef.current
    const pan = (dx: number, dy: number) =>
      setView({ scale: v.fit ? fitScaleRef.current : v.scale, fit: false, x: v.x + dx, y: v.y + dy })
    let handled = true
    switch (e.key) {
      case "r":
        rotate(90)
        break
      case "R":
      case "l":
      case "L":
        rotate(-90)
        break
      case "+":
      case "=":
        zoomBy(ZOOM_STEP)
        break
      case "-":
      case "_":
        zoomBy(1 / ZOOM_STEP)
        break
      case "0":
        fitToScreen()
        break
      case "ArrowLeft":
        pan(60, 0)
        break
      case "ArrowRight":
        pan(-60, 0)
        break
      case "ArrowUp":
        pan(0, 60)
        break
      case "ArrowDown":
        pan(0, -60)
        break
      case "PageDown":
        goToPage(pageNumber + 1)
        break
      case "PageUp":
        goToPage(pageNumber - 1)
        break
      default:
        handled = false
    }
    if (handled) {
      e.preventDefault()
      e.stopPropagation()
    }
  }

  const angle = orientation.rotation + orientation.straighten
  const filter =
    brightness !== 100 || contrast !== 100 || grayscale
      ? `brightness(${brightness}%) contrast(${contrast}%)${grayscale ? " grayscale(1)" : ""}`
      : undefined
  const adjusted =
    orientation.straighten !== 0 || brightness !== 100 || contrast !== 100 || grayscale
  const changed = adjusted || orientation.flipped || ((orientation.rotation % 360) + 360) % 360 !== 0 || !view.fit

  const stageMessage = (() => {
    if (isPdf && pdfInfo.status === "loading") return { busy: true, text: "Opening PDF…" }
    if (isPdf && pdfInfo.status === "error") return { busy: false, text: pdfInfo.error || "Could not open the PDF" }
    if (isPdf && pageError) return { busy: false, text: pageError }
    if (imgError) return { busy: false, text: "This file could not be shown." }
    if (!imageSrc || !dims) return { busy: true, text: isPdf ? `Drawing page ${pageNumber}…` : "Loading…" }
    return null
  })()

  return (
    <div
      ref={wrapperRef}
      className={`flex flex-col overflow-hidden rounded-lg border bg-slate-100 ${isFullscreen ? "h-screen" : className}`}
    >
      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-0.5 border-b bg-white px-2 py-1 text-sm">
        {showStage && (
          <>
            <ToolButton title="Rotate left (Shift+R)" onClick={() => rotate(-90)}>
              <RotateCcw className="h-4 w-4" />
            </ToolButton>
            <ToolButton title="Rotate right (R)" onClick={() => rotate(90)}>
              <RotateCw className="h-4 w-4" />
            </ToolButton>
            <ToolButton
              title="Flip (mirror)"
              active={orientation.flipped}
              onClick={() => setOrientation((o) => ({ ...o, flipped: !o.flipped }))}
            >
              <FlipHorizontal2 className="h-4 w-4" />
            </ToolButton>
            <Divider />
            <ToolButton title="Zoom out (−)" onClick={() => zoomBy(1 / ZOOM_STEP)} disabled={!dims}>
              <ZoomOut className="h-4 w-4" />
            </ToolButton>
            <button
              type="button"
              onClick={fitToScreen}
              title="Fit to the box (0)"
              className="h-8 w-14 rounded-md text-xs font-semibold tabular-nums text-slate-700 hover:bg-slate-100"
            >
              {dims ? `${zoomPercent}%` : "—"}
            </button>
            <ToolButton title="Zoom in (+)" onClick={() => zoomBy(ZOOM_STEP)} disabled={!dims}>
              <ZoomIn className="h-4 w-4" />
            </ToolButton>
            <ToolButton title="Fit to the box (0)" onClick={fitToScreen} active={view.fit} disabled={!dims}>
              <Scan className="h-4 w-4" />
            </ToolButton>
            <Divider />
            <ToolButton
              title="Straighten, brightness & contrast"
              onClick={() => setShowAdjust((s) => !s)}
              active={showAdjust || adjusted}
            >
              <SlidersHorizontal className="h-4 w-4" />
            </ToolButton>
            <ToolButton title="Reset view" onClick={resetAll} disabled={!changed}>
              <Undo2 className="h-4 w-4" />
            </ToolButton>
          </>
        )}

        {isPdf && showStage && pdfInfo.status === "ready" && pdfInfo.pages > 1 && (
          <>
            <Divider />
            <ToolButton title="Previous page" onClick={() => goToPage(pageNumber - 1)} disabled={pageNumber <= 1}>
              <ChevronLeft className="h-4 w-4" />
            </ToolButton>
            <span className="px-1 text-xs font-medium tabular-nums text-slate-700">
              Page {pageNumber} / {pdfInfo.pages}
            </span>
            <ToolButton
              title="Next page"
              onClick={() => goToPage(pageNumber + 1)}
              disabled={pageNumber >= pdfInfo.pages}
            >
              <ChevronRight className="h-4 w-4" />
            </ToolButton>
          </>
        )}

        <div className="ml-auto flex items-center gap-0.5">
          {isPdf && (
            <button
              type="button"
              onClick={() => setPdfMode((m) => (m === "viewer" ? "native" : "viewer"))}
              className="inline-flex h-8 items-center gap-1 rounded-md px-2 text-xs font-medium text-slate-700 hover:bg-slate-100"
              title={pdfMode === "viewer" ? "Show in the browser's PDF viewer (select / search text)" : "Back to the rotate & zoom viewer"}
            >
              <FileText className="h-3.5 w-3.5" />
              {pdfMode === "viewer" ? "Browser PDF view" : "Rotate & zoom view"}
            </button>
          )}
          <ToolButton title={isFullscreen ? "Exit full screen" : "Full screen"} onClick={toggleFullscreen}>
            {isFullscreen ? <Minimize className="h-4 w-4" /> : <Maximize className="h-4 w-4" />}
          </ToolButton>
        </div>
      </div>

      {showStage && showAdjust && (
        <div className="grid grid-cols-1 gap-x-5 gap-y-2 border-b bg-white px-3 py-2 text-xs text-slate-700 sm:grid-cols-3">
          <div className="flex flex-col gap-1">
            <span className="flex items-center justify-between">
              <span className="font-medium">Straighten</span>
              <button
                type="button"
                className="tabular-nums text-slate-500 hover:text-indigo-700"
                title="Reset straighten"
                onClick={() => setOrientation((o) => ({ ...o, straighten: 0 }))}
              >
                {orientation.straighten > 0 ? "+" : ""}
                {orientation.straighten}°
              </button>
            </span>
            <input
              type="range"
              min={-45}
              max={45}
              step={0.5}
              aria-label="Straighten"
              value={orientation.straighten}
              onChange={(e) => setOrientation((o) => ({ ...o, straighten: Number(e.target.value) }))}
              className="accent-indigo-600"
            />
          </div>
          <div className="flex flex-col gap-1">
            <span className="flex items-center justify-between">
              <span className="font-medium">Brightness</span>
              <button
                type="button"
                className="tabular-nums text-slate-500 hover:text-indigo-700"
                title="Reset brightness"
                onClick={() => setBrightness(100)}
              >
                {brightness}%
              </button>
            </span>
            <input
              type="range"
              min={40}
              max={200}
              step={5}
              aria-label="Brightness"
              value={brightness}
              onChange={(e) => setBrightness(Number(e.target.value))}
              className="accent-indigo-600"
            />
          </div>
          <div className="flex flex-col gap-1">
            <span className="flex items-center justify-between">
              <span className="font-medium">Contrast</span>
              <span className="flex items-center gap-3">
                <span
                  role="checkbox"
                  aria-checked={grayscale}
                  tabIndex={0}
                  onClick={(e) => {
                    e.preventDefault()
                    setGrayscale((g) => !g)
                  }}
                  onKeyDown={(e) => {
                    if (e.key === " " || e.key === "Enter") {
                      e.preventDefault()
                      setGrayscale((g) => !g)
                    }
                  }}
                  className={`cursor-pointer rounded px-1.5 ${
                    grayscale ? "bg-indigo-50 text-indigo-700" : "text-slate-500 hover:text-indigo-700"
                  }`}
                >
                  Black &amp; white
                </span>
                <button
                  type="button"
                  className="tabular-nums text-slate-500 hover:text-indigo-700"
                  title="Reset contrast"
                  onClick={() => setContrast(100)}
                >
                  {contrast}%
                </button>
              </span>
            </span>
            <input
              type="range"
              min={50}
              max={300}
              step={5}
              aria-label="Contrast"
              value={contrast}
              onChange={(e) => setContrast(Number(e.target.value))}
              className="accent-indigo-600"
            />
          </div>
        </div>
      )}

      {/* Stage */}
      {showStage ? (
        <div
          ref={stageRef}
          tabIndex={0}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onDoubleClick={onDoubleClick}
          onKeyDown={onKeyDown}
          className={`relative min-h-0 flex-1 select-none overflow-hidden outline-none ${
            isFullscreen ? "bg-slate-900" : "bg-slate-100"
          } ${dims ? (dragging ? "cursor-grabbing" : "cursor-grab") : ""}`}
          style={{ touchAction: "none" }}
        >
          {imageSrc && !imgError && (
            <img
              key={imageSrc}
              src={imageSrc}
              alt={fileName}
              draggable={false}
              onLoad={(e) =>
                setNatural({ src: imageSrc, w: e.currentTarget.naturalWidth || 1, h: e.currentTarget.naturalHeight || 1 })
              }
              onError={() => setImgError(true)}
              className="absolute left-1/2 top-1/2 max-w-none bg-white shadow-sm"
              style={
                dims
                  ? {
                      width: dims.w,
                      height: dims.h,
                      marginLeft: -dims.w / 2,
                      marginTop: -dims.h / 2,
                      transform: `translate(${view.x}px, ${view.y}px) rotate(${angle}deg) scale(${
                        orientation.flipped ? -scale : scale
                      }, ${scale})`,
                      transition: dragging ? "none" : "transform 140ms ease-out",
                      filter,
                      willChange: "transform",
                    }
                  : { opacity: 0 }
              }
            />
          )}

          {stageMessage && (
            <div className="absolute inset-0 flex items-center justify-center p-6">
              <div
                className={`flex max-w-sm flex-col items-center gap-2 text-center text-sm ${
                  isFullscreen ? "text-slate-200" : "text-slate-600"
                }`}
              >
                {stageMessage.busy ? (
                  <Loader2 className="h-6 w-6 animate-spin text-indigo-600" />
                ) : (
                  <AlertCircle className="h-6 w-6 text-amber-600" />
                )}
                <span>{stageMessage.text}</span>
                {!stageMessage.busy && (
                  <div className="flex flex-wrap justify-center gap-2">
                    {isPdf && (
                      <button
                        type="button"
                        onClick={() => setPdfMode("native")}
                        className="rounded-md border bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                      >
                        Use the browser PDF view
                      </button>
                    )}
                    <a
                      href={src}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 rounded-md border bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                      Open file
                    </a>
                  </div>
                )}
              </div>
            </div>
          )}

          {dims && !stageMessage && showHint && (
            <div className="pointer-events-none absolute bottom-2 left-2 rounded bg-slate-900/60 px-2 py-0.5 text-[11px] text-white">
              Scroll to zoom · Drag to move · Double-click to zoom in / fit
            </div>
          )}
        </div>
      ) : (
        <iframe src={`${src}#view=FitH`} title={fileName} className="min-h-0 w-full flex-1 bg-white" />
      )}
    </div>
  )
}
