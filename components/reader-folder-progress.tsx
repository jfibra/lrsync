"use client"

import { CheckCircle2, FolderOpen, Loader2 } from "lucide-react"
import { shortFolderLabel, type ReaderSourceFile } from "@/lib/attachment-reader"

/** The parts of an upload-list item this summary needs (both reader pages' queue items fit). */
export interface FolderProgressItem {
  source: ReaderSourceFile
  status: string
  reading?: { unreadable_reason?: string | null } | null
}

interface FolderGroup {
  folder: string | null
  total: number
  read: number
  unreadable: number
  failed: number
}

/** Upload-list progress per folder, in the order the folders were added. */
export function summarizeByFolder(items: FolderProgressItem[]): FolderGroup[] {
  const groups = new Map<string, FolderGroup>()
  for (const item of items) {
    const folder = item.source.sourceFolder || null
    const key = folder ?? ""
    let group = groups.get(key)
    if (!group) {
      group = { folder, total: 0, read: 0, unreadable: 0, failed: 0 }
      groups.set(key, group)
    }
    group.total++
    if (item.status === "done") {
      if (item.reading?.unreadable_reason) group.unreadable++
      else group.read++
    } else if (item.status === "error") {
      group.failed++
    }
  }
  return Array.from(groups.values())
}

/**
 * Per-folder progress of the upload list. Shown only when files from more than one folder are in
 * the list (several folders added one after another, dropped together, or a parent folder picked).
 */
export function ReaderFolderProgress({ items }: { items: FolderProgressItem[] }) {
  const groups = summarizeByFolder(items)
  if (groups.length < 2) return null
  const finishedFolders = groups.filter((g) => g.read + g.unreadable + g.failed >= g.total).length

  return (
    <div className="rounded-lg border bg-slate-50/60">
      <div className="flex items-center justify-between gap-2 border-b px-3 py-1.5 text-xs font-medium text-slate-600">
        <span className="inline-flex items-center gap-1.5">
          <FolderOpen className="h-3.5 w-3.5" />
          {groups.length} folders
        </span>
        <span>
          {finishedFolders} of {groups.length} finished
        </span>
      </div>
      <div className="max-h-48 overflow-y-auto divide-y">
        {groups.map((g) => {
          const finished = g.read + g.unreadable + g.failed
          const complete = finished >= g.total
          const pct = g.total > 0 ? Math.round((finished / g.total) * 100) : 0
          return (
            <div key={g.folder ?? ""} className="flex items-center gap-3 px-3 py-1.5 text-xs">
              <div className="shrink-0">
                {complete ? (
                  <CheckCircle2 className={`h-4 w-4 ${g.failed > 0 ? "text-amber-500" : "text-emerald-600"}`} />
                ) : (
                  <Loader2 className="h-4 w-4 animate-spin text-indigo-600" />
                )}
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center justify-between gap-x-3">
                  <span
                    className={`truncate font-medium ${g.folder ? "text-slate-800" : "italic text-slate-500"}`}
                    title={g.folder ?? "Files picked one by one (the browser does not share their folder)"}
                  >
                    {g.folder ? shortFolderLabel(g.folder, 60) : "Files without a folder"}
                  </span>
                  <span className="shrink-0 text-slate-500">
                    {finished} of {g.total}
                    {g.read > 0 && <span className="text-emerald-700"> · {g.read} read</span>}
                    {g.unreadable > 0 && <span className="text-amber-700"> · {g.unreadable} unreadable</span>}
                    {g.failed > 0 && <span className="text-red-600"> · {g.failed} failed</span>}
                  </span>
                </div>
                <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-slate-200">
                  <div
                    className={`h-full transition-all ${g.failed > 0 ? "bg-amber-500" : "bg-indigo-600"}`}
                    style={{ width: `${pct}%` }}
                  />
                </div>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
