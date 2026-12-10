"use client"

import React, { useState, useEffect, useMemo, useRef } from "react"
import Link from "next/link"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Badge } from "@/components/ui/badge"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import {
  Search,
  ExternalLink,
  Plus,
  Trash2,
  Eye,
  Layers,
  Receipt,
  FileText,
  Download,
  RotateCcw,
  Mail,
  History,
  Paperclip,
  Pencil,
  Copy,
} from "lucide-react"
import { toast } from "sonner"
import {
  SendCommissionReleaseEmailModal,
  type ReleaseEmailHistoryItem,
} from "@/components/send-commission-release-email-modal"
import { format } from "date-fns"
import { useAuth } from "@/contexts/auth-context"
import { supabase } from "@/lib/supabase/client"
import { formatS3Url } from "@/utils/s3-url"
import { downloadAttachmentsAsZip } from "@/utils/download-attachments"
import { logNotification } from "@/utils/logNotification"
import { YearSelect, MonthMultiSelect } from "@/components/date-period-filter"
import { DataTablePagination } from "@/components/data-table-pagination"
import { EditCommissionReleaseModal } from "@/components/edit-commission-release-modal"

export interface PotFileItem {
  id: string
  url: string
  filename: string
  admin_name: string
  admin_uuid?: string | null
  uploaded_at: string
}

export type ReleaseStatus = "for_invoice_issuance" | "for_approval" | "approved"

export interface ReleaseStatusHistoryItem {
  id: string
  from_status: string
  to_status: string
  changed_by_name: string
  changed_by_email?: string | null
  changed_by_uuid?: string | null
  changed_at: string
}

export const RELEASE_STATUS_META: Record<
  ReleaseStatus,
  { label: string; badgeClass: string }
> = {
  for_invoice_issuance: {
    label: "For Invoice Issuance",
    badgeClass: "bg-amber-50 text-amber-800 border-amber-300",
  },
  for_approval: {
    label: "For Approval",
    badgeClass: "bg-sky-50 text-sky-800 border-sky-300",
  },
  approved: {
    label: "Approved",
    badgeClass: "bg-emerald-50 text-emerald-800 border-emerald-300",
  },
}

export function normalizeReleaseStatus(raw?: string | null): ReleaseStatus {
  const s = String(raw || "").trim().toLowerCase()
  if (s === "approved") return "approved"
  if (s === "for_approval") return "for_approval"
  return "for_invoice_issuance"
}

export interface CommissionReleaseRecord {
  id: string
  title: string
  remarks?: string | null
  team_name?: string | null
  team_leader_name?: string | null
  team_leader_email?: string | null
  status?: ReleaseStatus | string | null
  status_history?: ReleaseStatusHistoryItem[]
  email_history?: ReleaseEmailHistoryItem[]
  voucher_ids: string[]
  voucher_numbers: string[]
  total_gross_comm: number
  total_net_comm: number
  combined_pdf_url?: string | null
  pot_files: PotFileItem[]
  created_by_uuid?: string | null
  created_by_name?: string | null
  created_by_email?: string | null
  assigned_area?: string | null
  created_at?: string
}

/** How many voucher #'s a release row shows before "+N more". */
const VOUCHER_PREVIEW_COUNT = 3

/** Lower-cases a voucher # (or a search for one) and drops leading "#", so "#17761a" finds "17761a". */
function normalizeVoucherNo(value: string): string {
  return String(value || "").trim().toLowerCase().replace(/^#+/, "").trim()
}

interface CommissionReleasesManagerProps {
  role: "super_admin" | "secretary"
}

export function CommissionReleasesManager({ role }: CommissionReleasesManagerProps) {
  const { profile } = useAuth()
  const [releases, setReleases] = useState<CommissionReleaseRecord[]>([])
  const [loading, setLoading] = useState(true)
  const [searchTerm, setSearchTerm] = useState("")
  const [filterStatus, setFilterStatus] = useState("all")
  const [filterPotStatus, setFilterPotStatus] = useState("all")
  const [filterTeam, setFilterTeam] = useState("all")
  const [filterArea, setFilterArea] = useState("all")
  const [filterYear, setFilterYear] = useState("all")
  const [filterMonths, setFilterMonths] = useState<string[]>([])
  const [currentPage, setCurrentPage] = useState(1)
  const [pageSize, setPageSize] = useState(15)
  const [selectedRelease, setSelectedRelease] = useState<CommissionReleaseRecord | null>(null)
  const [emailModalRelease, setEmailModalRelease] = useState<CommissionReleaseRecord | null>(null)
  const [editRelease, setEditRelease] = useState<CommissionReleaseRecord | null>(null)
  // Release opened from a voucher's "tagged for release" link (?release=<id>). While the
  // search box still holds its title, the search matches that exact release only.
  const [focusRelease, setFocusRelease] = useState<{ id: string; title: string } | null>(null)
  const pendingFocusIdRef = useRef<string | null | undefined>(undefined)
  // "All voucher #'s" modal for one release
  const [voucherListRelease, setVoucherListRelease] = useState<CommissionReleaseRecord | null>(null)
  // Withholding tax of each voucher in the releases (voucher id → amount). Releases do not store
  // it, so it is summed from their vouchers; null until loaded.
  const [voucherTax, setVoucherTax] = useState<Record<string, number> | null>(null)
  const [voucherListFilter, setVoucherListFilter] = useState("")

  const handleReleaseEdited = (updated: CommissionReleaseRecord) => {
    const before = releases.find((r) => r.id === updated.id)
    const next = releases.map((r) => (r.id === updated.id ? { ...r, ...updated } : r))
    setReleases(next)
    setSelectedRelease((prev) => (prev && prev.id === updated.id ? { ...prev, ...updated } : prev))
    // Vouchers added or removed: reload the withholding tax of the vouchers now in the releases
    if (before && before.voucher_ids.join("|") !== updated.voucher_ids.join("|")) loadVoucherTaxes(next)
  }
  const [updatingStatusId, setUpdatingStatusId] = useState<string | null>(null)
  const [uploadingPot, setUploadingPot] = useState(false)
  const potInputRef = useRef<HTMLInputElement | null>(null)

  const roleSlug = role === "super_admin" ? "super-admin" : "secretary"
  const isReadOnly = role === "secretary"

  /** Loads the withholding tax of every voucher in these releases. */
  const loadVoucherTaxes = async (rows: CommissionReleaseRecord[]) => {
    const ids = Array.from(new Set(rows.flatMap((r) => r.voucher_ids).filter(Boolean)))
    const taxes: Record<string, number> = {}
    try {
      for (let i = 0; i < ids.length; i += 150) {
        const { data, error } = await supabase
          .from("commission_vouchers")
          .select("id, withholding_tax")
          .in("id", ids.slice(i, i + 150))
        if (error) throw error
        for (const v of (data || []) as { id: string; withholding_tax: number | string | null }[]) {
          taxes[v.id] = Number(v.withholding_tax) || 0
        }
      }
      setVoucherTax(taxes)
    } catch (err) {
      console.error("Error loading voucher withholding tax:", err)
      setVoucherTax(null)
    }
  }

  const fetchReleases = async () => {
    setLoading(true)
    try {
      const { data, error } = await supabase
        .from("commission_releases")
        .select("*")
        .order("created_at", { ascending: false })

      if (!error && data) {
        let rows = (data as any[]).map((r) => ({
          ...r,
          status: normalizeReleaseStatus(r.status),
          status_history: Array.isArray(r.status_history) ? r.status_history : [],
          email_history: Array.isArray(r.email_history) ? r.email_history : [],
          pot_files: Array.isArray(r.pot_files) ? r.pot_files : [],
          voucher_ids: Array.isArray(r.voucher_ids) ? r.voucher_ids : [],
          voucher_numbers: Array.isArray(r.voucher_numbers) ? r.voucher_numbers : [],
        })) as CommissionReleaseRecord[]

        if (role === "secretary" && profile?.assigned_area) {
          const areaLower = profile.assigned_area.toLowerCase()
          rows = rows.filter(
            (r) =>
              (r.assigned_area || "").toLowerCase() === areaLower ||
              r.created_by_uuid === profile.auth_user_id ||
              r.created_by_uuid === profile.id
          )
        }
        setReleases(rows)
        loadVoucherTaxes(rows)

        if (selectedRelease) {
          const updated = rows.find((r) => r.id === selectedRelease.id)
          if (updated) setSelectedRelease(updated)
        }
      }
    } catch (err) {
      console.error("Error fetching commission releases:", err)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    fetchReleases()
  }, [profile?.assigned_area, profile?.id])

  const availableAreas = useMemo(() => {
    const set = new Set<string>()
    releases.forEach((r) => {
      if (r.assigned_area?.trim()) set.add(r.assigned_area.trim())
    })
    return Array.from(set).sort((a, b) => a.localeCompare(b))
  }, [releases])

  const availableTeams = useMemo(() => {
    const set = new Set<string>()
    releases.forEach((r) => {
      if (r.team_name?.trim()) set.add(r.team_name.trim())
    })
    return Array.from(set).sort((a, b) => a.localeCompare(b))
  }, [releases])

  const activeFilterCount = useMemo(() => {
    let c = 0
    if (searchTerm.trim()) c++
    if (filterStatus !== "all") c++
    if (filterPotStatus !== "all") c++
    if (filterTeam !== "all") c++
    if (filterArea !== "all") c++
    if (filterYear !== "all") c++
    if (filterMonths.length > 0 && filterMonths.length < 12) c++
    return c
  }, [searchTerm, filterStatus, filterPotStatus, filterTeam, filterArea, filterYear, filterMonths])

  const resetFilters = () => {
    setSearchTerm("")
    setFilterStatus("all")
    setFilterPotStatus("all")
    setFilterTeam("all")
    setFilterArea("all")
    setFilterYear("all")
    setFilterMonths([])
    setCurrentPage(1)
  }

  const handleStatusChange = async (release: CommissionReleaseRecord, nextStatus: ReleaseStatus) => {
    if (isReadOnly) return
    const prevStatus = normalizeReleaseStatus(release.status)
    if (prevStatus === nextStatus) return

    setUpdatingStatusId(release.id)
    try {
      const historyEntry: ReleaseStatusHistoryItem = {
        id:
          typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
            ? crypto.randomUUID()
            : `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        from_status: prevStatus,
        to_status: nextStatus,
        changed_by_name: profile?.full_name || profile?.email || "Admin",
        changed_by_email: profile?.email || null,
        changed_by_uuid: profile?.id || null,
        changed_at: new Date().toISOString(),
      }

      const nextHistory = [historyEntry, ...(release.status_history || [])]

      const { error } = await supabase
        .from("commission_releases")
        .update({
          status: nextStatus,
          status_history: nextHistory,
        })
        .eq("id", release.id)

      if (error) {
        if (/column .* does not exist/i.test(error.message || "")) {
          toast.error("Please run migration 39 (status & history columns) in Supabase SQL Editor first.")
          return
        }
        throw error
      }

      setReleases((prev) =>
        prev.map((item) =>
          item.id === release.id
            ? { ...item, status: nextStatus, status_history: nextHistory }
            : item
        )
      )
      setSelectedRelease((prev) =>
        prev && prev.id === release.id
          ? { ...prev, status: nextStatus, status_history: nextHistory }
          : prev
      )

      if (profile?.id) {
        await logNotification(supabase, {
          action: "commission_release_status_updated",
          description: `Changed Commission Release "${release.title}" status from "${RELEASE_STATUS_META[prevStatus].label}" to "${RELEASE_STATUS_META[nextStatus].label}"`,
          ip_address: null,
          location: null,
          meta: JSON.stringify({
            release_id: release.id,
            title: release.title,
            from_status: prevStatus,
            to_status: nextStatus,
          }),
          user_agent: typeof window !== "undefined" ? window.navigator.userAgent : "server",
          user_email: profile.email || "",
          user_name: profile.full_name || profile.email || "Admin",
          user_uuid: profile.id,
        })
      }

      toast.success(`Status updated to ${RELEASE_STATUS_META[nextStatus].label}`)
    } catch (err: any) {
      console.error("Failed to update release status:", err)
      toast.error(err?.message || "Failed to update status")
    } finally {
      setUpdatingStatusId(null)
    }
  }

  const focusActive = Boolean(focusRelease && searchTerm === focusRelease.title)

  const filteredReleases = useMemo(() => {
    const q = searchTerm.trim().toLowerCase()
    return releases.filter((r) => {
      if (filterStatus !== "all" && normalizeReleaseStatus(r.status) !== filterStatus) return false
      if (filterPotStatus === "has_pot" && (!r.pot_files || r.pot_files.length === 0)) return false
      if (filterPotStatus === "no_pot" && r.pot_files && r.pot_files.length > 0) return false
      if (filterPotStatus === "has_pdf" && !r.combined_pdf_url) return false
      if (filterTeam !== "all" && (r.team_name || "").trim() !== filterTeam) return false
      if (filterArea !== "all" && (r.assigned_area || "").trim() !== filterArea) return false

      if (filterYear !== "all" || (filterMonths.length > 0 && filterMonths.length < 12)) {
        if (!r.created_at) return false
        const dt = new Date(r.created_at)
        if (Number.isNaN(dt.getTime())) return false
        const yr = String(dt.getFullYear())
        const mo = String(dt.getMonth() + 1).padStart(2, "0")
        if (filterYear !== "all" && yr !== filterYear) return false
        if (filterMonths.length > 0 && filterMonths.length < 12 && !filterMonths.includes(mo)) return false
      }

      if (focusActive && focusRelease) {
        if (r.id !== focusRelease.id) return false
      } else if (q) {
        const m1 = (r.title || "").toLowerCase().includes(q)
        const m2 = (r.remarks || "").toLowerCase().includes(q)
        const vq = normalizeVoucherNo(q)
        const m3 = Boolean(vq) && (r.voucher_numbers || []).some((vn) => normalizeVoucherNo(vn).includes(vq))
        const m4 = (r.created_by_name || "").toLowerCase().includes(q)
        const m5 = (r.team_name || "").toLowerCase().includes(q)
        const m6 = (r.team_leader_name || "").toLowerCase().includes(q)
        const m7 = (r.team_leader_email || "").toLowerCase().includes(q)
        if (!m1 && !m2 && !m3 && !m4 && !m5 && !m6 && !m7) return false
      }
      return true
    })
  }, [
    releases,
    searchTerm,
    focusActive,
    focusRelease,
    filterStatus,
    filterPotStatus,
    filterTeam,
    filterArea,
    filterYear,
    filterMonths,
  ])

  // Once releases have loaded, apply ?release=<id> from the URL a single time.
  useEffect(() => {
    if (loading) return
    if (pendingFocusIdRef.current === undefined) {
      const raw = new URLSearchParams(window.location.search).get("release")
      pendingFocusIdRef.current = raw ? raw.trim() : null
    }
    const id = pendingFocusIdRef.current
    if (!id) return
    pendingFocusIdRef.current = null

    const found = releases.find((r) => r.id === id)
    if (!found) {
      toast.error("That release was not found. It may have been deleted or is outside your area.")
      return
    }
    setFilterStatus("all")
    setFilterPotStatus("all")
    setFilterTeam("all")
    setFilterArea("all")
    setFilterYear("all")
    setFilterMonths([])
    setSearchTerm(found.title)
    setFocusRelease({ id: found.id, title: found.title })
    window.setTimeout(() => {
      document
        .getElementById(`release-row-${found.id}`)
        ?.scrollIntoView({ behavior: "smooth", block: "center" })
    }, 150)
  }, [loading, releases])

  useEffect(() => {
    setCurrentPage(1)
  }, [searchTerm, filterStatus, filterPotStatus, filterTeam, filterArea, filterYear, filterMonths, pageSize])

  const paginatedReleases = useMemo(() => {
    const totalPages = Math.max(1, Math.ceil(filteredReleases.length / pageSize))
    const safePage = Math.min(currentPage, totalPages)
    const start = (safePage - 1) * pageSize
    return filteredReleases.slice(start, start + pageSize)
  }, [filteredReleases, currentPage, pageSize])

  /** Voucher id → the releases it is in (used to flag vouchers already in a release when adding). */
  const releasesByVoucher = useMemo(() => {
    const map: Record<string, { id: string; title: string }[]> = {}
    for (const r of releases) {
      for (const id of r.voucher_ids) {
        if (!id) continue
        if (!map[id]) map[id] = []
        map[id].push({ id: r.id, title: r.title || "Untitled release" })
      }
    }
    return map
  }, [releases])

  /** Total withholding tax of a release's vouchers; null while the vouchers are loading. */
  const releaseTax = (r: CommissionReleaseRecord): number | null =>
    voucherTax ? r.voucher_ids.reduce((s, id) => s + (voucherTax[id] || 0), 0) : null

  const stats = useMemo(() => {
    const totalGross = releases.reduce((s, r) => s + (Number(r.total_gross_comm) || 0), 0)
    const totalNet = releases.reduce((s, r) => s + (Number(r.total_net_comm) || 0), 0)
    const totalPots = releases.reduce((s, r) => s + (r.pot_files?.length || 0), 0)
    const totalTax = voucherTax
      ? releases.reduce((s, r) => s + r.voucher_ids.reduce((t, id) => t + (voucherTax[id] || 0), 0), 0)
      : null
    return {
      count: releases.length,
      totalGross,
      totalTax,
      totalNet,
      totalPots,
    }
  }, [releases, voucherTax])

  const formatCurrency = (val: number) =>
    new Intl.NumberFormat("en-PH", {
      style: "currency",
      currency: "PHP",
    }).format(Number(val) || 0)

  const handleAddPotFiles = async (files: FileList | null) => {
    if (!files || files.length === 0 || !selectedRelease) return
    setUploadingPot(true)
    try {
      const adminName = profile?.full_name || profile?.first_name || profile?.email || "Accounting"
      const uploadedItems: PotFileItem[] = []

      for (const file of Array.from(files)) {
        const presignedRes = await fetch("/api/get-s3-upload-url", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            fileName: file.name,
            fileType: file.type || "application/octet-stream",
            category: "release",
            reportNumber: selectedRelease.title,
            tinName: adminName,
            assignedArea: profile?.assigned_area || "Cebu",
            userFullName: adminName,
          }),
        })

        if (!presignedRes.ok) {
          throw new Error(`Failed to authorize upload for ${file.name}`)
        }

        const { uploadUrl, publicUrl } = await presignedRes.json()
        const putRes = await fetch(uploadUrl, {
          method: "PUT",
          headers: { "Content-Type": file.type || "application/octet-stream" },
          body: file,
        })

        if (!putRes.ok) {
          throw new Error(`Failed to upload ${file.name} (${putRes.status})`)
        }

        const formattedUrl = formatS3Url(publicUrl)
        uploadedItems.push({
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          url: formattedUrl,
          filename: formattedUrl,
          admin_name: adminName,
          admin_uuid: profile?.auth_user_id || profile?.id || null,
          uploaded_at: new Date().toISOString(),
        })
      }

      const nextPotFiles = [...(selectedRelease.pot_files || []), ...uploadedItems]
      const { error } = await supabase
        .from("commission_releases")
        .update({
          pot_files: nextPotFiles,
          updated_at: new Date().toISOString(),
        })
        .eq("id", selectedRelease.id)

      if (error) throw error

      if (profile?.id) {
        await logNotification(supabase, {
          action: "commission_release_pot_added",
          description: `Added ${uploadedItems.length} Proof of Transaction file(s) to Release "${selectedRelease.title}"`,
          ip_address: null,
          location: null,
          meta: JSON.stringify({ releaseId: selectedRelease.id, title: selectedRelease.title }),
          user_agent: typeof window !== "undefined" ? window.navigator.userAgent : "server",
          user_email: profile.email,
          user_name: adminName,
          user_uuid: profile.id,
        })
      }

      setSelectedRelease({ ...selectedRelease, pot_files: nextPotFiles })
      fetchReleases()
    } catch (err: any) {
      console.error("Error uploading POT:", err)
      alert("Error uploading Proof of Transaction: " + (err?.message || "Please try again."))
    } finally {
      setUploadingPot(false)
      if (potInputRef.current) potInputRef.current.value = ""
    }
  }

  const handleDeletePotFile = async (potId: string) => {
    if (!selectedRelease) return
    if (!confirm("Remove this Proof of Transaction file?")) return
    try {
      const nextPotFiles = (selectedRelease.pot_files || []).filter((p) => p.id !== potId)
      const { error } = await supabase
        .from("commission_releases")
        .update({
          pot_files: nextPotFiles,
          updated_at: new Date().toISOString(),
        })
        .eq("id", selectedRelease.id)

      if (error) throw error

      if (profile?.id) {
        await logNotification(supabase, {
          action: "commission_release_pot_deleted",
          description: `Removed a Proof of Transaction file from Release "${selectedRelease.title}"`,
          ip_address: null,
          location: null,
          meta: JSON.stringify({ releaseId: selectedRelease.id, title: selectedRelease.title, potId }),
          user_agent: typeof window !== "undefined" ? window.navigator.userAgent : "server",
          user_email: profile.email || "",
          user_name: profile.full_name || profile.email || profile.id,
          user_uuid: profile.id,
        })
      }

      setSelectedRelease({ ...selectedRelease, pot_files: nextPotFiles })
      fetchReleases()
    } catch (err: any) {
      alert("Error removing POT file: " + (err?.message || "Failed"))
    }
  }

  const handleDeleteRelease = async (release: CommissionReleaseRecord, e: React.MouseEvent) => {
    e.stopPropagation()
    if (!confirm(`Delete Release "${release.title}"?`)) return
    try {
      const { error } = await supabase
        .from("commission_releases")
        .delete()
        .eq("id", release.id)
      if (error) throw error
      if (profile?.id) {
        await logNotification(supabase, {
          action: "commission_release_deleted",
          description: `Deleted Commission Release "${release.title}" (${release.voucher_numbers?.length || 0} voucher(s))`,
          ip_address: null,
          location: null,
          meta: JSON.stringify({
            releaseId: release.id,
            title: release.title,
            voucherNumbers: release.voucher_numbers || [],
            totalNetComm: release.total_net_comm,
          }),
          user_agent: typeof window !== "undefined" ? window.navigator.userAgent : "server",
          user_email: profile.email || "",
          user_name: profile.full_name || profile.email || profile.id,
          user_uuid: profile.id,
        })
      }
      if (selectedRelease?.id === release.id) setSelectedRelease(null)
      fetchReleases()
    } catch (err: any) {
      alert("Error deleting release: " + (err?.message || "Failed"))
    }
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4 bg-white p-6 rounded-xl border border-slate-200 shadow-sm">
        <div className="flex items-center gap-3">
          <div className="w-12 h-12 rounded-xl bg-[#001f3f] text-white flex items-center justify-center shadow-sm">
            <Layers className="w-6 h-6" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-2xl font-extrabold text-[#001f3f] tracking-tight">
                Commission Releases
              </h1>
              {isReadOnly && (
                <Badge variant="outline" className="border-indigo-300 bg-indigo-50 text-indigo-700 text-xs">
                  View Only
                </Badge>
              )}
            </div>
            <p className="text-sm text-slate-600">
              Grouped commission voucher releases with combined PDFs and Proof of Transactions (POT).
            </p>
          </div>
        </div>

        <Link href={`/dashboard/${roleSlug}/vouchers`}>
          <Button className="bg-[#001f3f] hover:bg-[#001f3f]/90 text-white font-semibold shadow-sm">
            <Receipt className="w-4 h-4 mr-2" />
            {isReadOnly ? "View Commission Vouchers" : "Select Vouchers to Merge"}
          </Button>
        </Link>
      </div>

      {/* Summary Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5 gap-4">
        <Card className="bg-white border-slate-200 shadow-sm">
          <CardContent className="p-5">
            <p className="text-xs font-bold uppercase tracking-wider text-slate-500">Total Releases</p>
            <p className="text-2xl font-extrabold text-[#001f3f] mt-1">{stats.count}</p>
          </CardContent>
        </Card>
        <Card className="bg-white border-slate-200 shadow-sm">
          <CardContent className="p-5">
            <p className="text-xs font-bold uppercase tracking-wider text-slate-500">Total Gross Comm.</p>
            <p className="text-2xl font-extrabold text-sky-700 mt-1">
              {formatCurrency(stats.totalGross)}
            </p>
          </CardContent>
        </Card>
        <Card className="bg-white border-slate-200 shadow-sm">
          <CardContent className="p-5">
            <p className="text-xs font-bold uppercase tracking-wider text-slate-500">Total Withholding Tax</p>
            <p className="text-2xl font-extrabold text-rose-700 mt-1">
              {stats.totalTax === null ? "—" : formatCurrency(stats.totalTax)}
            </p>
          </CardContent>
        </Card>
        <Card className="bg-white border-slate-200 shadow-sm">
          <CardContent className="p-5">
            <p className="text-xs font-bold uppercase tracking-wider text-slate-500">Total Net Comm.</p>
            <p className="text-2xl font-extrabold text-emerald-700 mt-1">
              {formatCurrency(stats.totalNet)}
            </p>
          </CardContent>
        </Card>
        <Card className="bg-white border-slate-200 shadow-sm">
          <CardContent className="p-5">
            <p className="text-xs font-bold uppercase tracking-wider text-slate-500">Total POT Files</p>
            <p className="text-2xl font-extrabold text-amber-700 mt-1">{stats.totalPots}</p>
          </CardContent>
        </Card>
      </div>

      {/* Search & Filters */}
      <Card className="bg-white border-slate-200 shadow-sm">
        <CardContent className="p-4 space-y-3">
          <div className="flex flex-col md:flex-row gap-3">
            <div className="relative flex-1">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <Input
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                placeholder="Search title, team, team leader, remarks, voucher #, or admin..."
                className="pl-9 bg-white text-[#001f3f] border-slate-300"
              />
            </div>
            {availableTeams.length > 0 && (
              <Select value={filterTeam} onValueChange={setFilterTeam}>
                <SelectTrigger className="w-full md:w-48 bg-white text-[#001f3f] border-slate-300">
                  <SelectValue placeholder="All Teams" />
                </SelectTrigger>
                <SelectContent className="bg-white">
                  <SelectItem value="all">All Teams ({availableTeams.length})</SelectItem>
                  {availableTeams.map((t) => (
                    <SelectItem key={t} value={t}>
                      {t}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
            <Select value={filterStatus} onValueChange={setFilterStatus}>
              <SelectTrigger className="w-full md:w-48 bg-white text-[#001f3f] border-slate-300">
                <SelectValue placeholder="All Statuses" />
              </SelectTrigger>
              <SelectContent className="bg-white">
                <SelectItem value="all">All Statuses</SelectItem>
                <SelectItem value="for_invoice_issuance">For Invoice Issuance</SelectItem>
                <SelectItem value="for_approval">For Approval</SelectItem>
                <SelectItem value="approved">Approved</SelectItem>
              </SelectContent>
            </Select>
            <Select value={filterPotStatus} onValueChange={setFilterPotStatus}>
              <SelectTrigger className="w-full md:w-48 bg-white text-[#001f3f] border-slate-300">
                <SelectValue placeholder="POT / PDF Status" />
              </SelectTrigger>
              <SelectContent className="bg-white">
                <SelectItem value="all">All POT &amp; PDF Status</SelectItem>
                <SelectItem value="has_pot">Has POT Files</SelectItem>
                <SelectItem value="no_pot">Missing POT Files</SelectItem>
                <SelectItem value="has_pdf">Has Combined PDF</SelectItem>
              </SelectContent>
            </Select>
            {role === "super_admin" && availableAreas.length > 0 && (
              <Select value={filterArea} onValueChange={setFilterArea}>
                <SelectTrigger className="w-full md:w-40 bg-white text-[#001f3f] border-slate-300">
                  <SelectValue placeholder="All Areas" />
                </SelectTrigger>
                <SelectContent className="bg-white">
                  <SelectItem value="all">All Areas</SelectItem>
                  {availableAreas.map((a) => (
                    <SelectItem key={a} value={a}>
                      {a}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
            <div className="w-full md:w-36">
              <YearSelect value={filterYear} onValueChange={setFilterYear} />
            </div>
            <div className="w-full md:w-44">
              <MonthMultiSelect
                selectedMonths={filterMonths}
                onMonthsChange={setFilterMonths}
                selectedYear={filterYear}
              />
            </div>
            {activeFilterCount > 0 && (
              <Button
                type="button"
                variant="outline"
                onClick={resetFilters}
                className="border-red-200 text-red-700 hover:bg-red-50 bg-white shrink-0"
              >
                <RotateCcw className="w-3.5 h-3.5 mr-1.5" />
                Reset ({activeFilterCount})
              </Button>
            )}
          </div>
        </CardContent>
      </Card>

      {/* Releases DataTable */}
      <Card className="bg-white border-slate-200 shadow-sm overflow-hidden">
        <CardHeader className="pb-3 border-b border-slate-100">
          <CardTitle className="text-lg font-bold text-[#001f3f]">Commission Releases</CardTitle>
          <CardDescription>
            Click any release row to view its combined PDF, gross/net totals, and Proof of Transactions (POT).
          </CardDescription>
        </CardHeader>
        <CardContent className="p-0">
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow className="bg-[#001f3f] hover:bg-[#001f3f]">
                  <TableHead className="text-white font-semibold">Release Title</TableHead>
                  <TableHead className="text-white font-semibold">Team &amp; Team Leader</TableHead>
                  <TableHead className="text-white font-semibold">Status</TableHead>
                  <TableHead className="text-white font-semibold">Vouchers Included</TableHead>
                  <TableHead className="text-white font-semibold text-right">Total Gross Comm.</TableHead>
                  <TableHead className="text-white font-semibold text-right">Withholding Tax</TableHead>
                  <TableHead className="text-white font-semibold text-right">Total Net Comm.</TableHead>
                  <TableHead className="text-white font-semibold text-center">POT Files</TableHead>
                  <TableHead className="text-white font-semibold">Combined PDF</TableHead>
                  <TableHead className="text-white font-semibold">Created</TableHead>
                  <TableHead className="text-white font-semibold text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {loading ? (
                  <TableRow>
                    <TableCell colSpan={11} className="text-center py-12 text-slate-500">
                      Loading commission releases...
                    </TableCell>
                  </TableRow>
                ) : paginatedReleases.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={11} className="text-center py-12 text-slate-500">
                      No commission releases found. Highlight vouchers on the Vouchers page and click &ldquo;Merge into Release&rdquo;.
                    </TableCell>
                  </TableRow>
                ) : (
                  paginatedReleases.map((r) => (
                    <TableRow
                      key={r.id}
                      id={`release-row-${r.id}`}
                      onClick={() => setSelectedRelease(r)}
                      className={
                        focusActive && focusRelease?.id === r.id
                          ? "cursor-pointer bg-emerald-50 hover:bg-emerald-100/70 [&>td:first-child]:shadow-[inset_4px_0_0_0_#10b981]"
                          : "hover:bg-slate-50 cursor-pointer"
                      }
                    >
                      <TableCell className="font-bold text-[#001f3f]">
                        <div>{r.title}</div>
                        {r.remarks && (
                          <div className="text-xs font-normal text-slate-500 truncate max-w-[240px]">
                            {r.remarks}
                          </div>
                        )}
                      </TableCell>
                      <TableCell>
                        {r.team_name || r.team_leader_name || r.team_leader_email ? (
                          <div className="space-y-0.5 max-w-[220px]">
                            {r.team_name && (
                              <Badge
                                variant="outline"
                                className="text-[11px] font-semibold border-indigo-200 bg-indigo-50 text-indigo-800"
                              >
                                {r.team_name}
                              </Badge>
                            )}
                            {r.team_leader_name && (
                              <div className="text-xs font-medium text-slate-800 truncate">
                                {r.team_leader_name}
                              </div>
                            )}
                            {r.team_leader_email && (
                              <div className="text-[11px] text-slate-500 truncate">
                                {r.team_leader_email}
                              </div>
                            )}
                          </div>
                        ) : (
                          <span className="text-xs text-slate-400">—</span>
                        )}
                      </TableCell>
                      <TableCell onClick={(e) => e.stopPropagation()}>
                        {(() => {
                          const st = normalizeReleaseStatus(r.status)
                          const meta = RELEASE_STATUS_META[st]
                          if (isReadOnly) {
                            return (
                              <Badge variant="outline" className={`text-[11px] font-semibold ${meta.badgeClass}`}>
                                {meta.label}
                              </Badge>
                            )
                          }
                          return (
                            <Select
                              value={st}
                              disabled={updatingStatusId === r.id}
                              onValueChange={(val) => handleStatusChange(r, val as ReleaseStatus)}
                            >
                              <SelectTrigger
                                className={`h-7 text-[11px] font-semibold w-[165px] ${meta.badgeClass}`}
                              >
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent className="bg-white">
                                <SelectItem value="for_invoice_issuance">For Invoice Issuance</SelectItem>
                                <SelectItem value="for_approval">For Approval</SelectItem>
                                <SelectItem value="approved">Approved</SelectItem>
                              </SelectContent>
                            </Select>
                          )
                        })()}
                      </TableCell>
                      <TableCell>
                        {(() => {
                          const all = r.voucher_numbers || []
                          if (all.length === 0) return <span className="text-xs text-slate-400">—</span>
                          // Vouchers matching the search go first, so a search hit is always visible.
                          const vq = focusActive ? "" : normalizeVoucherNo(searchTerm)
                          const isHit = (vn: string) => Boolean(vq) && normalizeVoucherNo(vn).includes(vq)
                          const ordered = [...all.filter(isHit), ...all.filter((vn) => !isHit(vn))]
                          const preview = ordered.slice(0, VOUCHER_PREVIEW_COUNT)
                          const hiddenCount = all.length - preview.length
                          const hiddenHits = ordered.slice(VOUCHER_PREVIEW_COUNT).filter(isHit).length
                          return (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation()
                                setVoucherListFilter("")
                                setVoucherListRelease(r)
                              }}
                              className="group block max-w-[220px] text-left"
                              title={`View all ${all.length} voucher #'s in this release`}
                            >
                              <span className="flex flex-wrap gap-1">
                                {preview.map((vn, idx) => (
                                  <span
                                    key={`${vn}-${idx}`}
                                    className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-semibold ${
                                      isHit(vn)
                                        ? "border-amber-400 bg-amber-100 text-amber-900"
                                        : "border-sky-300 bg-sky-50 text-sky-800"
                                    }`}
                                  >
                                    #{vn}
                                  </span>
                                ))}
                                {hiddenCount > 0 && (
                                  <span className="inline-flex items-center rounded-full border border-dashed border-sky-400 bg-white px-2 py-0.5 text-[11px] font-semibold text-sky-700 group-hover:bg-sky-50">
                                    +{hiddenCount} more
                                    {hiddenHits > 0 ? ` (${hiddenHits} match)` : ""}
                                  </span>
                                )}
                              </span>
                              <span className="mt-1 block text-[11px] font-semibold text-sky-700 group-hover:underline">
                                {all.length} voucher{all.length === 1 ? "" : "s"} · View all
                              </span>
                            </button>
                          )
                        })()}
                      </TableCell>
                      <TableCell className="text-right font-bold text-[#001f3f]">
                        {formatCurrency(r.total_gross_comm)}
                      </TableCell>
                      <TableCell className="text-right font-semibold text-rose-700">
                        {(() => {
                          const tax = releaseTax(r)
                          return tax === null ? "—" : formatCurrency(tax)
                        })()}
                      </TableCell>
                      <TableCell className="text-right font-extrabold text-emerald-700">
                        {formatCurrency(r.total_net_comm)}
                      </TableCell>
                      <TableCell className="text-center">
                        <Badge variant="outline" className="text-xs border-slate-300 text-slate-700">
                          {r.pot_files?.length || 0} file(s)
                        </Badge>
                      </TableCell>
                      <TableCell onClick={(e) => e.stopPropagation()}>
                        {r.combined_pdf_url ? (
                          <a
                            href={formatS3Url(r.combined_pdf_url)}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 text-xs font-semibold text-[#0284c7] hover:underline bg-sky-50 px-2.5 py-1 rounded border border-sky-200"
                          >
                            <FileText className="w-3.5 h-3.5" />
                            <span>View PDF</span>
                            <ExternalLink className="w-3 h-3" />
                          </a>
                        ) : (
                          <span className="text-xs text-slate-400">No PDF</span>
                        )}
                      </TableCell>
                      <TableCell className="text-xs text-slate-600">
                        {r.created_at ? format(new Date(r.created_at), "MMM dd, yyyy") : "-"}
                        {r.created_by_name && (
                          <div className="text-[10px] text-slate-400">{r.created_by_name}</div>
                        )}
                      </TableCell>
                      <TableCell className="text-right" onClick={(e) => e.stopPropagation()}>
                        <div className="flex items-center justify-end gap-1.5">
                          {!isReadOnly && (
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => setEmailModalRelease(r)}
                              className="h-7 text-xs border-sky-500 text-sky-700 hover:bg-sky-50 bg-white"
                              title="Send release documents to team via email"
                            >
                              <Mail className="w-3.5 h-3.5 mr-1" />
                              Email
                              {(r.email_history?.length || 0) > 0 && (
                                <span className="ml-1 rounded-full bg-sky-100 px-1.5 text-[10px] font-bold text-sky-800">
                                  {r.email_history?.length}
                                </span>
                              )}
                            </Button>
                          )}
                          {!isReadOnly && (
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={(e) => {
                                e.stopPropagation()
                                setEditRelease(r)
                              }}
                              className="h-7 text-xs border-slate-300 text-slate-700 bg-white"
                            >
                              <Pencil className="w-3.5 h-3.5 mr-1" />
                              Edit
                            </Button>
                          )}
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => setSelectedRelease(r)}
                            className="h-7 text-xs border-[#001f3f] text-[#001f3f] bg-white"
                          >
                            <Eye className="w-3.5 h-3.5 mr-1" />
                            Open
                          </Button>
                          {!isReadOnly && (
                            <Button
                              size="icon"
                              variant="ghost"
                              onClick={(e) => handleDeleteRelease(r, e)}
                              className="h-7 w-7 text-red-500 hover:text-red-700"
                            >
                              <Trash2 className="w-4 h-4" />
                            </Button>
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </div>
          {!loading && (
            <DataTablePagination
              totalItems={filteredReleases.length}
              currentPage={currentPage}
              pageSize={pageSize}
              onPageChange={setCurrentPage}
              onPageSizeChange={setPageSize}
              itemLabel="releases"
            />
          )}
        </CardContent>
      </Card>

      {/* Hidden POT File Input */}
      <input
        ref={potInputRef}
        type="file"
        multiple
        accept="image/*,application/pdf,.xls,.xlsx,.csv,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv"
        className="hidden"
        onChange={(e) => handleAddPotFiles(e.target.files)}
      />

      {/* All voucher #'s in one release */}
      <Dialog
        open={Boolean(voucherListRelease)}
        onOpenChange={(o) => {
          if (!o) {
            setVoucherListRelease(null)
            setVoucherListFilter("")
          }
        }}
      >
        <DialogContent className="max-w-2xl max-h-[85vh] overflow-hidden flex flex-col bg-white text-[#0f172a]">
          {voucherListRelease &&
            (() => {
              const all = voucherListRelease.voucher_numbers || []
              const fq = normalizeVoucherNo(voucherListFilter)
              const pageQ = focusActive ? "" : normalizeVoucherNo(searchTerm)
              const shown = all
                .map((vn, idx) => ({ vn, idx }))
                .filter(({ vn }) => !fq || normalizeVoucherNo(vn).includes(fq))
              return (
                <>
                  <DialogHeader>
                    <DialogTitle className="text-[#001f3f]">
                      Vouchers in &ldquo;{voucherListRelease.title}&rdquo;
                    </DialogTitle>
                    <DialogDescription>
                      {all.length} voucher{all.length === 1 ? "" : "s"} · Gross{" "}
                      {formatCurrency(voucherListRelease.total_gross_comm)}
                      {releaseTax(voucherListRelease) !== null &&
                        ` · Withholding tax ${formatCurrency(releaseTax(voucherListRelease) || 0)}`}{" "}
                      · Net{" "}
                      {formatCurrency(voucherListRelease.total_net_comm)}
                    </DialogDescription>
                  </DialogHeader>

                  <div className="flex flex-col sm:flex-row gap-2">
                    <div className="relative flex-1">
                      <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                      <Input
                        value={voucherListFilter}
                        onChange={(e) => setVoucherListFilter(e.target.value)}
                        placeholder="Find a voucher # in this release..."
                        className="pl-9 bg-white text-[#001f3f] border-slate-300"
                      />
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      className="border-slate-300 bg-white text-[#001f3f]"
                      onClick={async () => {
                        const text = all.map((vn) => `#${vn}`).join(", ")
                        try {
                          await navigator.clipboard.writeText(text)
                          toast.success(`Copied ${all.length} voucher #'s`)
                        } catch {
                          toast.error("Could not copy to the clipboard")
                        }
                      }}
                    >
                      <Copy className="w-4 h-4 mr-1.5" />
                      Copy all
                    </Button>
                  </div>

                  <div className="min-h-0 flex-1 overflow-y-auto rounded-md border border-slate-200 bg-slate-50/60 p-3">
                    {shown.length === 0 ? (
                      <p className="py-6 text-center text-sm text-slate-500">
                        No voucher # in this release matches &ldquo;{voucherListFilter.trim()}&rdquo;.
                      </p>
                    ) : (
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                        {shown.map(({ vn, idx }) => {
                          const hit = Boolean(pageQ) && normalizeVoucherNo(vn).includes(pageQ)
                          return (
                            <div
                              key={`${vn}-${idx}`}
                              className={`flex items-center gap-1.5 rounded-md border px-2 py-1.5 text-sm font-semibold ${
                                hit
                                  ? "border-amber-400 bg-amber-100 text-amber-900"
                                  : "border-sky-200 bg-white text-sky-800"
                              }`}
                            >
                              <span className="w-6 shrink-0 text-right text-[10px] font-normal text-slate-400">
                                {idx + 1}.
                              </span>
                              <span className="truncate">#{vn}</span>
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-xs text-slate-500">
                      {fq ? `Showing ${shown.length} of ${all.length}` : `${all.length} total`}
                      {pageQ && all.some((vn) => normalizeVoucherNo(vn).includes(pageQ))
                        ? " · highlighted = matches your search"
                        : ""}
                    </p>
                    <div className="flex flex-wrap gap-2">
                      {!isReadOnly && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="border-slate-300 bg-white text-[#001f3f]"
                          onClick={() => {
                            const rel = voucherListRelease
                            setVoucherListRelease(null)
                            setVoucherListFilter("")
                            // let this dialog close before the edit dialog opens
                            window.setTimeout(() => setEditRelease(rel), 60)
                          }}
                        >
                          <Pencil className="w-4 h-4 mr-1.5" />
                          Add / remove vouchers
                        </Button>
                      )}
                      <Button
                        type="button"
                        size="sm"
                        className="bg-[#001f3f] text-white hover:bg-[#00326a]"
                        onClick={() => {
                          const rel = voucherListRelease
                          setVoucherListRelease(null)
                          setVoucherListFilter("")
                          // let this dialog close before the details dialog opens
                          window.setTimeout(() => setSelectedRelease(rel), 60)
                        }}
                      >
                        <Eye className="w-4 h-4 mr-1.5" />
                        Open release
                      </Button>
                    </div>
                  </div>
                </>
              )
            })()}
        </DialogContent>
      </Dialog>

      {/* Release Details Modal (matching screenshot layout) */}
      <Dialog open={Boolean(selectedRelease)} onOpenChange={(o) => !o && setSelectedRelease(null)}>
        <DialogContent className="max-w-4xl max-h-[92vh] overflow-y-auto bg-white text-[#0f172a]">
          {selectedRelease && (
            <div className="space-y-5">
              <DialogHeader className="sr-only">
                <DialogTitle>{selectedRelease.title}</DialogTitle>
              </DialogHeader>

              {/* Top Action Bar: VIEW PDF | + ADD POT */}
              <div className="flex flex-wrap items-center">
                <div className="inline-flex rounded border border-red-200 overflow-hidden bg-white">
                  <button
                    type="button"
                    onClick={() => {
                      if (selectedRelease.combined_pdf_url) {
                        window.open(formatS3Url(selectedRelease.combined_pdf_url), "_blank")
                      } else {
                        alert("No combined PDF attached to this release.")
                      }
                    }}
                    className={`inline-flex items-center gap-1.5 px-4 py-2 text-xs font-bold tracking-wide text-red-600 hover:bg-red-50 ${!isReadOnly ? "border-r border-red-200" : ""} transition-colors`}
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    VIEW PDF
                  </button>
                  {!isReadOnly && (
                    <button
                      type="button"
                      disabled={uploadingPot}
                      onClick={() => potInputRef.current?.click()}
                      className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-bold tracking-wide text-red-600 hover:bg-red-50 transition-colors disabled:opacity-50"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      {uploadingPot ? "UPLOADING..." : "ADD POT"}
                    </button>
                  )}
                </div>
                {(selectedRelease.combined_pdf_url || (selectedRelease.pot_files?.length || 0) > 0) && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      const files = [
                        ...(selectedRelease.combined_pdf_url
                          ? [{ url: selectedRelease.combined_pdf_url, name: `${selectedRelease.title || "Release"}_Combined.pdf` }]
                          : []),
                        ...(selectedRelease.pot_files || []).map((pf, idx) => ({
                          url: pf.url,
                          name: `POT_${idx + 1}_${decodeURIComponent(pf.url.split("?")[0].split("/").pop() || "file")}`,
                        })),
                      ]
                      downloadAttachmentsAsZip(files, `${selectedRelease.title || "Release"}_attachments`).catch(
                        (err) => alert("Error downloading attachments: " + (err?.message || "Failed"))
                      )
                    }}
                    className="ml-2 h-8 text-xs border-[#001f3f] text-[#001f3f] bg-white hover:bg-slate-100 font-semibold"
                  >
                    <Download className="w-3.5 h-3.5 mr-1.5" />
                    Download All (
                    {(selectedRelease.combined_pdf_url ? 1 : 0) + (selectedRelease.pot_files?.length || 0)})
                  </Button>
                )}
                {!isReadOnly && (
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => setEmailModalRelease(selectedRelease)}
                    className="ml-2 h-8 text-xs bg-[#001f3f] hover:bg-[#003366] text-white font-semibold"
                  >
                    <Mail className="w-3.5 h-3.5 mr-1.5" />
                    Send to Team ({selectedRelease.email_history?.length || 0})
                  </Button>
                )}
                {!isReadOnly && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => setEditRelease(selectedRelease)}
                    className="ml-2 h-8 text-xs border-slate-300 text-slate-700 bg-white hover:bg-slate-100 font-semibold"
                  >
                    <Pencil className="w-3.5 h-3.5 mr-1.5" />
                    Edit Release
                  </Button>
                )}
              </div>

              {/* Status Bar inside Details Modal */}
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5">
                <div className="text-xs font-semibold text-slate-600">Release Status</div>
                {(() => {
                  const st = normalizeReleaseStatus(selectedRelease.status)
                  const meta = RELEASE_STATUS_META[st]
                  if (isReadOnly) {
                    return (
                      <Badge variant="outline" className={`text-xs font-semibold ${meta.badgeClass}`}>
                        {meta.label}
                      </Badge>
                    )
                  }
                  return (
                    <Select
                      value={st}
                      disabled={updatingStatusId === selectedRelease.id}
                      onValueChange={(val) => handleStatusChange(selectedRelease, val as ReleaseStatus)}
                    >
                      <SelectTrigger className={`h-8 text-xs font-semibold w-[195px] ${meta.badgeClass}`}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent className="bg-white">
                        <SelectItem value="for_invoice_issuance">For Invoice Issuance</SelectItem>
                        <SelectItem value="for_approval">For Approval</SelectItem>
                        <SelectItem value="approved">Approved</SelectItem>
                      </SelectContent>
                    </Select>
                  )
                })()}
              </div>

              {/* Title Box */}
              <div className="relative border border-slate-300 rounded px-3.5 py-2.5 bg-white">
                <span className="absolute -top-2.5 left-2.5 bg-white px-1 text-[11px] font-medium text-slate-500">
                  Title
                </span>
                <div className="text-sm font-medium text-slate-900">{selectedRelease.title}</div>
                {selectedRelease.remarks && (
                  <div className="text-xs text-slate-500 mt-1">{selectedRelease.remarks}</div>
                )}
              </div>

              {/* Team & Team Leader Box (if present) */}
              {(selectedRelease.team_name ||
                selectedRelease.team_leader_name ||
                selectedRelease.team_leader_email) && (
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 rounded-lg border border-indigo-200 bg-indigo-50/50 px-3.5 py-2.5 text-xs">
                  <div>
                    <span className="text-[11px] font-semibold uppercase tracking-wide text-indigo-700 block">
                      Team
                    </span>
                    <span className="font-semibold text-[#001f3f]">
                      {selectedRelease.team_name || "—"}
                    </span>
                  </div>
                  <div>
                    <span className="text-[11px] font-semibold uppercase tracking-wide text-indigo-700 block">
                      Team Leader
                    </span>
                    <span className="font-medium text-slate-800">
                      {selectedRelease.team_leader_name || "—"}
                    </span>
                  </div>
                  <div>
                    <span className="text-[11px] font-semibold uppercase tracking-wide text-indigo-700 block">
                      Team Leader Email
                    </span>
                    <span className="text-slate-700 break-all">
                      {selectedRelease.team_leader_email || "—"}
                    </span>
                  </div>
                </div>
              )}

              {/* Total Gross Comm., Withholding Tax & Total Net Comm. */}
              <div className="flex flex-wrap items-start gap-10 pt-1">
                <div>
                  <div className="text-sm text-slate-600">Total Gross Comm.</div>
                  <div className="text-2xl font-normal text-slate-900 mt-0.5">
                    {formatCurrency(selectedRelease.total_gross_comm)}
                  </div>
                </div>
                <div>
                  <div className="text-sm text-slate-600">Withholding Tax</div>
                  <div className="text-2xl font-normal text-slate-900 mt-0.5">
                    {(() => {
                      const tax = releaseTax(selectedRelease)
                      return tax === null ? "—" : formatCurrency(tax)
                    })()}
                  </div>
                </div>
                <div>
                  <div className="text-sm text-slate-600">Total Net Comm.</div>
                  <div className="text-2xl font-normal text-slate-900 mt-0.5">
                    {formatCurrency(selectedRelease.total_net_comm)}
                  </div>
                </div>
              </div>

              {/* Proof of Transactions Table */}
              <div className="space-y-2 pt-1">
                <h3 className="text-base font-medium text-slate-800">Proof of Transactions</h3>
                <div className="border-t border-slate-200 overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow className="hover:bg-transparent border-b border-slate-200">
                        <TableHead className="text-slate-900 font-bold w-48">Admin</TableHead>
                        <TableHead className="text-slate-900 font-bold">Filename</TableHead>
                        <TableHead className="text-slate-900 font-bold text-right w-40">
                          Actions
                        </TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {!selectedRelease.pot_files || selectedRelease.pot_files.length === 0 ? (
                        <TableRow>
                          <TableCell colSpan={3} className="text-center py-8 text-sm text-slate-400">
                            No Proof of Transactions uploaded yet. Click &ldquo;+ ADD POT&rdquo; to upload.
                          </TableCell>
                        </TableRow>
                      ) : (
                        selectedRelease.pot_files.map((pot) => (
                          <TableRow key={pot.id} className="border-b border-slate-100">
                            <TableCell className="text-sm text-slate-800 align-middle">
                              {pot.admin_name || "Admin"}
                            </TableCell>
                            <TableCell className="text-sm text-slate-700 align-middle max-w-[340px] truncate">
                              {pot.filename || pot.url}
                            </TableCell>
                            <TableCell className="text-right align-middle">
                              <div className="inline-flex rounded overflow-hidden border border-red-200">
                                {!isReadOnly && (
                                  <button
                                    type="button"
                                    onClick={() => handleDeletePotFile(pot.id)}
                                    className="px-3.5 py-1.5 text-xs font-medium text-red-600 bg-white hover:bg-red-50 border-r border-red-200 transition-colors"
                                  >
                                    Delete
                                  </button>
                                )}
                                <a
                                  href={formatS3Url(pot.url)}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="px-4 py-1.5 text-xs font-medium text-white bg-red-600 hover:bg-red-700 transition-colors"
                                >
                                  View
                                </a>
                              </div>
                            </TableCell>
                          </TableRow>
                        ))
                      )}
                    </TableBody>
                  </Table>
                </div>
              </div>

              {/* Status Change History */}
              <div className="space-y-2 pt-2 border-t border-slate-200">
                <h3 className="text-sm font-bold text-[#001f3f] flex items-center gap-1.5">
                  <History className="w-4 h-4 text-[#3c8dbc]" />
                  Status Change History ({selectedRelease.status_history?.length || 0})
                </h3>
                {!selectedRelease.status_history || selectedRelease.status_history.length === 0 ? (
                  <p className="text-xs text-slate-400">No status changes recorded yet.</p>
                ) : (
                  <div className="space-y-1.5 max-h-44 overflow-y-auto">
                    {selectedRelease.status_history.map((sh) => {
                      const fromLabel =
                        RELEASE_STATUS_META[normalizeReleaseStatus(sh.from_status)]?.label || sh.from_status
                      const toLabel =
                        RELEASE_STATUS_META[normalizeReleaseStatus(sh.to_status)]?.label || sh.to_status
                      return (
                        <div
                          key={sh.id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-xs"
                        >
                          <div>
                            <span className="font-semibold text-slate-700">{sh.changed_by_name}</span>{" "}
                            changed status from{" "}
                            <span className="font-medium text-slate-600">{fromLabel}</span> →{" "}
                            <span className="font-bold text-[#001f3f]">{toLabel}</span>
                          </div>
                          <span className="text-[11px] text-slate-500">
                            {sh.changed_at ? new Date(sh.changed_at).toLocaleString() : ""}
                          </span>
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>

              {/* Sent Email History */}
              <div className="space-y-2 pt-2 border-t border-slate-200">
                <h3 className="text-sm font-bold text-[#001f3f] flex items-center gap-1.5">
                  <Mail className="w-4 h-4 text-[#3c8dbc]" />
                  Sent Email History ({selectedRelease.email_history?.length || 0})
                </h3>
                {!selectedRelease.email_history || selectedRelease.email_history.length === 0 ? (
                  <p className="text-xs text-slate-400">No emails sent for this release yet.</p>
                ) : (
                  <div className="space-y-2 max-h-52 overflow-y-auto">
                    {selectedRelease.email_history.map((eh) => (
                      <div
                        key={eh.id}
                        className="rounded-md border border-slate-200 bg-slate-50 p-3 text-xs space-y-1"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-bold text-[#001f3f]">{eh.subject}</span>
                          <span className="text-[11px] text-slate-500">
                            {eh.sent_at ? new Date(eh.sent_at).toLocaleString() : ""}
                          </span>
                        </div>
                        <div className="text-slate-700">
                          <span className="font-semibold">Sent By:</span> {eh.sender_user_name}{" "}
                          <span className="text-slate-500">
                            (SMTP: <strong className="text-emerald-700">{eh.sent_from_email}</strong>)
                          </span>
                        </div>
                        <div className="text-slate-700">
                          <span className="font-semibold">To:</span>{" "}
                          {eh.to_name ? `${eh.to_name} ` : ""}
                          &lt;{(eh.to_emails || []).join(", ")}&gt;
                          {eh.cc_emails && eh.cc_emails.length > 0 && (
                            <span className="text-slate-500"> · CC: {eh.cc_emails.join(", ")}</span>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                          {eh.accepted_emails && eh.accepted_emails.length > 0 && (
                            <Badge
                              variant="outline"
                              className="text-[10px] bg-emerald-50 border-emerald-200 text-emerald-800"
                            >
                              SMTP Accepted ({eh.accepted_emails.length})
                            </Badge>
                          )}
                          {eh.saved_to_sent && (
                            <Badge
                              variant="outline"
                              className="text-[10px] bg-sky-50 border-sky-200 text-sky-800"
                            >
                              Saved to Hostinger Sent
                            </Badge>
                          )}
                          {eh.rejected_emails && eh.rejected_emails.length > 0 && (
                            <Badge
                              variant="outline"
                              className="text-[10px] bg-red-50 border-red-200 text-red-700"
                            >
                              Rejected: {eh.rejected_emails.join(", ")}
                            </Badge>
                          )}
                        </div>
                        {eh.attachments_sent && eh.attachments_sent.length > 0 && (
                          <div className="flex flex-wrap gap-1 pt-0.5">
                            {eh.attachments_sent.map((att, idx) => (
                              <Badge
                                key={`${att}-${idx}`}
                                variant="outline"
                                className="text-[10px] bg-white border-slate-300 text-slate-700"
                              >
                                <Paperclip className="w-2.5 h-2.5 mr-1" />
                                {att}
                              </Badge>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* Send Commission Release Email Modal */}
      {!isReadOnly && (
        <SendCommissionReleaseEmailModal
          open={Boolean(emailModalRelease)}
          release={emailModalRelease}
          onClose={() => setEmailModalRelease(null)}
          onEmailSent={(releaseId, updatedHistory) => {
            setReleases((prev) =>
              prev.map((item) =>
                item.id === releaseId ? { ...item, email_history: updatedHistory } : item
              )
            )
            setSelectedRelease((prev) =>
              prev && prev.id === releaseId ? { ...prev, email_history: updatedHistory } : prev
            )
          }}
        />
      )}

      {/* Edit Release (title, team, team leader + email, area, remarks) */}
      {!isReadOnly && (
        <EditCommissionReleaseModal
          release={editRelease}
          areaOptions={availableAreas}
          otherReleasesByVoucher={releasesByVoucher}
          onClose={() => setEditRelease(null)}
          onSaved={handleReleaseEdited}
        />
      )}
    </div>
  )
}
