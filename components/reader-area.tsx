"use client"

// Area of each file on the AI file readers (Attachments Reader, Old Received, Old Releases).
// A file belongs to the area its uploader was assigned to when they uploaded it
// (assigned_area, saved with the file; scripts/48 fills it in for older files).

import React, { useCallback, useEffect, useState } from "react"
import { MapPin } from "lucide-react"
import { supabase } from "@/lib/supabase/client"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"

/** Area filter value for files whose uploader had no assigned area. */
export const NO_AREA = "__none__"

export function applyAreaFilter(q: any, area: string): any {
  if (area === "all") return q
  if (area === NO_AREA) return q.is("assigned_area", null)
  return q.eq("assigned_area", area)
}

/**
 * Every area that has files in `table`, read one distinct value at a time (a handful of small
 * queries, so it does not depend on how many files there are), and whether some files have none.
 */
export function useReaderAreas(table: string) {
  const [areas, setAreas] = useState<string[]>([])
  const [hasNoArea, setHasNoArea] = useState(false)

  const reload = useCallback(async () => {
    const found: string[] = []
    let last: string | null = null
    for (let i = 0; i < 100; i++) {
      let q = supabase
        .from(table)
        .select("assigned_area")
        .eq("is_deleted", false)
        .not("assigned_area", "is", null)
        .order("assigned_area", { ascending: true })
        .limit(1)
      if (last !== null) q = q.gt("assigned_area", last)
      const { data, error } = await q
      if (error || !data || data.length === 0) break
      last = String((data[0] as { assigned_area: string }).assigned_area)
      if (last.trim()) found.push(last)
    }
    const { count } = await supabase
      .from(table)
      .select("id", { count: "exact", head: true })
      .eq("is_deleted", false)
      .is("assigned_area", null)
    setAreas(Array.from(new Set(found)).sort((a, b) => a.localeCompare(b)))
    setHasNoArea((count || 0) > 0)
  }, [table])

  useEffect(() => {
    reload()
  }, [reload])

  return { areas, hasNoArea, reload }
}

export function AreaFilterSelect({
  value,
  onChange,
  areas,
  hasNoArea,
}: {
  value: string
  onChange: (value: string) => void
  areas: string[]
  hasNoArea: boolean
}) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger className="w-[10rem] bg-white">
        <SelectValue placeholder="Area" />
      </SelectTrigger>
      <SelectContent className="bg-white max-h-72">
        <SelectItem value="all">All areas</SelectItem>
        {areas.map((a) => (
          <SelectItem key={a} value={a}>
            {a}
          </SelectItem>
        ))}
        {(hasNoArea || value === NO_AREA) && <SelectItem value={NO_AREA}>No area</SelectItem>}
      </SelectContent>
    </Select>
  )
}

export function AreaBadge({ area }: { area?: string | null }) {
  if (!area?.trim()) return null
  return (
    <span
      className="inline-flex items-center gap-0.5 rounded border border-sky-200 bg-sky-50 px-1.5 py-0 text-[10px] font-semibold text-sky-800"
      title={`Belongs to the ${area} area (the uploader's assigned area)`}
    >
      <MapPin className="h-2.5 w-2.5" />
      {area}
    </span>
  )
}

/** Tells the uploader which area the files they add will belong to. */
export function UploaderAreaNote({ area }: { area?: string | null }) {
  return (
    <p className="text-xs text-slate-500 flex items-center gap-1">
      <MapPin className="h-3.5 w-3.5 text-sky-600" />
      {area?.trim() ? (
        <span>
          Files you add are marked as <strong className="text-slate-700">{area}</strong> area (your assigned area).
        </span>
      ) : (
        <span>You have no assigned area, so files you add are not marked with one.</span>
      )}
    </p>
  )
}
