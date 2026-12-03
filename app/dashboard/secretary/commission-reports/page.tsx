"use client"

import type React from "react"

import { useState, useEffect } from "react"
import { supabase } from "@/lib/supabase/client"
import { ProtectedRoute } from "@/components/protected-route"
import { DashboardHeader } from "@/components/dashboard-header"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import {
  Pagination,
  PaginationContent,
  PaginationItem,
  PaginationLink,
  PaginationNext,
  PaginationPrevious,
} from "@/components/ui/pagination"
import {
  Search,
  FileText,
  Calendar,
  User,
  Hash,
  CheckCircle,
  X,
  Upload,
  Download,
  ChevronLeft,
  ChevronRight,
  FolderOpen,
} from "lucide-react"
import {
  OverallCommissionAttachmentsModal,
  parseCommissionAttachments,
} from "@/components/commission-attachments-modals"
import { CommissionReportViewModal } from "@/components/commission-report-view-modal"
import { CommissionEditModal } from "@/components/commission-edit-modal"
import { useAuth } from "@/contexts/auth-context"
import { logNotification } from "@/utils/logNotification"
import { format } from "date-fns"
import { CommissionReportsExportModal } from "@/components/commission-reports-export-modal"
import { ColumnVisibilityControl } from "@/components/column-visibility-control"
import * as XLSX from "xlsx"
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { useRouter } from "next/navigation"
import { SortableTableHead, sortData } from "@/components/ui/sortable-header"
import { safeParseArray, safeFormatDate } from "@/lib/safe-parse"
import {
  fetchCommissionReportSummaries,
  EMPTY_REPORT_SUMMARY,
  formatPHPCompact,
  type CommissionReportSummary,
} from "@/lib/commission-report-enrichment"

interface CommissionReport {
  uuid: string
  report_number: number
  sales_uuids: string[]
  created_by: string
  created_at: string
  updated_at: string
  deleted_at: string
  remarks: string
  status: string
  accounting_pot: string | null
  secretary_pot: string | null
  history: Array<{
    action: string
    remarks: string
    user_id: string
    timestamp: string
    user_name: string
  }>
  user_profiles?: {
    full_name: string
    assigned_area: string
  }
  _attachmentType?: "secretary" | "accounting"
  summary?: CommissionReportSummary
  developer_display?: string
  agents_display?: string
  clients_display?: string
  total_commission?: number
  total_net_commission?: number
}

interface SalesData {
  id: string
  tax_month: string
  tin: string
  name: string
  type: string
  substreet_street_brgy: string
  district_city_zip: string
  gross_taxable: number
  invoice_number: string
  tax_type: string
  pickup_date: string
  total_actual_amount: number
  sale_type: string
  remarks: string
  created_at: string
}

export default function SecretaryCommissionReportsPage() {
  const { profile } = useAuth()
  const router = useRouter()
  const [reports, setReports] = useState<CommissionReport[]>([])
  const [loading, setLoading] = useState(false)
  const [searchTerm, setSearchTerm] = useState("")
  const [statusFilter, setStatusFilter] = useState("all")
  const [currentPage, setCurrentPage] = useState(1)
  const [recordsPerPage, setRecordsPerPage] = useState(10)
  const [totalRecords, setTotalRecords] = useState(0)
  const [sortField, setSortField] = useState<string>("created_at")
  const [sortDirection, setSortDirection] = useState<"asc" | "desc">("desc")

  const handleSort = (field: string) => {
    if (sortField === field) {
      setSortDirection(sortDirection === "asc" ? "desc" : "asc")
    } else {
      setSortField(field)
      setSortDirection("asc")
    }
    setCurrentPage(1)
  }
  const [selectedReport, setSelectedReport] = useState<CommissionReport | null>(null)
  const [viewModalOpen, setViewModalOpen] = useState(false)
  const [attachmentsModalOpen, setAttachmentsModalOpen] = useState(false)
  const [selectedAttachmentsReport, setSelectedAttachmentsReport] = useState<CommissionReport | null>(null)
  const [overallAttachmentsModalOpen, setOverallAttachmentsModalOpen] = useState(false)
  const [selectedOverallReport, setSelectedOverallReport] = useState<CommissionReport | null>(null)
  const [uploadModalOpen, setUploadModalOpen] = useState(false)
  const [uploadReport, setUploadReport] = useState<CommissionReport | null>(null)
  const [uploadCategory, setUploadCategory] = useState<string>("proof_of_transfer")
  const [selectedFiles, setSelectedFiles] = useState<Array<{ file: File; category: string }>>([])
  const [uploadError, setUploadError] = useState<string | null>(null)
  const [uploading, setUploading] = useState(false)
  const [editModalOpen, setEditModalOpen] = useState(false)
  const [editReport, setEditReport] = useState<CommissionReport | null>(null)
  const [columnVisibility, setColumnVisibility] = useState([
    { key: "report_number", label: "Report #", visible: true },
    { key: "developer", label: "Developer", visible: true },
    { key: "agents_clients", label: "Agents & Clients", visible: true },
    { key: "commission_totals", label: "Commission (Net / Gross)", visible: true },
    { key: "created_by", label: "Created By", visible: true },
    { key: "created_date", label: "Created Date", visible: true },
    { key: "status", label: "Status", visible: true },
    { key: "sales_count", label: "Sales Count", visible: true },
    { key: "accounting_attachments", label: "Accounting Attachments", visible: true },
    { key: "secretary_attachments", label: "Secretary Attachments", visible: true },
    { key: "overall_attachments", label: "Overall Attachments", visible: true },
    { key: "remarks", label: "Remarks", visible: true },
    { key: "actions", label: "Actions", visible: true },
  ])
  const [salesBreakdownOpen, setSalesBreakdownOpen] = useState(false)
  const [selectedSalesData, setSelectedSalesData] = useState<SalesData[]>([])
  const [breakdownSortField, setBreakdownSortField] = useState<string>("tin")
  const [breakdownSortDirection, setBreakdownSortDirection] = useState<"asc" | "desc">("asc")
  const [loadingSalesData, setLoadingSalesData] = useState(false)
  const [selectedReportForSales, setSelectedReportForSales] = useState<CommissionReport | null>(null)
  const [lightboxOpen, setLightboxOpen] = useState(false)
  const [lightboxImages, setLightboxImages] = useState<Array<{ name: string; url: string }>>([])
  const [currentImageIndex, setCurrentImageIndex] = useState(0)
  const [zoom, setZoom] = useState(1)
  const [rotation, setRotation] = useState(0)

  const statusOptions = [
    { value: "new", label: "New" },
    { value: "ongoing_verification", label: "Ongoing Verification" },
    { value: "for_approval", label: "For Approval" },
    { value: "approved", label: "Approved" },
    { value: "cancelled", label: "Cancelled" },
    { value: "for_testing", label: "For Testing" },
  ]

  useEffect(() => {
    const fetchReports = async () => {
      if (!profile?.assigned_area) {
        setReports([])
        setTotalRecords(0)
        setLoading(false)
        return
      }

      setLoading(true)

      try {
        // Fetch user profiles, breakdown summaries, and commission reports in parallel
        const [{ data: profilesData }, summaryMap, { data: allReports, error }] = await Promise.all([
          supabase.from("user_profiles").select("id, auth_user_id, full_name, assigned_area"),
          fetchCommissionReportSummaries(supabase),
          supabase
            .from("commission_report")
            .select("*", { count: "exact" })
            .is("deleted_at", null)
            .order("created_at", { ascending: false })
            .limit(50000),
        ])

        const profileMap = new Map<string, { full_name: string; assigned_area: string }>()
        profilesData?.forEach((p) => {
          if (p.id) profileMap.set(p.id, { full_name: p.full_name || "", assigned_area: p.assigned_area || "" })
          if (p.auth_user_id) profileMap.set(p.auth_user_id, { full_name: p.full_name || "", assigned_area: p.assigned_area || "" })
        })

        if (error) {
          console.error("Error fetching reports:", error)
          setReports([])
          setTotalRecords(0)
          setLoading(false)
          return
        }

        const enrichedReports = (allReports || []).map((report) => {
          const summary = summaryMap.get(report.uuid) || EMPTY_REPORT_SUMMARY
          return {
            ...report,
            user_profiles: profileMap.get(report.created_by) || { full_name: "Unknown User", assigned_area: "Unknown" },
            summary,
            developer_display: summary.developer_display,
            agents_display: summary.agents_display,
            clients_display: summary.clients_display,
            total_commission: summary.total_commission,
            total_net_commission: summary.total_net_commission,
          }
        })

        let filteredReports = enrichedReports.filter(
          (report) => report.user_profiles?.assigned_area === profile.assigned_area,
        )

        if (searchTerm.trim()) {
          const q = searchTerm.trim().toLowerCase()
          filteredReports = filteredReports.filter(
            (report) =>
              report.report_number?.toString().includes(q) ||
              report.remarks?.toLowerCase().includes(q) ||
              report.developer_display?.toLowerCase().includes(q) ||
              report.agents_display?.toLowerCase().includes(q) ||
              report.clients_display?.toLowerCase().includes(q) ||
              report.user_profiles?.full_name?.toLowerCase().includes(q),
          )
        }

        if (statusFilter !== "all") {
          filteredReports = filteredReports.filter((report) => report.status === statusFilter)
        }

        // Apply field sorting across all filtered records
        filteredReports = sortData(filteredReports, sortField, sortDirection)

        const totalFilteredRecords = filteredReports.length
        const from = (currentPage - 1) * recordsPerPage
        const to = from + recordsPerPage
        const paginatedReports = filteredReports.slice(from, to)

        setTotalRecords(totalFilteredRecords)
        setReports(paginatedReports)
      } catch (error) {
        console.error("Error in fetchReports:", error)
        setReports([])
        setTotalRecords(0)
      } finally {
        setLoading(false)
      }
    }

    if (profile) {
      fetchReports()
    }
  }, [currentPage, recordsPerPage, searchTerm, statusFilter, profile, sortField, sortDirection])

  const getStatusBadge = (status: string) => {
    const colorMap: Record<string, { color: string; bg: string; label: string }> = {
      new: { color: "#fff", bg: "#6c757d", label: "New" },
      ongoing_verification: {
        color: "#fff",
        bg: "#0074d9",
        label: "Ongoing Verification",
      },
      for_approval: { color: "#fff", bg: "#ff851b", label: "For Approval" },
      approved: { color: "#fff", bg: "#2ecc40", label: "Approved" },
      cancelled: { color: "#fff", bg: "#ee3433", label: "Cancelled" },
      for_testing: { color: "#fff", bg: "#b10dc9", label: "For Testing" },
    }
    const key = (status || "").toLowerCase().replace(/ /g, "_")
    const config = colorMap[key] || {
      color: "#fff",
      bg: "#6c757d",
      label: status,
    }
    return (
      <span
        style={{
          background: config.bg,
          color: config.color,
          borderRadius: 6,
          padding: "2px 10px",
          fontWeight: 500,
          fontSize: 13,
          whiteSpace: "nowrap",
          display: "inline-block",
        }}
      >
        {config.label}
      </span>
    )
  }

  const separateAttachments = (attachments: any) => {
    const safeList = safeParseArray(attachments)
    const pdfs = safeList.filter((file) => {
      if (!file) return false
      const name = typeof file === "string" ? file.toLowerCase() : String(file.name || file.url || "").toLowerCase()
      return name.endsWith(".pdf")
    })
    const images = safeList.filter((file) => {
      if (!file) return false
      const name = typeof file === "string" ? file.toLowerCase() : String(file.name || file.url || "").toLowerCase()
      return (
        name.endsWith(".jpg") ||
        name.endsWith(".jpeg") ||
        name.endsWith(".png") ||
        name.endsWith(".gif") ||
        name.endsWith(".webp")
      )
    })
    return { pdfs, images }
  }

  const openImageLightbox = (images: any[], startIndex = 0) => {
    setLightboxImages(images)
    setCurrentImageIndex(startIndex)
    setZoom(1)
    setRotation(0)
    setLightboxOpen(true)
  }

  const nextImage = () => {
    setCurrentImageIndex((prev) => (prev + 1) % lightboxImages.length)
  }

  const prevImage = () => {
    setCurrentImageIndex((prev) => (prev - 1 + lightboxImages.length) % lightboxImages.length)
  }

  function AttachmentsModal({ report, onClose }) {
    const [page, setPage] = useState(1)
    const [perPage, setPerPage] = useState(5)

    const allAttachments =
      report._attachmentType === "secretary"
        ? safeParseArray(report.secretary_pot)
        : safeParseArray(report.accounting_pot)

    const attachments = allAttachments.filter((file) => {
      if (!file) return false
      const name = typeof file === "string" ? file.toLowerCase() : String(file.name || file.url || "").toLowerCase()
      return name.endsWith(".pdf")
    })

    const total = attachments.length
    const totalPages = Math.max(1, Math.ceil(total / perPage))
    const paged = attachments.slice((page - 1) * perPage, page * perPage)

    async function handleDeleteAttachment(globalIdx: number) {
      if (!report || !report.uuid) return
      if (!window.confirm("Are you sure you want to delete this attachment?")) return

      const fileToDelete = attachments[globalIdx]
      if (!fileToDelete?.url) {
        alert("File URL missing.")
        return
      }

      try {
        const res = await fetch("/api/delete-from-s3-secretary", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url: fileToDelete.url }),
        })
        const result = await res.json()
        if (!res.ok) {
          throw new Error(result.error || "Failed to delete file from S3.")
        }
      } catch (err) {
        alert("Failed to delete file from S3.")
        return
      }

      const updated = [...attachments]
      updated.splice(globalIdx, 1)

      const { error } = await supabase
        .from("commission_report")
        .update({
          secretary_pot: JSON.stringify(updated),
          updated_at: new Date().toISOString(),
        })
        .eq("uuid", report.uuid)

      if (error) {
        alert("Failed to update database after S3 delete.")
        return
      }

      await logNotification(supabase, {
        action: "commission_report_attachment_deleted",
        description: `Deleted attachment "${fileToDelete.name}" from report #${report.report_number}`,
        ip_address: null,
        location: null,
        meta: JSON.stringify({
          report_uuid: report.uuid,
          report_number: report.report_number,
          attachment_name: fileToDelete.name,
          attachment_url: fileToDelete.url,
          attachment_type: report._attachmentType,
        }),
        user_agent: typeof window !== "undefined" ? window.navigator.userAgent : "server",
        user_email: profile?.email,
        user_name: profile?.full_name || profile?.first_name || profile?.id,
        user_uuid: profile?.id,
      })

      onClose()
    }

    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black bg-opacity-40">
        <div className="bg-white rounded-lg shadow-lg max-w-2xl w-full p-6 relative max-h-[90vh] overflow-y-auto border-2 border-purple-200">
          <button className="absolute top-3 right-3 text-gray-400 hover:text-red-500" onClick={onClose}>
            <X className="h-5 w-5" />
          </button>
          <h2 className="text-lg text-[#001f3f] font-semibold mb-4">
            PDF Attachments for Report <span className="text-purple-700">#{report.report_number}</span>
          </h2>
          <div className="mb-4 flex justify-between items-center">
            <span className="text-sm text-gray-700">
              Showing <span className="font-semibold text-[#001f3f]">{Math.min((page - 1) * perPage + 1, total)}</span>{" "}
              to <span className="font-semibold text-[#001f3f]">{Math.min(page * perPage, total)}</span> of{" "}
              <span className="font-semibold text-[#001f3f]">{total}</span> PDF files
            </span>
            <div>
              <label className="mr-2 text-sm text-[#001f3f]">Show</label>
              <select
                value={perPage}
                onChange={(e) => {
                  setPerPage(Number(e.target.value))
                  setPage(1)
                }}
                className="border border-purple-200 rounded px-2 py-1 text-sm text-[#001f3f] bg-white"
              >
                {[5, 10, 25, 50].map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
              <span className="ml-2 text-sm text-[#001f3f]">per page</span>
            </div>
          </div>
          <Table>
            <TableHeader>
              <TableRow className="bg-purple-50 border-b border-purple-200">
                <TableHead className="text-purple-700 font-semibold">#</TableHead>
                <TableHead className="text-purple-700 font-semibold">File Name</TableHead>
                <TableHead className="text-purple-700 font-semibold">Uploaded At</TableHead>
                <TableHead className="text-purple-700 font-semibold text-center">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {paged.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={4} className="text-center text-gray-400 py-6">
                    No attachments found.
                  </TableCell>
                </TableRow>
              ) : (
                paged.map((file, idx) => (
                  <TableRow key={idx} className="hover:bg-purple-50 transition-colors">
                    <TableCell className="text-[#001f3f] font-medium">{(page - 1) * perPage + idx + 1}</TableCell>
                    <TableCell className="truncate max-w-xs text-[#001f3f]">{file.name}</TableCell>
                    <TableCell className="text-[#001f3f]">
                      {file.uploadedAt ? new Date(file.uploadedAt).toLocaleString() : ""}
                    </TableCell>
                    <TableCell className="text-center">
                      <Button
                        size="sm"
                        variant="outline"
                        className="mr-2 border-purple-400 bg-white text-purple-700 hover:bg-purple-100 hover:text-purple-900"
                        onClick={() => window.open(file.url, "_blank")}
                      >
                        View
                      </Button>
                      {report._attachmentType === "secretary" && (
                        <Button
                          size="sm"
                          variant="destructive"
                          className="ml-2"
                          onClick={() => handleDeleteAttachment((page - 1) * perPage + idx)}
                        >
                          Delete
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
          <div className="flex justify-between items-center mt-4">
            <div className="text-[#001f3f]">
              Page {page} of {totalPages}
            </div>
            <div className="flex gap-2">
              <Button
                size="sm"
                variant="outline"
                className="border-purple-400 text-purple-700 bg-transparent"
                disabled={page === 1}
                onClick={() => setPage(page - 1)}
              >
                Prev
              </Button>
              <Button
                size="sm"
                variant="outline"
                className="border-purple-400 text-purple-700 bg-transparent"
                disabled={page === totalPages || totalPages === 0}
                onClick={() => setPage(page + 1)}
              >
                Next
              </Button>
            </div>
          </div>
        </div>
      </div>
    )
  }

  const handleOpenUploadModal = (report: CommissionReport) => {
    setUploadReport(report)
    setSelectedFiles([])
    setUploadError(null)
    setUploadModalOpen(true)
  }

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault()
    e.stopPropagation()
    if (uploading) return
    const files = Array.from(e.dataTransfer.files)
    handleFiles(files)
  }

  const ATTACHMENT_CATEGORIES = [
    { value: "2307", label: "BIR Form 2307" },
    { value: "invoice", label: "Invoice" },
    { value: "proof_of_transfer", label: "Proof of Transfer (POT)" },
    { value: "other", label: "Other" },
  ]

  const getCategoryLabel = (val?: string) =>
    ATTACHMENT_CATEGORIES.find((c) => c.value === val)?.label || val || "Uncategorized"

  const handleFiles = (files: File[]) => {
    const allowed = files.filter(
      (file) =>
        file.type.startsWith("image/") ||
        file.type === "application/pdf" ||
        file.type.includes("spreadsheet") ||
        file.type.includes("excel") ||
        file.type.includes("csv") ||
        /\.(xlsx|xls|csv)$/i.test(file.name)
    )
    if (allowed.length !== files.length) {
      setUploadError("Only image, PDF, Excel (.xlsx/.xls), and CSV files are allowed.")
    } else {
      setUploadError(null)
    }
    setSelectedFiles((prev) => [
      ...prev,
      ...allowed.map((file) => ({ file, category: uploadCategory })),
    ])
  }

  const handleFileInput = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files) {
      handleFiles(Array.from(e.target.files))
    }
  }

  const handleRemoveFile = (idx: number) => {
    setSelectedFiles((prev) => prev.filter((_, i) => i !== idx))
  }

  const handleUpdateFileCategory = (idx: number, category: string) => {
    setSelectedFiles((prev) =>
      prev.map((item, i) => (i === idx ? { ...item, category } : item))
    )
  }

  const handleUpload = async () => {
    if (!uploadReport || selectedFiles.length === 0) return

    setUploading(true)
    setUploadError(null)

    try {
      const assigned_area = uploadReport.user_profiles?.assigned_area || "Unknown"
      const report_number = uploadReport.report_number?.toString() || ""
      const existingData = safeParseArray(uploadReport.secretary_pot)
      const existingCount = existingData.length

      const successfulUploads: { name: string; url: string; category: string; categoryLabel: string }[] = []
      const failedUploads: { name: string }[] = []

      for (let i = 0; i < selectedFiles.length; i++) {
        const { file, category } = selectedFiles[i]
        try {
          const presignedRes = await fetch("/api/get-s3-upload-url", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              fileName: file.name,
              fileType: file.type || "application/octet-stream",
              category: "commission-report-secretary",
              attachmentType: category,
              reportNumber: report_number,
              assignedArea: assigned_area,
              existingCount: existingCount,
              fileIndex: i,
              isSecretary: true,
            }),
          })

          if (!presignedRes.ok) {
            const err = await presignedRes.json().catch(() => ({}))
            throw new Error(err.error || `Failed to get upload URL (${presignedRes.status})`)
          }

          const { uploadUrl, publicUrl, fileName } = await presignedRes.json()

          const s3Res = await fetch(uploadUrl, {
            method: "PUT",
            headers: {
              "Content-Type": file.type || "application/octet-stream",
            },
            body: file,
          })

          if (!s3Res.ok) {
            throw new Error(`S3 upload failed with status ${s3Res.status}`)
          }

          successfulUploads.push({
            name: fileName,
            url: publicUrl,
            category,
            categoryLabel: getCategoryLabel(category),
          })
        } catch (fileErr) {
          console.error(`Failed to upload ${file.name}:`, fileErr)
          failedUploads.push({ name: file.name })
        }
      }

      if (failedUploads.length > 0) {
        setUploadError(`${failedUploads.length} file(s) failed to upload.`)
      }

      if (successfulUploads.length > 0) {
        const fileData = successfulUploads.map((file: any) => ({
          name: file.name,
          url: file.url,
          category: file.category,
          categoryLabel: file.categoryLabel,
          uploadedAt: new Date().toISOString(),
        }))

        const existingData = safeParseArray(uploadReport.secretary_pot)

        const updatedData = Array.isArray(existingData) ? [...existingData, ...fileData] : fileData

        const { error: dbError } = await supabase
          .from("commission_report")
          .update({
            secretary_pot: JSON.stringify(updatedData),
            updated_at: new Date().toISOString(),
          })
          .eq("uuid", uploadReport.uuid)

        if (dbError) {
          throw new Error(`Database update failed: ${dbError.message}`)
        }

        setReports((prev) =>
          prev.map((report) =>
            report.uuid === uploadReport.uuid ? { ...report, secretary_pot: JSON.stringify(updatedData) } : report,
          ),
        )

        await logNotification(supabase, {
          action: "commission_report_attachments_uploaded",
          description: `Uploaded ${successfulUploads.length} attachment(s) to report #${uploadReport.report_number}`,
          ip_address: null,
          location: null,
          meta: JSON.stringify({
            report_uuid: uploadReport.uuid,
            report_number: uploadReport.report_number,
            uploaded_files: successfulUploads.map((file: any) => ({
              name: file.name,
              url: file.url,
            })),
          }),
          user_agent: typeof window !== "undefined" ? window.navigator.userAgent : "server",
          user_email: profile?.email,
          user_name: profile?.full_name || profile?.first_name || profile?.id,
          user_uuid: profile?.id,
        })

        setUploadModalOpen(false)
        setSelectedFiles([])
        setUploadReport(null)
      } else {
        throw new Error("All files failed to upload")
      }
    } catch (error) {
      setUploadError(error instanceof Error ? error.message : "Upload failed")
    } finally {
      setUploading(false)
    }
  }

  const handleViewReport = (report: CommissionReport) => {
    setSelectedReport(report)
    setViewModalOpen(true)
  }

  const handleEditReport = (report: CommissionReport) => {
    setEditReport(report)
    setEditModalOpen(true)
  }

  const toggleColumnVisibility = (key: string) => {
    setColumnVisibility((prev) => prev.map((col) => (col.key === key ? { ...col, visible: !col.visible } : col)))
  }

  const exportToExcel = () => {
    // Create workbook
    const wb = XLSX.utils.book_new()

    // Calculate statistics
    const totalReports = reports.length
    const newReports = reports.filter((r) => r.status === "new").length
    const approvedReports = reports.filter((r) => r.status === "approved").length
    const rejectedReports = reports.filter((r) => r.status === "rejected").length

    // Create summary data
    const summaryData = [
      [`COMMISSION REPORTS MANAGEMENT REPORT - ${profile?.assigned_area || "Secretary"}`],
      [
        "Generated on:",
        new Date().toLocaleDateString("en-PH", {
          year: "numeric",
          month: "long",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
        }),
      ],
      [""],
      ["SUMMARY STATISTICS"],
      ["Total Reports", totalReports, "Total commission reports"],
      ["New Reports", newReports, "Pending approval"],
      ["Approved Reports", approvedReports, "Approved reports"],
      ["Rejected Reports", rejectedReports, "Rejected reports"],
      [""],
      ["DETAILED COMMISSION REPORTS"],
      [
        "Report #",
        "Created By",
        "Created Date",
        "Status",
        "Sales Count",
        "Accounting Attachments",
        "Secretary Attachments",
        "Remarks",
      ],
    ]

    // Add report data
    reports.forEach((report) => {
      const accountingAttachments = safeParseArray(report.accounting_pot)
      const secretaryAttachments = safeParseArray(report.secretary_pot)

      summaryData.push([
        `#${report.report_number}`,
        report.user_profiles?.full_name || "Unknown User",
        safeFormatDate(report.created_at, "MMM dd, yyyy HH:mm", "N/A"),
        report.status?.toUpperCase() || "UNKNOWN",
        report.sales_uuids?.length || 0,
        accountingAttachments.length,
        secretaryAttachments.length,
        report.remarks || "",
      ])
    })

    // Create worksheet
    const ws = XLSX.utils.aoa_to_sheet(summaryData)

    // Set column widths
    ws["!cols"] = [
      { width: 15 }, // Report #
      { width: 25 }, // Created By
      { width: 20 }, // Created Date
      { width: 12 }, // Status
      { width: 12 }, // Sales Count
      { width: 20 }, // Accounting Attachments
      { width: 20 }, // Secretary Attachments
      { width: 30 }, // Remarks
    ]

    // Add worksheet to workbook
    XLSX.utils.book_append_sheet(wb, ws, "Commission Reports")

    // Generate filename
    const filename = `Commission_Reports_${profile?.assigned_area?.replace(/\s+/g, "_")}_${new Date().toISOString().split("T")[0]}.xlsx`

    // Download file
    XLSX.writeFile(wb, filename)

    // Log export action
    if (profile?.id) {
      logNotification(supabase, {
        action: "export_commission_reports",
        user_uuid: profile.id,
        user_name: profile.full_name || profile.first_name || profile.id,
        user_email: profile.email,
        description: `Exported commission reports to Excel (${reports.length} records)`,
        user_agent: typeof window !== "undefined" ? window.navigator.userAgent : "server",
        meta: JSON.stringify({
          user_id: profile.id,
          role: profile.role || "unknown",
          dashboard: "secretary_commission_reports",
          export_type: "standard",
          record_count: reports.length,
          area: profile?.assigned_area,
        }),
      })
    }
  }

  const totalPages = Math.ceil(totalRecords / recordsPerPage)
  const startRecord = (currentPage - 1) * recordsPerPage + 1
  const endRecord = Math.min(currentPage * recordsPerPage, totalRecords)

  const handleSalesCountClick = async (report: CommissionReport) => {
    if (!report.sales_uuids || report.sales_uuids.length === 0) {
      alert("No sales data available for this report.")
      return
    }

    setSelectedReportForSales(report)
    setLoadingSalesData(true)
    setSalesBreakdownOpen(true)

    try {
      const { data, error } = await supabase
        .from("sales")
        .select("*")
        .in("id", report.sales_uuids)
        .eq("is_deleted", false)
        .order("created_at", { ascending: false })

      if (error) throw error

      setSelectedSalesData(data || [])
    } catch (error) {
      console.error("Error fetching sales data:", error)
      alert("Error loading sales data. Please try again.")
    } finally {
      setLoadingSalesData(false)
    }
  }

  return (
    <ProtectedRoute allowedRoles={["secretary"]}>
      <div className="min-h-screen bg-white">
        <DashboardHeader />

        <div className="pt-20 px-4 sm:px-6 lg:px-8 py-8">
          <div className="mb-8">
            <div className="flex items-center gap-3 mb-2">
              <div className="bg-gradient-to-r from-purple-500 to-purple-600 p-2 rounded-lg">
                <FileText className="h-6 w-6 text-white" />
              </div>
              <div>
                <h1 className="text-3xl font-bold text-[#001f3f]">
                  Commission Reports - {profile?.assigned_area || "No Area"}
                </h1>
                <p className="text-gray-600">View commission reports from your assigned area</p>
              </div>
            </div>
          </div>

          <Card className="mb-6 bg-white border-2 border-purple-200">
            <CardContent className="p-6">
              <div className="flex flex-col sm:flex-row gap-4">
                <div className="flex-1">
                  <div className="relative">
                    <Search className="absolute left-3 top-1/2 transform -translate-y-1/2 text-purple-500 h-4 w-4" />
                    <Input
                      placeholder="Search by report #, developer, agent, client, creator, or remarks..."
                      value={searchTerm}
                      onChange={(e) => setSearchTerm(e.target.value)}
                      className="pl-10 border-purple-200 focus:border-purple-500 focus:ring-2 focus:ring-purple-200 bg-white text-[#001f3f] placeholder-gray-400"
                    />
                  </div>
                </div>
                <Select value={statusFilter} onValueChange={setStatusFilter}>
                  <SelectTrigger className="w-full sm:w-48 border-purple-200 focus:border-purple-500 focus:ring-2 focus:ring-purple-200 bg-white text-[#001f3f]">
                    <SelectValue placeholder="Filter by status" />
                  </SelectTrigger>
                  <SelectContent className="bg-white border-purple-200 text-[#001f3f]">
                    <SelectItem value="all">All Status</SelectItem>
                    <SelectItem value="new">New</SelectItem>
                    <SelectItem value="ongoing_verification">Ongoing Verification</SelectItem>
                    <SelectItem value="for_approval">For Approval</SelectItem>
                    <SelectItem value="approved">Approved</SelectItem>
                    <SelectItem value="cancelled">Cancelled</SelectItem>
                    <SelectItem value="for_testing">For Testing</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </CardContent>
          </Card>

          <Card className="bg-white border-2 border-purple-200">
            <CardHeader>
              <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
                <CardTitle className="text-[#001f3f] text-lg sm:text-2xl">Commission Reports</CardTitle>
                <div className="flex flex-col gap-2 w-full sm:w-auto sm:flex-row sm:items-center sm:gap-4">
                  <div className="flex flex-col gap-2 w-full sm:w-auto sm:flex-row sm:items-center">
                    <ColumnVisibilityControl columns={columnVisibility} onColumnToggle={toggleColumnVisibility} />
                    <CommissionReportsExportModal
                      reports={reports}
                      userArea={profile?.assigned_area}
                      onExport={(exportedCount) => {
                        if (profile?.id) {
                          logNotification(supabase, {
                            action: "export_custom_commission_reports",
                            user_uuid: profile.id,
                            user_name: profile.full_name || profile.first_name || profile.id,
                            user_email: profile.email,
                            description: `Exported custom commission reports to Excel (${exportedCount} records)`,
                            user_agent: typeof window !== "undefined" ? window.navigator.userAgent : "server",
                            meta: JSON.stringify({
                              user_id: profile.id,
                              role: profile.role || "unknown",
                              dashboard: "secretary_commission_reports",
                              export_type: "custom",
                              record_count: exportedCount,
                              area: profile?.assigned_area,
                            }),
                          })
                        }
                      }}
                    />
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={exportToExcel}
                      className="bg-gradient-to-r from-purple-600 to-indigo-600 hover:from-purple-700 hover:to-indigo-700 text-white border-0 shadow-lg w-full sm:w-auto flex items-center justify-center"
                    >
                      <Download className="h-4 w-4 mr-2" />
                      <span className="hidden xs:inline">Export Excel</span>
                      <span className="inline xs:hidden">Export</span>
                    </Button>
                  </div>
                  <div className="flex items-center gap-2 bg-purple-50 px-3 py-2 rounded-lg border border-purple-200 w-full sm:w-auto">
                    <span className="text-sm font-medium text-[#001f3f]">Show</span>
                    <Select
                      value={recordsPerPage.toString()}
                      onValueChange={(value) => setRecordsPerPage(Number(value))}
                    >
                      <SelectTrigger className="w-full sm:w-20 border-purple-300 focus:border-purple-500 focus:ring-2 focus:ring-purple-200 bg-white text-[#001f3f] font-medium">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent className="bg-white border-purple-200 text-[#001f3f]">
                        <SelectItem value="10">10</SelectItem>
                        <SelectItem value="25">25</SelectItem>
                        <SelectItem value="50">50</SelectItem>
                        <SelectItem value="100">100</SelectItem>
                      </SelectContent>
                    </Select>
                    <span className="text-sm font-medium text-[#001f3f]">entries</span>
                  </div>
                </div>
              </div>
            </CardHeader>
            <CardContent>
              {loading ? (
                <div className="flex justify-center items-center py-8">
                  <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-purple-500"></div>
                </div>
              ) : !profile?.assigned_area ? (
                <div className="text-center py-8">
                  <FileText className="h-16 w-16 text-gray-300 mx-auto mb-4" />
                  <h3 className="text-lg font-medium text-gray-900 mb-2">No assigned area</h3>
                  <p className="text-gray-500">Please contact your administrator to assign an area to your account.</p>
                </div>
              ) : (
                <>
                  <div className="overflow-x-auto">
                    <Table>
                      <TableHeader>
                        <TableRow className="bg-purple-50 border-b border-purple-200">
                          {columnVisibility.find((col) => col.key === "report_number")?.visible && (
                            <SortableTableHead
                              field="report_number"
                              currentSortField={sortField}
                              currentSortDirection={sortDirection}
                              onSort={handleSort}
                              className="text-purple-700 font-semibold border-b border-purple-200"
                              icon={<Hash className="h-4 w-4" />}
                            >
                              Report #
                            </SortableTableHead>
                          )}
                          {columnVisibility.find((col) => col.key === "developer")?.visible && (
                            <SortableTableHead
                              field="developer_display"
                              currentSortField={sortField}
                              currentSortDirection={sortDirection}
                              onSort={handleSort}
                              className="text-purple-700 font-semibold border-b border-purple-200"
                            >
                              Developer
                            </SortableTableHead>
                          )}
                          {columnVisibility.find((col) => col.key === "agents_clients")?.visible && (
                            <SortableTableHead
                              field="agents_display"
                              currentSortField={sortField}
                              currentSortDirection={sortDirection}
                              onSort={handleSort}
                              className="text-purple-700 font-semibold border-b border-purple-200"
                            >
                              Agents &amp; Clients
                            </SortableTableHead>
                          )}
                          {columnVisibility.find((col) => col.key === "commission_totals")?.visible && (
                            <SortableTableHead
                              field="total_net_commission"
                              currentSortField={sortField}
                              currentSortDirection={sortDirection}
                              onSort={handleSort}
                              className="text-purple-700 font-semibold border-b border-purple-200"
                            >
                              Commission (Net / Gross)
                            </SortableTableHead>
                          )}
                          {columnVisibility.find((col) => col.key === "created_by")?.visible && (
                            <SortableTableHead
                              field="user_profiles.full_name"
                              currentSortField={sortField}
                              currentSortDirection={sortDirection}
                              onSort={handleSort}
                              className="text-purple-700 font-semibold border-b border-purple-200"
                              icon={<User className="h-4 w-4" />}
                            >
                              Created By
                            </SortableTableHead>
                          )}
                          {columnVisibility.find((col) => col.key === "created_date")?.visible && (
                            <SortableTableHead
                              field="created_at"
                              currentSortField={sortField}
                              currentSortDirection={sortDirection}
                              onSort={handleSort}
                              className="text-purple-700 font-semibold border-b border-purple-200"
                              icon={<Calendar className="h-4 w-4" />}
                            >
                              Created Date
                            </SortableTableHead>
                          )}
                          {columnVisibility.find((col) => col.key === "sales_count")?.visible && (
                            <SortableTableHead
                              field="sales_uuids.length"
                              currentSortField={sortField}
                              currentSortDirection={sortDirection}
                              onSort={handleSort}
                              className="text-purple-700 font-semibold border-b border-purple-200"
                            >
                              Sales Count
                            </SortableTableHead>
                          )}
                          {columnVisibility.find((col) => col.key === "accounting_attachments")?.visible && (
                            <TableHead className="text-purple-700 font-semibold border-b border-purple-200">
                              Attachments (Accounting)
                            </TableHead>
                          )}
                          {columnVisibility.find((col) => col.key === "secretary_attachments")?.visible && (
                            <TableHead className="text-purple-700 font-semibold border-b border-purple-200">
                              Attachments (Secretary)
                            </TableHead>
                          )}
                          {columnVisibility.find((col) => col.key === "overall_attachments")?.visible && (
                            <TableHead className="text-purple-700 font-semibold border-b border-purple-200">
                              Overall Attachments
                            </TableHead>
                          )}
                          {columnVisibility.find((col) => col.key === "status")?.visible && (
                            <SortableTableHead
                              field="status"
                              currentSortField={sortField}
                              currentSortDirection={sortDirection}
                              onSort={handleSort}
                              className="text-purple-700 font-semibold border-b border-blue-200"
                            >
                              Status
                            </SortableTableHead>
                          )}
                          {columnVisibility.find((col) => col.key === "remarks")?.visible && (
                            <TableHead className="text-purple-700 font-semibold border-b border-purple-200">
                              Remarks
                            </TableHead>
                          )}
                          {columnVisibility.find((col) => col.key === "actions")?.visible && (
                            <TableHead className="text-center text-purple-700 font-semibold border-b border-purple-200">
                              Actions
                            </TableHead>
                          )}
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {reports.length === 0 ? (
                          <TableRow>
                            <TableCell colSpan={7} className="text-center py-8 text-gray-400">
                              No commission reports found for your assigned area: {profile?.assigned_area}
                            </TableCell>
                          </TableRow>
                        ) : (
                          reports.map((report) => {
                            const attachments = safeParseArray(report.accounting_pot)
                            const attachmentCount = attachments.length

                            const secretaryAttachments = safeParseArray(report.secretary_pot)
                            const secretaryAttachmentCount = secretaryAttachments.length

                            return (
                              <TableRow key={report.uuid} className="hover:bg-purple-50 border-b border-purple-200">
                                {columnVisibility.find((col) => col.key === "report_number")?.visible && (
                                  <TableCell className="text-[#001f3f] font-medium">
                                    <a
                                      href={`/dashboard/commission-report/${report.report_number}`}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className="hover:underline hover:text-purple-600 transition-colors cursor-pointer"
                                      style={{ display: "inline-block", padding: "0.25rem 0.5rem" }}
                                    >
                                      #{report.report_number}
                                    </a>
                                  </TableCell>
                                )}
                                {columnVisibility.find((col) => col.key === "developer")?.visible && (
                                  <TableCell className="text-[#001f3f] max-w-[210px]">
                                    {report.summary && report.summary.developers.length > 0 ? (
                                      <div className="space-y-1">
                                        <div
                                          className="font-semibold text-xs text-[#001f3f] line-clamp-2"
                                          title={report.summary.developers.join(", ")}
                                        >
                                          {report.summary.developers[0]}
                                        </div>
                                        <div className="flex flex-wrap gap-1">
                                          {report.summary.developers.length > 1 && (
                                            <Badge
                                              variant="outline"
                                              className="text-[10px] py-0 px-1.5 border-purple-300 text-purple-700 bg-purple-50"
                                              title={report.summary.developers.join(", ")}
                                            >
                                              +{report.summary.developers.length - 1} more
                                            </Badge>
                                          )}
                                          {report.summary.has_unencoded && (
                                            <Badge
                                              variant="outline"
                                              className="text-[10px] py-0 px-1.5 border-amber-300 text-amber-800 bg-amber-50"
                                            >
                                              Unencoded
                                            </Badge>
                                          )}
                                        </div>
                                      </div>
                                    ) : (
                                      <span className="text-xs text-gray-400 italic">—</span>
                                    )}
                                  </TableCell>
                                )}
                                {columnVisibility.find((col) => col.key === "agents_clients")?.visible && (
                                  <TableCell className="text-[#001f3f] max-w-[220px]">
                                    {report.summary &&
                                    (report.summary.agents.length > 0 || report.summary.clients.length > 0) ? (
                                      <div className="space-y-1">
                                        {report.summary.agents.length > 0 && (
                                          <div
                                            className="text-xs font-medium text-slate-900 line-clamp-2"
                                            title={report.summary.agents.join(", ")}
                                          >
                                            {report.summary.agents.slice(0, 2).join(", ")}
                                            {report.summary.agents.length > 2 && (
                                              <span className="text-purple-700 font-semibold">
                                                {" "}
                                                +{report.summary.agents.length - 2} more
                                              </span>
                                            )}
                                          </div>
                                        )}
                                        {report.summary.clients.length > 0 && (
                                          <div
                                            className="text-[11px] text-slate-500 line-clamp-1"
                                            title={`Clients: ${report.summary.clients.join(", ")}`}
                                          >
                                            Client: {report.summary.clients.slice(0, 2).join(", ")}
                                            {report.summary.clients.length > 2 &&
                                              ` +${report.summary.clients.length - 2}`}
                                          </div>
                                        )}
                                      </div>
                                    ) : (
                                      <span className="text-xs text-gray-400 italic">—</span>
                                    )}
                                  </TableCell>
                                )}
                                {columnVisibility.find((col) => col.key === "commission_totals")?.visible && (
                                  <TableCell className="whitespace-nowrap">
                                    {report.summary && report.summary.breakdown_count > 0 ? (
                                      <div className="space-y-0.5">
                                        <div className="text-xs font-bold text-emerald-700">
                                          {formatPHPCompact(report.summary.total_net_commission)}
                                        </div>
                                        <div className="text-[11px] text-slate-500">
                                          Gross: {formatPHPCompact(report.summary.total_commission)}
                                        </div>
                                        <div className="text-[10px] text-slate-400">
                                          {report.summary.breakdown_count}{" "}
                                          {report.summary.breakdown_count === 1 ? "entry" : "entries"}
                                          {report.summary.comm_types.length > 0
                                            ? ` · ${report.summary.comm_types[0]}`
                                            : ""}
                                        </div>
                                      </div>
                                    ) : (
                                      <span className="text-xs text-gray-400 italic">—</span>
                                    )}
                                  </TableCell>
                                )}
                                {columnVisibility.find((col) => col.key === "created_by")?.visible && (
                                  <TableCell className="text-[#001f3f]">
                                    {report.user_profiles?.full_name || (
                                      <span className="text-gray-400">Unknown User</span>
                                    )}
                                  </TableCell>
                                )}
                                {columnVisibility.find((col) => col.key === "created_date")?.visible && (
                                  <TableCell className="text-[#001f3f]">
                                    {new Date(report.created_at).toLocaleDateString("en-US", {
                                      year: "numeric",
                                      month: "short",
                                      day: "numeric",
                                      hour: "2-digit",
                                      minute: "2-digit",
                                    })}
                                  </TableCell>
                                )}
                                {columnVisibility.find((col) => col.key === "sales_count")?.visible && (
                                  <TableCell>
                                    <button
                                      onClick={() => handleSalesCountClick(report)}
                                      className="text-[#001f3f] hover:bg-purple-50 transition-colors duration-200 rounded-md p-1"
                                      title="Click to view sales breakdown"
                                    >
                                      <Badge
                                        className="text-[#001f3f] cursor-pointer hover:bg-purple-100"
                                        variant="outline"
                                      >
                                        {report.sales_uuids?.length || 0} sales
                                      </Badge>
                                    </button>
                                  </TableCell>
                                )}
                                {columnVisibility.find((col) => col.key === "accounting_attachments")?.visible && (
                                  <TableCell>
                                    <div className="flex items-center gap-2">
                                      {(() => {
                                        const { pdfs, images } = separateAttachments(attachments)
                                        return (
                                          <>
                                            {pdfs.length > 0 && (
                                              <Badge
                                                variant="default"
                                                className="bg-green-600 cursor-pointer hover:bg-green-700"
                                                onClick={() => {
                                                  setSelectedAttachmentsReport({
                                                    ...report,
                                                    _attachmentType: "accounting",
                                                  })
                                                  setAttachmentsModalOpen(true)
                                                }}
                                              >
                                                {pdfs.length} pdf files
                                              </Badge>
                                            )}
                                            {images.length > 0 && (
                                              <Badge
                                                variant="default"
                                                className="bg-blue-600 cursor-pointer hover:bg-blue-700"
                                                onClick={() => openImageLightbox(images, 0)}
                                              >
                                                {images.length} image files
                                              </Badge>
                                            )}
                                            {pdfs.length === 0 && images.length === 0 && (
                                              <Badge variant="secondary">0 files</Badge>
                                            )}
                                            {(pdfs.length > 0 || images.length > 0) && (
                                              <CheckCircle className="h-4 w-4 text-green-600" />
                                            )}
                                          </>
                                        )
                                      })()}
                                    </div>
                                  </TableCell>
                                )}
                                {columnVisibility.find((col) => col.key === "secretary_attachments")?.visible && (
                                  <TableCell>
                                    <div className="flex items-center gap-2">
                                      {(() => {
                                        const { pdfs, images } = separateAttachments(secretaryAttachments)
                                        return (
                                          <>
                                            {pdfs.length > 0 && (
                                              <Badge
                                                variant="default"
                                                className="bg-purple-600 cursor-pointer hover:bg-purple-700"
                                                onClick={() => {
                                                  setSelectedAttachmentsReport({
                                                    ...report,
                                                    _attachmentType: "secretary",
                                                  })
                                                  setAttachmentsModalOpen(true)
                                                }}
                                              >
                                                {pdfs.length} pdf files
                                              </Badge>
                                            )}
                                            {images.length > 0 && (
                                              <Badge
                                                variant="default"
                                                className="bg-indigo-600 cursor-pointer hover:bg-indigo-700"
                                                onClick={() => openImageLightbox(images, 0)}
                                              >
                                                {images.length} image files
                                              </Badge>
                                            )}
                                            {pdfs.length === 0 && images.length === 0 && (
                                              <Badge variant="secondary">0 files</Badge>
                                            )}
                                            {(pdfs.length > 0 || images.length > 0) && (
                                              <CheckCircle className="h-4 w-4 text-blue-600" />
                                            )}
                                          </>
                                        )
                                      })()}
                                    </div>
                                  </TableCell>
                                )}
                                {columnVisibility.find((col) => col.key === "overall_attachments")?.visible && (
                                  <TableCell>
                                    {(() => {
                                      const accCount = parseCommissionAttachments(report.accounting_pot).length
                                      const secCount = parseCommissionAttachments(report.secretary_pot).length
                                      const agentCount = report.summary?.agent_attachments_count || 0
                                      const totalAll = accCount + secCount + agentCount
                                      return (
                                        <div className="flex flex-col items-start gap-1">
                                          <Badge
                                            variant={totalAll > 0 ? "default" : "secondary"}
                                            className={`cursor-pointer inline-flex items-center gap-1 ${
                                              totalAll > 0
                                                ? "bg-[#001f3f] hover:bg-purple-900 text-white"
                                                : "bg-gray-100 text-gray-500 hover:bg-gray-200"
                                            }`}
                                            onClick={() => {
                                              setSelectedOverallReport(report)
                                              setOverallAttachmentsModalOpen(true)
                                            }}
                                          >
                                            <FolderOpen className="h-3 w-3" />
                                            {totalAll > 0 ? `${totalAll} total` : "0 files"}
                                          </Badge>
                                          {agentCount > 0 && (
                                            <Badge
                                              variant="outline"
                                              className="cursor-pointer text-[10px] px-1.5 py-0 border-indigo-300 bg-indigo-50 text-indigo-700 hover:bg-indigo-100"
                                              onClick={() => {
                                                setSelectedOverallReport(report)
                                                setOverallAttachmentsModalOpen(true)
                                              }}
                                            >
                                              {agentCount} per-agent
                                            </Badge>
                                          )}
                                        </div>
                                      )
                                    })()}
                                  </TableCell>
                                )}
                                {columnVisibility.find((col) => col.key === "status")?.visible && (
                                  <TableCell>{getStatusBadge(report.status)}</TableCell>
                                )}
                                {columnVisibility.find((col) => col.key === "remarks")?.visible && (
                                  <TableCell className="text-[#001f3f] max-w-xs">
                                    {Array.isArray(report.history) && report.history.length > 0 ? (
                                      (() => {
                                        const filtered = report.history.filter(
                                          (h) =>
                                            h &&
                                            h.action !== "created" &&
                                            typeof h.remarks === "string" &&
                                            h.remarks.trim() !== "",
                                        )
                                        if (filtered.length === 0) {
                                          return <span className="text-gray-400 italic">No remarks</span>
                                        }
                                        const mostRecent = filtered.sort(
                                          (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime(),
                                        )[0]
                                        return (
                                          <div className="p-2 rounded bg-blue-50 border border-blue-100">
                                            <div className="text-sm text-gray-800 whitespace-pre-line">
                                              {mostRecent.remarks}
                                            </div>
                                            <div className="flex items-center justify-between mt-1 text-xs text-gray-500">
                                              <span>
                                                <User className="inline h-3 w-3 mr-1" />
                                                {mostRecent.user_name || "Unknown"}
                                              </span>
                                              <span>
                                                {mostRecent.timestamp
                                                  ? new Date(mostRecent.timestamp).toLocaleString("en-US", {
                                                    year: "numeric",
                                                    month: "short",
                                                    day: "numeric",
                                                    hour: "2-digit",
                                                    minute: "2-digit",
                                                  })
                                                  : ""}
                                              </span>
                                            </div>
                                          </div>
                                        )
                                      })()
                                    ) : (
                                      <span className="text-gray-400 italic">No remarks</span>
                                    )}
                                  </TableCell>
                                )}
                                {columnVisibility.find((col) => col.key === "actions")?.visible && (
                                  <TableCell className="text-center">
                                    <div className="flex gap-1 justify-end flex-wrap">
                                      <Button
                                        variant="outline"
                                        size="sm"
                                        className="gap-1 bg-white border-green-500 text-green-700 hover:bg-green-100 hover:border-green-600 hover:text-green-900 text-xs px-2 py-1"
                                        onClick={() => {
                                          setUploadReport(report)
                                          setUploadModalOpen(true)
                                        }}
                                      >
                                        <Upload className="h-3 w-3" />
                                        Upload
                                      </Button>
                                    </div>
                                  </TableCell>
                                )}
                              </TableRow>
                            )
                          })
                        )}
                      </TableBody>
                    </Table>
                  </div>

                  <div className="flex flex-col sm:flex-row justify-between items-center mt-6 gap-4 p-4 bg-purple-50 rounded-lg border border-purple-200">
                    <div className="text-sm font-medium text-[#001f3f] bg-white px-4 py-2 rounded-md border border-purple-200">
                      Showing <span className="font-bold text-purple-700">{startRecord}</span> to{" "}
                      <span className="font-bold text-purple-700">{endRecord}</span> of{" "}
                      <span className="font-bold text-purple-700">{totalRecords}</span> records
                    </div>

                    {totalPages > 1 && (
                      <Pagination>
                        <PaginationContent className="gap-1">
                          <PaginationItem>
                            <PaginationPrevious
                              onClick={() => setCurrentPage(Math.max(1, currentPage - 1))}
                              className={
                                currentPage === 1
                                  ? "pointer-events-none opacity-50 bg-gray-100"
                                  : "cursor-pointer bg-white text-purple-700 hover:bg-purple-100 hover:text-purple-900 border border-purple-300"
                              }
                            />
                          </PaginationItem>

                          {currentPage > 2 && (
                            <>
                              <PaginationItem>
                                <PaginationLink
                                  onClick={() => setCurrentPage(1)}
                                  className="cursor-pointer bg-white text-purple-700 hover:bg-purple-100 hover:text-purple-900 border border-purple-300"
                                >
                                  1
                                </PaginationLink>
                              </PaginationItem>
                              {currentPage > 3 && <span className="px-2 text-purple-600">...</span>}
                            </>
                          )}

                          {Array.from({ length: Math.min(3, totalPages) }, (_, i) => {
                            const pageNum = Math.max(1, Math.min(totalPages - 2, currentPage - 1)) + i
                            if (pageNum > totalPages) return null

                            return (
                              <PaginationItem key={pageNum}>
                                <PaginationLink
                                  onClick={() => setCurrentPage(pageNum)}
                                  isActive={pageNum === currentPage}
                                  className={
                                    pageNum === currentPage
                                      ? "cursor-pointer bg-purple-700 text-white font-bold border border-purple-700"
                                      : "cursor-pointer bg-white text-purple-700 hover:bg-purple-100 hover:text-purple-900 border border-purple-300"
                                  }
                                >
                                  {pageNum}
                                </PaginationLink>
                              </PaginationItem>
                            )
                          })}

                          {currentPage < totalPages - 1 && (
                            <>
                              {currentPage < totalPages - 2 && <span className="px-2 text-purple-600">...</span>}
                              <PaginationItem>
                                <PaginationLink
                                  onClick={() => setCurrentPage(totalPages)}
                                  className="cursor-pointer bg-white text-purple-700 hover:bg-purple-100 hover:text-purple-900 border border-purple-300"
                                >
                                  {totalPages}
                                </PaginationLink>
                              </PaginationItem>
                            </>
                          )}

                          <PaginationItem>
                            <PaginationNext
                              onClick={() => setCurrentPage(Math.min(totalPages, currentPage + 1))}
                              className={
                                currentPage === totalPages
                                  ? "pointer-events-none opacity-50 bg-gray-100"
                                  : "cursor-pointer bg-white text-purple-700 hover:bg-purple-100 hover:text-purple-900 border border-purple-300"
                              }
                            />
                          </PaginationItem>
                        </PaginationContent>
                      </Pagination>
                    )}
                  </div>
                </>
              )}
            </CardContent>
          </Card>
        </div>
      </div>

      {lightboxOpen && (
        <div className="fixed inset-0 z-[60] bg-black bg-opacity-90 flex items-center justify-center">
          <button
            className="absolute top-4 right-4 text-white hover:text-gray-300 z-10"
            onClick={() => setLightboxOpen(false)}
          >
            <X className="h-8 w-8" />
          </button>

          {/* Controls */}
          <div className="absolute top-4 left-1/2 transform -translate-x-1/2 flex gap-4 z-20">
            <button
              onClick={() => setZoom((z) => Math.min(z + 0.2, 3))}
              className="text-white bg-black/50 px-3 py-1 rounded"
            >
              Zoom In
            </button>
            <button
              onClick={() => setZoom((z) => Math.max(z - 0.2, 0.5))}
              className="text-white bg-black/50 px-3 py-1 rounded"
            >
              Zoom Out
            </button>
            <button
              onClick={() => setRotation((r) => r - 90)}
              className="text-white bg-black/50 px-3 py-1 rounded"
            >
              Rotate Left
            </button>
            <button
              onClick={() => setRotation((r) => r + 90)}
              className="text-white bg-black/50 px-3 py-1 rounded"
            >
              Rotate Right
            </button>
            <button
              onClick={() => {
                setZoom(1)
                setRotation(0)
              }}
              className="text-white bg-black/50 px-3 py-1 rounded"
            >
              Reset
            </button>
            <a
              href={lightboxImages[currentImageIndex]?.url}
              download={lightboxImages[currentImageIndex]?.name}
              className="text-white bg-black/50 px-3 py-1 rounded"
            >
              Download
            </a>
          </div>

          <div className="relative w-full h-full flex items-center justify-center p-4">
            {lightboxImages.length > 1 && (
              <button
                className="absolute left-4 top-1/2 transform -translate-y-1/2 text-white hover:text-gray-300 z-10 bg-black bg-opacity-50 rounded-full p-2"
                onClick={prevImage}
              >
                <ChevronLeft className="h-8 w-8" />
              </button>
            )}

            <div className="max-w-full max-h-full flex flex-col items-center">
              <img
                src={lightboxImages[currentImageIndex]?.url || "/placeholder.svg"}
                alt={lightboxImages[currentImageIndex]?.name}
                className="max-w-full max-h-[80vh] object-contain"
                style={{
                  transform: `scale(${zoom || 1}) rotate(${rotation || 0}deg)`,
                  transition: "transform 0.2s",
                }}
              />
              <div className="mt-4 text-center">
                <p className="text-white text-lg font-medium">{lightboxImages[currentImageIndex]?.name}</p>
                {lightboxImages.length > 1 && (
                  <p className="text-gray-300 text-sm mt-1">
                    {currentImageIndex + 1} of {lightboxImages.length}
                  </p>
                )}
              </div>
            </div>

            {lightboxImages.length > 1 && (
              <button
                className="absolute right-4 top-1/2 transform -translate-y-1/2 text-white hover:text-gray-300 z-10 bg-black bg-opacity-50 rounded-full p-2"
                onClick={nextImage}
              >
                <ChevronRight className="h-8 w-8" />
              </button>
            )}
          </div>
        </div>
      )}

      {selectedReport && (
        <CommissionReportViewModal
          isOpen={viewModalOpen}
          onClose={() => {
            setViewModalOpen(false)
            setSelectedReport(null)
          }}
          report={selectedReport}
        />
      )}
      {attachmentsModalOpen && selectedAttachmentsReport && (
        <AttachmentsModal report={selectedAttachmentsReport} onClose={() => setAttachmentsModalOpen(false)} />
      )}
      {uploadModalOpen && uploadReport && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black bg-opacity-40">
          <div className="bg-white rounded-lg shadow-lg max-w-lg w-full p-6 relative max-h-[90vh] overflow-y-auto">
            <button
              className="absolute top-3 right-3 text-gray-400 hover:text-red-500"
              onClick={() => setUploadModalOpen(false)}
              disabled={uploading}
            >
              <X className="h-5 w-5" />
            </button>
            <h2 className="text-lg text-[#001f3f] font-semibold mb-4">Upload Attachments</h2>
            <div className="mb-4 p-3 bg-purple-50 rounded-lg">
              <p className="text-sm text-[#001f3f]">
                <strong>Report #{uploadReport?.report_number}</strong>
              </p>
              <p className="text-xs text-gray-600">Select a category below, then pick, drag-drop, or paste (Ctrl+V) files</p>
            </div>
            <div className="mb-3">
              <p className="text-xs font-semibold text-[#001f3f] mb-1.5">Attachment Category:</p>
              <div className="grid grid-cols-2 gap-1.5">
                {ATTACHMENT_CATEGORIES.map((cat) => (
                  <button
                    key={cat.value}
                    type="button"
                    disabled={uploading}
                    onClick={() => setUploadCategory(cat.value)}
                    className={`px-2.5 py-1.5 rounded-md text-xs font-medium border transition text-left ${
                      uploadCategory === cat.value
                        ? "bg-purple-600 text-white border-purple-600 shadow-sm"
                        : "bg-white text-gray-700 border-gray-200 hover:bg-purple-50"
                    }`}
                  >
                    {cat.label}
                  </button>
                ))}
              </div>
            </div>
            <div
              className={`flex flex-col items-center justify-center border-2 border-dashed rounded-lg p-6 mb-4 transition cursor-pointer ${uploading
                ? "border-gray-300 bg-gray-50 cursor-not-allowed"
                : "border-purple-400 bg-purple-50 hover:bg-purple-100"
                }`}
              onDrop={uploading ? undefined : handleDrop}
              onDragOver={uploading ? undefined : (e) => e.preventDefault()}
              onClick={uploading ? undefined : () => document.getElementById("file-upload-input")?.click()}
            >
              <Upload className={`h-10 w-10 mb-2 ${uploading ? "text-gray-400" : "text-purple-400"}`} />
              <p className={`font-medium mb-1 ${uploading ? "text-gray-500" : "text-[#001f3f]"}`}>
                {uploading ? "Uploading..." : "Click to select files or drag and drop here"}
              </p>
              <p className="text-xs text-gray-500">Only image, PDF, Excel (.xlsx/.xls), or CSV files are allowed.</p>
              <input
                id="file-upload-input"
                type="file"
                accept="image/*,application/pdf,.xls,.xlsx,.csv,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv"
                multiple
                className="hidden"
                onChange={handleFileInput}
                disabled={uploading}
              />
            </div>
            {uploadError && <div className="text-red-600 text-sm mb-4 p-3 bg-red-50 rounded-lg">{uploadError}</div>}
            {selectedFiles.length > 0 && (
              <div className="mb-4">
                <p className="text-sm text-[#001f3f] font-medium mb-2">Selected Files ({selectedFiles.length}):</p>
                <div className="max-h-32 overflow-y-auto">
                  <ul className="space-y-1.5">
                    {selectedFiles.map((item, idx) => (
                      <li key={idx} className="flex items-center justify-between gap-2 bg-purple-100 rounded px-3 py-2">
                        <div className="flex items-center gap-2 flex-1 min-w-0">
                          <FileText className="h-4 w-4 text-purple-600 flex-shrink-0" />
                          <span className="truncate text-sm text-[#001f3f]">{item.file.name}</span>
                          <span className="text-xs text-gray-500 flex-shrink-0">
                            ({(item.file.size / 1024 / 1024).toFixed(2)} MB)
                          </span>
                        </div>
                        <select
                          value={item.category}
                          disabled={uploading}
                          onChange={(e) => handleUpdateFileCategory(idx, e.target.value)}
                          className="text-xs bg-white border border-purple-300 rounded px-1.5 py-1 text-[#001f3f] shrink-0"
                        >
                          {ATTACHMENT_CATEGORIES.map((cat) => (
                            <option key={cat.value} value={cat.value}>
                              {cat.label}
                            </option>
                          ))}
                        </select>
                        {!uploading && (
                          <button
                            className="text-red-500 hover:text-red-700 flex-shrink-0"
                            onClick={() => handleRemoveFile(idx)}
                          >
                            <X className="h-4 w-4" />
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            )}
            <div className="flex justify-end gap-2">
              <Button
                variant="outline"
                onClick={() => setUploadModalOpen(false)}
                className="border-[#001f3f] bg-white text-[#001f3f]"
                disabled={uploading}
              >
                Cancel
              </Button>
              <Button
                onClick={handleUpload}
                className="bg-[#a259f7] hover:bg-[#8e44ad] text-white"
                disabled={uploading || selectedFiles.length === 0}
              >
                {uploading ? (
                  <div className="flex items-center gap-2">
                    <div className="animate-spin rounded-full h-4 w-4 border-b-2 border-white"></div>
                    Uploading...
                  </div>
                ) : (
                  <div className="flex items-center gap-2">
                    <Upload className="h-4 w-4" />
                    Upload Attachments
                  </div>
                )}
              </Button>
            </div>
          </div>
        </div>
      )}
      <OverallCommissionAttachmentsModal
        open={overallAttachmentsModalOpen}
        onClose={() => {
          setOverallAttachmentsModalOpen(false)
          setSelectedOverallReport(null)
        }}
        report={selectedOverallReport}
        agentAttachments={selectedOverallReport?.summary?.agent_attachments || []}
        profile={profile}
        canDeleteAccounting={false}
        canDeleteSecretary={true}
        canDeleteAgent={true}
        onAttachmentDeleted={({ source, reportUuid, agentUuid, updatedList }) => {
          const applyUpdate = (r: CommissionReport): CommissionReport => {
            if (r.uuid !== reportUuid) return r
            if (source === "accounting") {
              return { ...r, accounting_pot: JSON.stringify(updatedList) }
            }
            if (source === "secretary") {
              return { ...r, secretary_pot: JSON.stringify(updatedList) }
            }
            if (source === "agent" && agentUuid && r.summary) {
              const existingAgentFiles = r.summary.agent_attachments || []
              const agentSample = existingAgentFiles.find((a) => a.agent_uuid === agentUuid)
              const remainingOtherAgents = existingAgentFiles.filter((a) => a.agent_uuid !== agentUuid)
              const rebuiltForAgent = updatedList.map((f) => ({
                ...f,
                agent_uuid: agentUuid,
                agent_name: agentSample?.agent_name || "Unknown Agent",
                client: agentSample?.client,
                developer: agentSample?.developer,
              }))
              const nextAgentAttachments = [...remainingOtherAgents, ...rebuiltForAgent]
              return {
                ...r,
                summary: {
                  ...r.summary,
                  agent_attachments: nextAgentAttachments,
                  agent_attachments_count: nextAgentAttachments.length,
                },
              }
            }
            return r
          }
          setReports((prev) => prev.map(applyUpdate))
          setSelectedOverallReport((prev) => (prev ? applyUpdate(prev) : prev))
        }}
      />
      {editReport && (
        <CommissionEditModal
          isOpen={editModalOpen}
          onClose={() => {
            setEditModalOpen(false)
            setEditReport(null)
          }}
          reportData={editReport}
          userArea={profile?.assigned_area}
          userFullName={profile?.full_name}
        />
      )}
      <Dialog open={salesBreakdownOpen} onOpenChange={setSalesBreakdownOpen}>
        <DialogContent className="max-w-7xl max-h-[90vh] overflow-y-auto bg-white">
          <DialogHeader>
            <div className="flex items-center justify-between" style={{ color: "#001f3f" }}>
              <div className="flex items-center gap-3">
                <div className="bg-gradient-to-r from-purple-600 to-pink-600 p-2 rounded-lg">
                  <FileText className="h-5 w-5 text-white" />
                </div>
                <div>
                  <DialogTitle className="text-xl" style={{ color: "#001f3f" }}>
                    Sales Breakdown - Report #{selectedReportForSales?.report_number}
                  </DialogTitle>
                  <p className="text-sm" style={{ color: "#001f3f", opacity: 0.7 }}>
                    Detailed breakdown of {selectedSalesData.length} sales records
                  </p>
                </div>
              </div>
            </div>
          </DialogHeader>

          {loadingSalesData ? (
            <div className="flex justify-center items-center py-8">
              <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-purple-600"></div>
            </div>
          ) : (
            <div className="space-y-4">
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow style={{ backgroundColor: "#001f3f" }}>
                      <SortableTableHead
                        field="tin"
                        currentSortField={breakdownSortField}
                        currentSortDirection={breakdownSortDirection}
                        onSort={(f) => {
                          if (breakdownSortField === f) {
                            setBreakdownSortDirection(breakdownSortDirection === "asc" ? "desc" : "asc")
                          } else {
                            setBreakdownSortField(f)
                            setBreakdownSortDirection("asc")
                          }
                        }}
                        style={{ color: "white" }}
                      >
                        TIN
                      </SortableTableHead>
                      <SortableTableHead
                        field="name"
                        currentSortField={breakdownSortField}
                        currentSortDirection={breakdownSortDirection}
                        onSort={(f) => {
                          if (breakdownSortField === f) {
                            setBreakdownSortDirection(breakdownSortDirection === "asc" ? "desc" : "asc")
                          } else {
                            setBreakdownSortField(f)
                            setBreakdownSortDirection("asc")
                          }
                        }}
                        style={{ color: "white" }}
                      >
                        Taxpayer Name
                      </SortableTableHead>
                      <SortableTableHead
                        field="tax_month"
                        currentSortField={breakdownSortField}
                        currentSortDirection={breakdownSortDirection}
                        onSort={(f) => {
                          if (breakdownSortField === f) {
                            setBreakdownSortDirection(breakdownSortDirection === "asc" ? "desc" : "asc")
                          } else {
                            setBreakdownSortField(f)
                            setBreakdownSortDirection("asc")
                          }
                        }}
                        style={{ color: "white" }}
                      >
                        Tax Month
                      </SortableTableHead>
                      <SortableTableHead
                        field="tax_type"
                        currentSortField={breakdownSortField}
                        currentSortDirection={breakdownSortDirection}
                        onSort={(f) => {
                          if (breakdownSortField === f) {
                            setBreakdownSortDirection(breakdownSortDirection === "asc" ? "desc" : "asc")
                          } else {
                            setBreakdownSortField(f)
                            setBreakdownSortDirection("asc")
                          }
                        }}
                        style={{ color: "white" }}
                      >
                        Type
                      </SortableTableHead>
                      <SortableTableHead
                        field="gross_taxable"
                        currentSortField={breakdownSortField}
                        currentSortDirection={breakdownSortDirection}
                        onSort={(f) => {
                          if (breakdownSortField === f) {
                            setBreakdownSortDirection(breakdownSortDirection === "asc" ? "desc" : "asc")
                          } else {
                            setBreakdownSortField(f)
                            setBreakdownSortDirection("asc")
                          }
                        }}
                        style={{ color: "white" }}
                      >
                        Gross Taxable
                      </SortableTableHead>
                      <SortableTableHead
                        field="total_actual_amount"
                        currentSortField={breakdownSortField}
                        currentSortDirection={breakdownSortDirection}
                        onSort={(f) => {
                          if (breakdownSortField === f) {
                            setBreakdownSortDirection(breakdownSortDirection === "asc" ? "desc" : "asc")
                          } else {
                            setBreakdownSortField(f)
                            setBreakdownSortDirection("asc")
                          }
                        }}
                        style={{ color: "white" }}
                      >
                        Total Amount
                      </SortableTableHead>
                      <SortableTableHead
                        field="invoice_number"
                        currentSortField={breakdownSortField}
                        currentSortDirection={breakdownSortDirection}
                        onSort={(f) => {
                          if (breakdownSortField === f) {
                            setBreakdownSortDirection(breakdownSortDirection === "asc" ? "desc" : "asc")
                          } else {
                            setBreakdownSortField(f)
                            setBreakdownSortDirection("asc")
                          }
                        }}
                        style={{ color: "white" }}
                      >
                        Invoice #
                      </SortableTableHead>
                      <SortableTableHead
                        field="pickup_date"
                        currentSortField={breakdownSortField}
                        currentSortDirection={breakdownSortDirection}
                        onSort={(f) => {
                          if (breakdownSortField === f) {
                            setBreakdownSortDirection(breakdownSortDirection === "asc" ? "desc" : "asc")
                          } else {
                            setBreakdownSortField(f)
                            setBreakdownSortDirection("asc")
                          }
                        }}
                        style={{ color: "white" }}
                      >
                        Pickup Date
                      </SortableTableHead>
                      <SortableTableHead
                        field="sale_type"
                        currentSortField={breakdownSortField}
                        currentSortDirection={breakdownSortDirection}
                        onSort={(f) => {
                          if (breakdownSortField === f) {
                            setBreakdownSortDirection(breakdownSortDirection === "asc" ? "desc" : "asc")
                          } else {
                            setBreakdownSortField(f)
                            setBreakdownSortDirection("asc")
                          }
                        }}
                        style={{ color: "white" }}
                      >
                        Sale Type
                      </SortableTableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {sortData(selectedSalesData, breakdownSortField, breakdownSortDirection).map((sale) => (
                      <TableRow key={sale.id}>
                        <TableCell className="font-medium" style={{ color: "#001f3f" }}>
                          {sale.tin}
                        </TableCell>
                        <TableCell style={{ color: "#001f3f" }}>{sale.name}</TableCell>
                        <TableCell style={{ color: "#001f3f" }}>
                          {sale.tax_month
                            ? new Date(sale.tax_month).toLocaleDateString("en-US", {
                              year: "numeric",
                              month: "short",
                              day: "numeric",
                            })
                            : "N/A"}
                        </TableCell>
                        <TableCell style={{ color: "#001f3f" }}>
                          <Badge variant="outline" style={{ color: "#001f3f" }}>
                            {sale.tax_type?.toUpperCase() || "N/A"}
                          </Badge>
                        </TableCell>
                        <TableCell style={{ color: "#001f3f" }}>
                          {sale.gross_taxable
                            ? new Intl.NumberFormat("en-PH", {
                              style: "currency",
                              currency: "PHP",
                            }).format(sale.gross_taxable)
                            : "N/A"}
                        </TableCell>
                        <TableCell style={{ color: "#001f3f" }}>
                          {sale.total_actual_amount
                            ? new Intl.NumberFormat("en-PH", {
                              style: "currency",
                              currency: "PHP",
                            }).format(sale.total_actual_amount)
                            : "N/A"}
                        </TableCell>
                        <TableCell style={{ color: "#001f3f" }}>{sale.invoice_number || "N/A"}</TableCell>
                        <TableCell style={{ color: "#001f3f" }}>
                          {sale.pickup_date
                            ? new Date(sale.pickup_date).toLocaleDateString("en-US", {
                              year: "numeric",
                              month: "short",
                              day: "numeric",
                            })
                            : "N/A"}
                        </TableCell>
                        <TableCell style={{ color: "#001f3f" }}>
                          <Badge variant="outline" style={{ color: "#001f3f" }}>
                            {sale.sale_type?.toUpperCase() || "N/A"}
                          </Badge>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>

              {selectedSalesData.length === 0 && !loadingSalesData && (
                <div className="text-center py-8" style={{ color: "#001f3f" }}>
                  <p>No sales data found for this commission report.</p>
                </div>
              )}

              <div className="flex justify-between items-center pt-4 border-t">
                <div style={{ color: "#001f3f" }}>
                  <strong>Total Records: {selectedSalesData.length}</strong>
                </div>
                <div style={{ color: "#001f3f" }}>
                  <strong>
                    Total Amount:{" "}
                    {new Intl.NumberFormat("en-PH", {
                      style: "currency",
                      currency: "PHP",
                    }).format(selectedSalesData.reduce((sum, sale) => sum + (sale.total_actual_amount || 0), 0))}
                  </strong>
                </div>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </ProtectedRoute>
  )
}
