"use client"

import { useState, useEffect, useMemo } from "react"
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Badge } from "@/components/ui/badge"
import { Textarea } from "@/components/ui/textarea"
import {
  ChevronDown,
  ChevronUp,
  Search,
  Loader2,
  UserPlus,
  Save,
  Trash2,
  Calculator,
  Sparkles,
  Users,
  ShieldCheck,
  Paperclip,
  Upload,
  X,
  ExternalLink,
} from "lucide-react"
import { toast } from "sonner"
import { supabase } from "@/lib/supabase/client"
import { useLrappMemberLookup } from "@/hooks/use-lrapp-member-lookup"
import { MemberTeamBadge } from "@/components/member-team-badge"
import { logNotification } from "@/utils/logNotification"
import {
  COMMISSION_ATTACHMENT_CATEGORIES,
  getCategoryBadgeClass,
  getCommissionAttachmentCategoryLabel,
  parseCommissionAttachments,
  type CommissionAttachmentItem,
} from "@/components/commission-attachments-modals"
import { ATTACHMENT_ACCEPT, isSupportedAttachmentFile } from "@/lib/attachment-types"
import {
  CALCULATION_TYPES,
  COMMISSION_TYPES,
  AGENT_RATE_OPTIONS,
  DEVELOPER_RATE_OPTIONS,
  EWT_RATE_OPTIONS,
  getDefaultEwtRate,
  formatCurrencyInput,
  formatPeso,
  parseNumericInput,
  calculateCommissionBreakdown,
} from "@/lib/commission-calculations"

export interface ReportSaleOption {
  id: string
  name: string
  invoice_number: string
  total_actual_amount: number
  tax_type?: string
}

export interface CommissionReportAgentModalProps {
  open: boolean
  mode: "add" | "edit"
  agent?: any | null
  reportUuid: string
  reportNumber: number | string
  salesOptions: ReportSaleOption[]
  profile: any
  onClose: () => void
  onSaved: (savedRow: any, mode: "add" | "edit") => void
  onDeleted?: (deletedUuid: string) => void
}

interface LrSearchResult {
  id: number
  name: string
  clientfamilyname: string
  developer: string
  reservationdate?: string
  agentid?: number
  projectname?: string
}

const STATUS_OPTIONS = [
  "NEW",
  "PENDING",
  "FOR APPROVAL",
  "APPROVED",
  "FOR RELEASE",
  "RELEASED",
  "HOLD",
  "CANCELLED",
]

function normalizeRateString(val: any, fallback: string): string {
  if (val === null || val === undefined || val === "") return fallback
  const num = Number.parseFloat(String(val))
  if (!Number.isFinite(num)) return fallback
  return num.toFixed(1)
}

function buildRateOptions(base: string[], currentValue: string): string[] {
  if (!currentValue || base.includes(currentValue)) return base
  const num = Number.parseFloat(currentValue)
  if (!Number.isFinite(num)) return base
  return [...base, currentValue].sort((a, b) => Number.parseFloat(a) - Number.parseFloat(b))
}

function toDateInputValue(raw?: string | null): string {
  if (!raw) return ""
  const s = String(raw).trim()
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10)
  const d = new Date(s)
  if (Number.isNaN(d.getTime())) return ""
  return d.toISOString().slice(0, 10)
}

export function CommissionReportAgentModal({
  open,
  mode,
  agent,
  reportUuid,
  reportNumber,
  salesOptions,
  profile,
  onClose,
  onSaved,
  onDeleted,
}: CommissionReportAgentModalProps) {
  const currentYear = new Date().getFullYear()
  const yearOptions = useMemo(() => Array.from({ length: 15 }, (_, i) => String(currentYear - i)), [currentYear])

  // Form fields
  const [salesUuid, setSalesUuid] = useState<string>("")
  const [invoiceNumber, setInvoiceNumber] = useState<string>("")
  const [agentName, setAgentName] = useState("")
  const [developer, setDeveloper] = useState("")
  const [client, setClient] = useState("")
  const [reservationDate, setReservationDate] = useState("")
  const [commType, setCommType] = useState<string>("COMM")
  const [status, setStatus] = useState<string>("NEW")
  const [bdoAccount, setBdoAccount] = useState("")
  const [comm, setComm] = useState("")

  // Agent calc inputs
  const [calculationType, setCalculationType] = useState<string>("nonvat with invoice")
  const [agentsRate, setAgentsRate] = useState<string>("4.0")
  const [developersRate, setDevelopersRate] = useState<string>("5.0")
  const [agentEwtRate, setAgentEwtRate] = useState<string>("5")

  // UM inputs
  const [showUm, setShowUm] = useState(false)
  const [umName, setUmName] = useState("")
  const [umBdoAccount, setUmBdoAccount] = useState("")
  const [umCalculationType, setUmCalculationType] = useState<string>("nonvat with invoice")
  const [umRate, setUmRate] = useState<string>("0.0")
  const [umDevelopersRate, setUmDevelopersRate] = useState<string>("5.0")
  const [umEwtRate, setUmEwtRate] = useState<string>("5")

  // TL inputs
  const [showTl, setShowTl] = useState(false)
  const [tlName, setTlName] = useState("")
  const [tlBdoAccount, setTlBdoAccount] = useState("")
  const [tlCalculationType, setTlCalculationType] = useState<string>("nonvat with invoice")
  const [tlRate, setTlRate] = useState<string>("0.0")
  const [tlDevelopersRate, setTlDevelopersRate] = useState<string>("5.0")
  const [tlEwtRate, setTlEwtRate] = useState<string>("5")

  // Remarks & optional LR metadata
  const [secretaryRemarks, setSecretaryRemarks] = useState("")
  const [accountingRemarks, setAccountingRemarks] = useState("")
  const [lrsalesId, setLrsalesId] = useState<string | null>(null)
  const [memberId, setMemberId] = useState<string | null>(null)
  const [teamName, setTeamName] = useState<string | null>(null)
  const [teamLeaderName, setTeamLeaderName] = useState<string | null>(null)
  const [subteamName, setSubteamName] = useState<string | null>(null)
  const [unitManagerName, setUnitManagerName] = useState<string | null>(null)

  // Quick LR Sales search (collapsible in Add mode)
  const [showLrSearch, setShowLrSearch] = useState(false)
  const [searchDev, setSearchDev] = useState("")
  const [searchAgent, setSearchAgent] = useState("")
  const [searchClient, setSearchClient] = useState("")
  const [searchYear, setSearchYear] = useState(String(currentYear))
  const [isSearching, setIsSearching] = useState(false)
  const [searchResults, setSearchResults] = useState<LrSearchResult[]>([])
  const { lookupMembers, getMember } = useLrappMemberLookup()

  // Save / Delete state
  const [isSaving, setIsSaving] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [isDeleting, setIsDeleting] = useState(false)

  // Reset / hydrate form when modal opens
  useEffect(() => {
    if (!open) return
    setConfirmDelete(false)
    setSearchResults([])
    setShowLrSearch(false)

    if (mode === "edit" && agent) {
      const calcType = agent.calculation_type || agent.calculationType || "nonvat with invoice"
      const umCalc = agent.um_calculation_type || agent.umCalculationType || "nonvat with invoice"
      const tlCalc = agent.tl_calculation_type || agent.tlCalculationType || "nonvat with invoice"

      setSalesUuid(agent.sales_uuid || "")
      setInvoiceNumber(agent.invoice_number || "")
      setAgentName(agent.agent_name || "")
      setDeveloper(agent.developer || "")
      setClient(agent.client || "")
      setReservationDate(toDateInputValue(agent.reservation_date))
      setCommType(agent.comm_type || agent.type || "COMM")
      setStatus(agent.status || "NEW")
      setBdoAccount(agent.bdo_account || "")
      setComm(agent.comm !== null && agent.comm !== undefined ? formatCurrencyInput(String(agent.comm)) : "")

      setCalculationType(calcType)
      setAgentsRate(normalizeRateString(agent.agents_rate, "4.0"))
      setDevelopersRate(normalizeRateString(agent.developers_rate, "5.0"))
      setAgentEwtRate(
        agent.agent_ewt_rate !== null && agent.agent_ewt_rate !== undefined && agent.agent_ewt_rate !== ""
          ? String(agent.agent_ewt_rate)
          : getDefaultEwtRate(calcType),
      )

      const hasUm = Boolean(agent.um_name || parseNumericInput(agent.um_rate) > 0 || parseNumericInput(agent.um_net_comm) > 0)
      setShowUm(hasUm)
      setUmName(agent.um_name || "")
      setUmBdoAccount(agent.um_bdo_account || "")
      setUmCalculationType(umCalc)
      setUmRate(normalizeRateString(agent.um_rate, "0.0"))
      setUmDevelopersRate(normalizeRateString(agent.um_developers_rate, "5.0"))
      setUmEwtRate(
        agent.um_ewt_rate !== null && agent.um_ewt_rate !== undefined && agent.um_ewt_rate !== ""
          ? String(agent.um_ewt_rate)
          : getDefaultEwtRate(umCalc),
      )

      const hasTl = Boolean(agent.tl_name || parseNumericInput(agent.tl_rate) > 0 || parseNumericInput(agent.tl_net_comm) > 0)
      setShowTl(hasTl)
      setTlName(agent.tl_name || "")
      setTlBdoAccount(agent.tl_bdo_account || "")
      setTlCalculationType(tlCalc)
      setTlRate(normalizeRateString(agent.tl_rate, "0.0"))
      setTlDevelopersRate(normalizeRateString(agent.tl_developers_rate, "5.0"))
      setTlEwtRate(
        agent.tl_ewt_rate !== null && agent.tl_ewt_rate !== undefined && agent.tl_ewt_rate !== ""
          ? String(agent.tl_ewt_rate)
          : getDefaultEwtRate(tlCalc),
      )

      setSecretaryRemarks(agent.secretary_remarks || "")
      setAccountingRemarks(agent.accounting_remarks || "")
      setLrsalesId(agent.lrsalesid ? String(agent.lrsalesid) : null)
      setMemberId(agent.memberid ? String(agent.memberid) : null)
      setTeamName(agent.team_name || null)
      setTeamLeaderName(agent.team_leader_name || null)
      setSubteamName(agent.subteam_name || null)
      setUnitManagerName(agent.unit_manager_name || null)
      setExistingAttachments(parseCommissionAttachments(agent.attachments))
      setQueuedFiles([])
      setAttachmentError(null)
    } else {
      // Add mode defaults
      const defaultSale = salesOptions.length === 1 ? salesOptions[0] : salesOptions[0] || null
      setSalesUuid(defaultSale?.id || "")
      setInvoiceNumber(defaultSale?.invoice_number || "")
      setAgentName("")
      setDeveloper(defaultSale?.name || "")
      setSearchDev(defaultSale?.name || "")
      setClient("")
      setReservationDate("")
      setCommType("COMM")
      setStatus("NEW")
      setBdoAccount("")
      setComm("")

      setCalculationType("nonvat with invoice")
      setAgentsRate("4.0")
      setDevelopersRate("5.0")
      setAgentEwtRate("5")

      setShowUm(false)
      setUmName("")
      setUmBdoAccount("")
      setUmCalculationType("nonvat with invoice")
      setUmRate("0.0")
      setUmDevelopersRate("5.0")
      setUmEwtRate("5")

      setShowTl(false)
      setTlName("")
      setTlBdoAccount("")
      setTlCalculationType("nonvat with invoice")
      setTlRate("0.0")
      setTlDevelopersRate("5.0")
      setTlEwtRate("5")

      setSecretaryRemarks("")
      setAccountingRemarks("")
      setLrsalesId(null)
      setMemberId(null)
      setTeamName(null)
      setTeamLeaderName(null)
      setSubteamName(null)
      setUnitManagerName(null)
      setExistingAttachments([])
      setQueuedFiles([])
      setAttachmentError(null)
    }
  }, [open, mode, agent, salesOptions])

  const [existingAttachments, setExistingAttachments] = useState<CommissionAttachmentItem[]>([])
  const [queuedFiles, setQueuedFiles] = useState<Array<{ file: File; category: string }>>([])
  const [uploadCategory, setUploadCategory] = useState<string>("proof_of_transfer")
  const [attachmentError, setAttachmentError] = useState<string | null>(null)

  const handleQueueFiles = (files: File[]) => {
    const allowed = files.filter((f) => isSupportedAttachmentFile(f))
    if (allowed.length !== files.length) {
      setAttachmentError("Only image, PDF, Excel (.xlsx/.xls), and CSV files are allowed.")
    } else {
      setAttachmentError(null)
    }
    if (allowed.length > 0) {
      setQueuedFiles((prev) => [
        ...prev,
        ...allowed.map((file) => ({ file, category: uploadCategory })),
      ])
    }
  }

  const handleRemoveExistingAttachment = async (idx: number) => {
    const target = existingAttachments[idx]
    if (!target) return
    if (!window.confirm(`Remove attachment "${target.name}"?`)) return
    try {
      const s3Key = target.url?.split(".amazonaws.com/")[1]
      if (s3Key) {
        await fetch("/api/delete-from-s3", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ key: s3Key }),
        }).catch(() => {})
      }
    } catch {}
    setExistingAttachments((prev) => prev.filter((_, i) => i !== idx))
  }

  useEffect(() => {
    if (!open) return
    const onPaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items
      if (!items) return
      const pasted: File[] = []
      for (let i = 0; i < items.length; i++) {
        if (items[i].kind === "file") {
          const f = items[i].getAsFile()
          if (f) pasted.push(f)
        }
      }
      if (pasted.length > 0) {
        e.preventDefault()
        handleQueueFiles(pasted)
      }
    }
    window.addEventListener("paste", onPaste)
    return () => window.removeEventListener("paste", onPaste)
  }, [open, uploadCategory])

  // Live calculations (instant, zero lag)
  const calc = useMemo(
    () =>
      calculateCommissionBreakdown({
        comm,
        calculation_type: calculationType,
        agents_rate: agentsRate,
        developers_rate: developersRate,
        agent_ewt_rate: agentEwtRate,
        um_calculation_type: umCalculationType,
        um_rate: showUm ? umRate : "0",
        um_developers_rate: umDevelopersRate,
        um_ewt_rate: umEwtRate,
        tl_calculation_type: tlCalculationType,
        tl_rate: showTl ? tlRate : "0",
        tl_developers_rate: tlDevelopersRate,
        tl_ewt_rate: tlEwtRate,
      }),
    [
      comm,
      calculationType,
      agentsRate,
      developersRate,
      agentEwtRate,
      showUm,
      umCalculationType,
      umRate,
      umDevelopersRate,
      umEwtRate,
      showTl,
      tlCalculationType,
      tlRate,
      tlDevelopersRate,
      tlEwtRate,
    ],
  )

  const handleSaleSelect = (selectedId: string) => {
    if (selectedId === "__none__") {
      setSalesUuid("")
      setInvoiceNumber("")
      return
    }
    setSalesUuid(selectedId)
    const found = salesOptions.find((s) => s.id === selectedId)
    if (found) {
      setInvoiceNumber(found.invoice_number || "")
      if (!developer.trim() && found.name) {
        setDeveloper(found.name)
      }
    }
  }

  const handleCalcTypeChange = (val: string) => {
    setCalculationType(val)
    setAgentEwtRate(getDefaultEwtRate(val))
  }

  const handleUmCalcTypeChange = (val: string) => {
    setUmCalculationType(val)
    setUmEwtRate(getDefaultEwtRate(val))
  }

  const handleTlCalcTypeChange = (val: string) => {
    setTlCalculationType(val)
    setTlEwtRate(getDefaultEwtRate(val))
  }

  const handleLrSearch = async () => {
    if (!searchDev.trim() && !searchAgent.trim() && !searchClient.trim()) {
      toast.error("Enter a developer, agent, or client name to search")
      return
    }
    setIsSearching(true)
    try {
      const params = new URLSearchParams()
      if (searchAgent.trim()) params.append("name", searchAgent.trim())
      if (searchYear) params.append("year", searchYear)
      if (searchDev.trim()) params.append("developer", searchDev.trim())
      if (searchClient.trim()) params.append("clientfamilyname", searchClient.trim())

      const res = await fetch(`${process.env.NEXT_PUBLIC_NEXT_API_ROUTE_LR}/search-sales-report?${params}`)
      if (res.ok) {
        const data = await res.json()
        const list: LrSearchResult[] = Array.isArray(data) ? data : []
        setSearchResults(list)
        if (list.length > 0) {
          lookupMembers(list.map((r) => ({ agentid: r.agentid, name: r.name })))
        } else {
          toast.info("No matching LR sales records found")
        }
      } else {
        toast.error("Failed to search LR sales")
        setSearchResults([])
      }
    } catch (err) {
      console.error("LR search error:", err)
      toast.error("Error searching LR sales")
      setSearchResults([])
    } finally {
      setIsSearching(false)
    }
  }

  const applyLrResult = (item: LrSearchResult) => {
    const member = getMember(item.agentid, item.name)
    const detectedTeam = member?.team?.name || ""
    const detectedTl = member?.team?.leader?.name || member?.team?.leader_name || ""
    const detectedSubteam = member?.subteam?.name || ""
    const detectedUm = member?.subteam?.leader?.name || member?.subteam?.leader_name || ""

    setAgentName(item.name || "")
    setDeveloper(item.developer || developer)
    setClient(item.clientfamilyname || "")
    setReservationDate(toDateInputValue(item.reservationdate))
    setLrsalesId(item.id ? String(item.id) : null)
    setMemberId(item.agentid ? String(item.agentid) : null)
    setTeamName(detectedTeam || null)
    setTeamLeaderName(detectedTl || null)
    setSubteamName(detectedSubteam || null)
    setUnitManagerName(detectedUm || null)

    if (detectedUm) {
      setUmName(detectedUm)
      setShowUm(true)
    }
    if (detectedTl) {
      setTlName(detectedTl)
      setShowTl(true)
    }

    setShowLrSearch(false)
    toast.success(`Filled details for ${item.name}`)
  }

  const toNullableNumber = (val: string | number | null | undefined): number | null => {
    if (val === null || val === undefined || val === "") return null
    const cleaned = String(val).replace(/,/g, "").trim()
    if (!cleaned) return null
    const n = Number(cleaned)
    return Number.isFinite(n) ? n : null
  }

  const handleSave = async () => {
    if (!agentName.trim()) {
      toast.error("Agent Name is required")
      return
    }
    if (!developer.trim()) {
      toast.error("Developer is required")
      return
    }

    setIsSaving(true)
    try {
      const payload: Record<string, any> = {
        agent_name: agentName.trim(),
        developer: developer.trim(),
        client: client.trim() || null,
        reservation_date: reservationDate || null,
        comm: toNullableNumber(comm),
        comm_type: commType || "COMM",
        bdo_account: bdoAccount.trim() || null,
        net_of_vat: toNullableNumber(calc.net_of_vat),
        status: status || "NEW",
        calculation_type: calculationType,
        agents_rate: toNullableNumber(agentsRate),
        developers_rate: toNullableNumber(developersRate),
        agent_amount: toNullableNumber(calc.agent_amount),
        agent_vat: toNullableNumber(calc.agent_vat),
        agent_ewt: toNullableNumber(calc.agent_ewt),
        agent_ewt_rate: toNullableNumber(agentEwtRate),
        agent_net_comm: toNullableNumber(calc.agent_net_comm),
        um_name: showUm && umName.trim() ? umName.trim() : null,
        um_bdo_account: showUm && umBdoAccount.trim() ? umBdoAccount.trim() : null,
        um_calculation_type: showUm ? umCalculationType : null,
        um_rate: showUm ? toNullableNumber(umRate) : null,
        um_developers_rate: showUm ? toNullableNumber(umDevelopersRate) : null,
        um_amount: showUm ? toNullableNumber(calc.um_amount) : null,
        um_vat: showUm ? toNullableNumber(calc.um_vat) : null,
        um_ewt: showUm ? toNullableNumber(calc.um_ewt) : null,
        um_ewt_rate: showUm ? toNullableNumber(umEwtRate) : null,
        um_net_comm: showUm ? toNullableNumber(calc.um_net_comm) : null,
        tl_name: showTl && tlName.trim() ? tlName.trim() : null,
        tl_bdo_account: showTl && tlBdoAccount.trim() ? tlBdoAccount.trim() : null,
        tl_calculation_type: showTl ? tlCalculationType : null,
        tl_rate: showTl ? toNullableNumber(tlRate) : null,
        tl_developers_rate: showTl ? toNullableNumber(tlDevelopersRate) : null,
        tl_amount: showTl ? toNullableNumber(calc.tl_amount) : null,
        tl_vat: showTl ? toNullableNumber(calc.tl_vat) : null,
        tl_ewt: showTl ? toNullableNumber(calc.tl_ewt) : null,
        tl_ewt_rate: showTl ? toNullableNumber(tlEwtRate) : null,
        tl_net_comm: showTl ? toNullableNumber(calc.tl_net_comm) : null,
        secretary_remarks: secretaryRemarks.trim() || null,
        accounting_remarks: accountingRemarks.trim() || null,
        sales_uuid: salesUuid || null,
        invoice_number: invoiceNumber || null,
        lrsalesid: lrsalesId,
        memberid: memberId,
      }

      // Upload any newly queued categorized attachments to S3 before saving
      let finalAttachments: CommissionAttachmentItem[] = [...existingAttachments]
      if (queuedFiles.length > 0) {
        const uploadedNow: CommissionAttachmentItem[] = []
        for (let i = 0; i < queuedFiles.length; i++) {
          const { file, category } = queuedFiles[i]
          const presignedRes = await fetch("/api/get-s3-upload-url", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              fileName: file.name,
              fileType: file.type || "application/octet-stream",
              category: "commission-agent-breakdown",
              attachmentType: category,
              reportNumber: String(reportNumber),
              assignedArea: profile?.assigned_area || "Unknown",
              agentName: agentName.trim() || "Agent",
              existingCount: finalAttachments.length,
              fileIndex: i,
            }),
          })
          if (!presignedRes.ok) {
            const err = await presignedRes.json().catch(() => ({}))
            throw new Error(err.error || `Failed to upload ${file.name}`)
          }
          const { uploadUrl, publicUrl, fileName } = await presignedRes.json()
          const s3Res = await fetch(uploadUrl, {
            method: "PUT",
            headers: { "Content-Type": file.type || "application/octet-stream" },
            body: file,
          })
          if (!s3Res.ok) throw new Error(`S3 upload failed for ${file.name}`)
          uploadedNow.push({
            name: fileName,
            url: publicUrl,
            category,
            categoryLabel: getCommissionAttachmentCategoryLabel(category),
            uploadedAt: new Date().toISOString(),
            uploadedBy: profile?.full_name || profile?.email || "User",
            uploadedByRole: profile?.role || undefined,
          })
        }
        finalAttachments = [...finalAttachments, ...uploadedNow]
      }
      if (finalAttachments.length > 0 || (mode === "edit" && parseCommissionAttachments(agent?.attachments).length > 0)) {
        payload.attachments = finalAttachments
      }

      if (mode === "add") {
        const insertPayload: Record<string, any> = {
          ...payload,
          commission_report_uuid: reportUuid,
          commission_report_number: Number(reportNumber),
          agent_uuid: profile?.id || null,
          is_unencoded_sale: !lrsalesId,
          team_name: teamName,
          team_leader_name: teamLeaderName,
          subteam_name: subteamName,
          unit_manager_name: unitManagerName,
        }

        let { data, error } = await supabase
          .from("commission_agent_breakdown")
          .insert(insertPayload)
          .select()
          .single()

        if (error && /column .* does not exist/i.test(error.message || "")) {
          const {
            is_unencoded_sale: _u,
            team_name: _tn,
            team_leader_name: _tl,
            subteam_name: _st,
            unit_manager_name: _um,
            attachments: _att,
            ...stripped
          } = insertPayload
          const retry = await supabase
            .from("commission_agent_breakdown")
            .insert(stripped)
            .select()
            .single()
          data = retry.data
          error = retry.error
        }

        if (error) throw error

        // Touch report updated_at
        await supabase
          .from("commission_report")
          .update({ updated_at: new Date().toISOString() })
          .eq("uuid", reportUuid)

        if (profile?.id) {
          logNotification(supabase, {
            action: "commission_agent_added",
            description: `Added agent ${agentName.trim()} to Commission Report #${reportNumber} by ${profile.full_name || profile.id}`,
            ip_address: null,
            location: null,
            meta: JSON.stringify({
              report_number: reportNumber,
              agent_uuid: data?.uuid,
              agent_name: agentName.trim(),
              comm: payload.comm,
              agent_net_comm: payload.agent_net_comm,
            }),
            user_agent: typeof window !== "undefined" ? window.navigator.userAgent : "server",
            user_email: profile.email,
            user_name: profile.full_name || profile.id,
            user_uuid: profile.id,
          })
        }

        toast.success(`Added ${agentName.trim()} to report #${reportNumber}`)
        onSaved(data, "add")
        onClose()
      } else {
        const { data, error } = await supabase
          .from("commission_agent_breakdown")
          .update(payload)
          .eq("uuid", agent.uuid)
          .select()
          .single()

        if (error) throw error

        await supabase
          .from("commission_report")
          .update({ updated_at: new Date().toISOString() })
          .eq("uuid", reportUuid)

        if (profile?.id) {
          logNotification(supabase, {
            action: "commission_agent_updated",
            description: `Updated agent ${agentName.trim()} in Commission Report #${reportNumber} by ${profile.full_name || profile.id}`,
            ip_address: null,
            location: null,
            meta: JSON.stringify({
              report_number: reportNumber,
              agent_uuid: agent.uuid,
              agent_name: agentName.trim(),
              comm: payload.comm,
              agent_net_comm: payload.agent_net_comm,
            }),
            user_agent: typeof window !== "undefined" ? window.navigator.userAgent : "server",
            user_email: profile.email,
            user_name: profile.full_name || profile.id,
            user_uuid: profile.id,
          })
        }

        toast.success(`Updated ${agentName.trim()}`)
        onSaved(data, "edit")
        onClose()
      }
    } catch (err: any) {
      console.error("Failed to save agent breakdown:", err)
      toast.error(err?.message || "Failed to save agent record")
    } finally {
      setIsSaving(false)
    }
  }

  const handleDelete = async () => {
    if (!agent?.uuid) return
    setIsDeleting(true)
    try {
      const { error } = await supabase
        .from("commission_agent_breakdown")
        .delete()
        .eq("uuid", agent.uuid)

      if (error) throw error

      await supabase
        .from("commission_report")
        .update({ updated_at: new Date().toISOString() })
        .eq("uuid", reportUuid)

      if (profile?.id) {
        logNotification(supabase, {
          action: "commission_agent_deleted",
          description: `Removed agent ${agent.agent_name} from Commission Report #${reportNumber} by ${profile.full_name || profile.id}`,
          ip_address: null,
          location: null,
          meta: JSON.stringify({
            report_number: reportNumber,
            agent_uuid: agent.uuid,
            agent_name: agent.agent_name,
          }),
          user_agent: typeof window !== "undefined" ? window.navigator.userAgent : "server",
          user_email: profile.email,
          user_name: profile.full_name || profile.id,
          user_uuid: profile.id,
        })
      }

      toast.success(`Removed ${agent.agent_name}`)
      onDeleted?.(agent.uuid)
      onClose()
    } catch (err: any) {
      console.error("Failed to delete agent breakdown:", err)
      toast.error(err?.message || "Failed to remove agent record")
    } finally {
      setIsDeleting(false)
    }
  }

  const agentRateChoices = useMemo(() => buildRateOptions(AGENT_RATE_OPTIONS, agentsRate), [agentsRate])
  const devRateChoices = useMemo(() => buildRateOptions(DEVELOPER_RATE_OPTIONS, developersRate), [developersRate])
  const umRateChoices = useMemo(() => buildRateOptions(AGENT_RATE_OPTIONS, umRate), [umRate])
  const umDevRateChoices = useMemo(() => buildRateOptions(DEVELOPER_RATE_OPTIONS, umDevelopersRate), [umDevelopersRate])
  const tlRateChoices = useMemo(() => buildRateOptions(AGENT_RATE_OPTIONS, tlRate), [tlRate])
  const tlDevRateChoices = useMemo(() => buildRateOptions(DEVELOPER_RATE_OPTIONS, tlDevelopersRate), [tlDevelopersRate])

  return (
    <Dialog open={open} onOpenChange={(isOpen) => !isOpen && onClose()}>
      <DialogContent className="max-w-3xl max-h-[92vh] overflow-y-auto bg-white p-0 gap-0">
        {/* Header */}
        <DialogHeader className="px-6 pt-5 pb-4 border-b border-gray-200 bg-slate-50/70">
          <div className="flex items-center justify-between gap-3">
            <div>
              <DialogTitle className="text-lg font-bold text-[#001f3f] flex items-center gap-2">
                {mode === "add" ? (
                  <>
                    <UserPlus className="h-5 w-5 text-[#3c8dbc]" />
                    Add Agent to Report #{reportNumber}
                  </>
                ) : (
                  <>
                    <Calculator className="h-5 w-5 text-[#3c8dbc]" />
                    Edit Agent Breakdown
                  </>
                )}
              </DialogTitle>
              <p className="text-xs text-gray-500 mt-0.5">
                Same commission formulas as Commission Generator — calculations update automatically.
              </p>
            </div>
          </div>

          {/* Live Calculated Summary Strip */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-3">
            <div className="rounded-md border border-gray-200 bg-white px-3 py-2">
              <div className="text-[11px] uppercase tracking-wide text-gray-500">Gross Comm</div>
              <div className="text-sm font-bold text-[#001f3f]">{formatPeso(comm)}</div>
            </div>
            <div className="rounded-md border border-emerald-200 bg-emerald-50/60 px-3 py-2">
              <div className="text-[11px] uppercase tracking-wide text-emerald-700">Agent Net</div>
              <div className="text-sm font-bold text-emerald-700">{formatPeso(calc.agent_net_comm)}</div>
            </div>
            <div className="rounded-md border border-orange-200 bg-orange-50/60 px-3 py-2">
              <div className="text-[11px] uppercase tracking-wide text-orange-700">UM Net</div>
              <div className="text-sm font-bold text-orange-700">{formatPeso(calc.um_net_comm)}</div>
            </div>
            <div className="rounded-md border border-amber-200 bg-amber-50/60 px-3 py-2">
              <div className="text-[11px] uppercase tracking-wide text-amber-800">TL Net</div>
              <div className="text-sm font-bold text-amber-800">{formatPeso(calc.tl_net_comm)}</div>
            </div>
          </div>
        </DialogHeader>

        {/* Body */}
        <div className="px-6 py-5 space-y-5">
          {/* Optional LR Sales Quick Auto-Fill (Add Mode) */}
          {mode === "add" && (
            <div className="rounded-lg border border-blue-200 bg-blue-50/40 overflow-hidden">
              <button
                type="button"
                onClick={() => setShowLrSearch((v) => !v)}
                className="w-full flex items-center justify-between px-4 py-2.5 text-left hover:bg-blue-50/80 transition-colors"
              >
                <span className="flex items-center gap-2 text-sm font-medium text-[#001f3f]">
                  <Sparkles className="h-4 w-4 text-[#3c8dbc]" />
                  Quick Auto-Fill from LR Sales (Optional)
                </span>
                {showLrSearch ? (
                  <ChevronUp className="h-4 w-4 text-gray-500" />
                ) : (
                  <ChevronDown className="h-4 w-4 text-gray-500" />
                )}
              </button>

              {showLrSearch && (
                <div className="px-4 pb-4 pt-2 border-t border-blue-100 space-y-3 bg-white">
                  <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
                    <Input
                      placeholder="Developer"
                      value={searchDev}
                      onChange={(e) => setSearchDev(e.target.value)}
                      className="h-9 text-sm"
                    />
                    <Input
                      placeholder="Agent Name"
                      value={searchAgent}
                      onChange={(e) => setSearchAgent(e.target.value)}
                      className="h-9 text-sm"
                    />
                    <Input
                      placeholder="Client Name"
                      value={searchClient}
                      onChange={(e) => setSearchClient(e.target.value)}
                      className="h-9 text-sm"
                    />
                    <div className="flex gap-2">
                      <Select value={searchYear} onValueChange={setSearchYear}>
                        <SelectTrigger className="h-9 text-sm">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {yearOptions.map((y) => (
                            <SelectItem key={y} value={y}>
                              {y}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <Button
                        type="button"
                        size="sm"
                        onClick={handleLrSearch}
                        disabled={isSearching}
                        className="h-9 bg-[#3c8dbc] hover:bg-[#367fa9] text-white shrink-0"
                      >
                        {isSearching ? <Loader2 className="h-4 w-4 animate-spin" /> : <Search className="h-4 w-4" />}
                      </Button>
                    </div>
                  </div>

                  {searchResults.length > 0 && (
                    <div className="max-h-44 overflow-y-auto divide-y divide-gray-100 border rounded-md">
                      {searchResults.map((r) => (
                        <div
                          key={r.id}
                          className="flex items-center justify-between gap-2 px-3 py-2 hover:bg-blue-50/60 text-sm"
                        >
                          <div className="min-w-0">
                            <div className="font-medium text-gray-900 truncate flex items-center gap-2">
                              <span>{r.name}</span>
                              <MemberTeamBadge member={getMember(r.agentid, r.name)} />
                            </div>
                            <div className="text-xs text-gray-500 truncate">
                              {r.developer} · Client: {r.clientfamilyname || "N/A"} · Res: {r.reservationdate || "N/A"}
                            </div>
                          </div>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => applyLrResult(r)}
                            className="h-7 text-xs border-[#3c8dbc] text-[#3c8dbc] hover:bg-[#3c8dbc] hover:text-white shrink-0"
                          >
                            Use
                          </Button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Section 1: Sale & Basic Info */}
          <div className="space-y-3">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-gray-500">
              1. Sale & Basic Details
            </h3>

            {salesOptions.length > 0 && (
              <div className="space-y-1">
                <Label className="text-xs font-medium text-gray-700">Linked Sale / Invoice</Label>
                <Select value={salesUuid || "__none__"} onValueChange={handleSaleSelect}>
                  <SelectTrigger className="h-9 text-sm bg-white">
                    <SelectValue placeholder="Select linked sale record" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__none__">No linked sale (Standalone)</SelectItem>
                    {salesOptions.map((s) => (
                      <SelectItem key={s.id} value={s.id}>
                        Invoice #{s.invoice_number || "N/A"} — {s.name} ({formatPeso(s.total_actual_amount)})
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="space-y-1">
                <Label className="text-xs font-medium text-gray-700">
                  Agent Name <span className="text-red-500">*</span>
                </Label>
                <Input
                  value={agentName}
                  onChange={(e) => setAgentName(e.target.value)}
                  placeholder="Full name"
                  className="h-9 text-sm"
                />
              </div>
              <div className="space-y-1">
                <Label className="text-xs font-medium text-gray-700">
                  Developer <span className="text-red-500">*</span>
                </Label>
                <Input
                  value={developer}
                  onChange={(e) => setDeveloper(e.target.value)}
                  placeholder="Developer name"
                  className="h-9 text-sm"
                />
              </div>
              <div className="space-y-1">
                <Label className="text-xs font-medium text-gray-700">Client</Label>
                <Input
                  value={client}
                  onChange={(e) => setClient(e.target.value)}
                  placeholder="Client name"
                  className="h-9 text-sm"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
              <div className="space-y-1">
                <Label className="text-xs font-medium text-gray-700">Gross Commission (₱)</Label>
                <Input
                  value={comm}
                  onChange={(e) => setComm(formatCurrencyInput(e.target.value))}
                  placeholder="0.00"
                  className="h-9 text-sm font-semibold text-[#001f3f]"
                />
              </div>
              <div className="space-y-1">
                <Label className="text-xs font-medium text-gray-700">Type</Label>
                <Select value={commType} onValueChange={setCommType}>
                  <SelectTrigger className="h-9 text-sm bg-white">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {COMMISSION_TYPES.map((t) => (
                      <SelectItem key={t} value={t}>
                        {t}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <Label className="text-xs font-medium text-gray-700">Reservation Date</Label>
                <Input
                  type="date"
                  value={reservationDate}
                  onChange={(e) => setReservationDate(e.target.value)}
                  className="h-9 text-sm"
                />
              </div>
              <div className="space-y-1">
                <Label className="text-xs font-medium text-gray-700">Status</Label>
                <Select value={status || "NEW"} onValueChange={setStatus}>
                  <SelectTrigger className="h-9 text-sm bg-white">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {!STATUS_OPTIONS.includes(status) && status && (
                      <SelectItem value={status}>{status}</SelectItem>
                    )}
                    {STATUS_OPTIONS.map((s) => (
                      <SelectItem key={s} value={s}>
                        {s}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label className="text-xs font-medium text-gray-700">Agent BDO Account #</Label>
                <Input
                  value={bdoAccount}
                  onChange={(e) => setBdoAccount(e.target.value)}
                  placeholder="Optional BDO account number"
                  className="h-9 text-sm"
                />
              </div>
              <div className="space-y-1">
                <Label className="text-xs font-medium text-gray-700">Invoice #</Label>
                <Input
                  value={invoiceNumber}
                  onChange={(e) => setInvoiceNumber(e.target.value)}
                  placeholder="Optional invoice number"
                  className="h-9 text-sm font-mono"
                />
              </div>
            </div>
          </div>

          {/* Section 2: Agent Commission Calculation */}
          <div className="rounded-lg border border-gray-200 p-4 space-y-3 bg-slate-50/50">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-[#001f3f] flex items-center gap-1.5">
                <Calculator className="h-3.5 w-3.5 text-[#3c8dbc]" />
                2. Agent Commission Calculation
              </h3>
              {calc.net_of_vat && (
                <Badge variant="outline" className="text-xs bg-white font-mono">
                  Net of VAT: {formatPeso(calc.net_of_vat)}
                </Badge>
              )}
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div className="space-y-1 col-span-2 sm:col-span-1">
                <Label className="text-xs font-medium text-gray-700">Calculation Type</Label>
                <Select value={calculationType} onValueChange={handleCalcTypeChange}>
                  <SelectTrigger className="h-9 text-sm bg-white">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {CALCULATION_TYPES.map((c) => (
                      <SelectItem key={c.value} value={c.value}>
                        {c.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <Label className="text-xs font-medium text-gray-700">Agent Rate (%)</Label>
                <Select value={agentsRate} onValueChange={setAgentsRate}>
                  <SelectTrigger className="h-9 text-sm bg-white">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {agentRateChoices.map((r) => (
                      <SelectItem key={r} value={r}>
                        {r}%
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <Label className="text-xs font-medium text-gray-700">Developer Rate (%)</Label>
                <Select value={developersRate} onValueChange={setDevelopersRate}>
                  <SelectTrigger className="h-9 text-sm bg-white">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {devRateChoices.map((r) => (
                      <SelectItem key={r} value={r}>
                        {r}%
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <Label className="text-xs font-medium text-gray-700">EWT Rate (%)</Label>
                <Select value={agentEwtRate} onValueChange={setAgentEwtRate}>
                  <SelectTrigger className="h-9 text-sm bg-white">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {!EWT_RATE_OPTIONS.includes(agentEwtRate) && (
                      <SelectItem value={agentEwtRate}>{agentEwtRate}%</SelectItem>
                    )}
                    {EWT_RATE_OPTIONS.map((r) => (
                      <SelectItem key={r} value={r}>
                        {r}%
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-1 text-xs">
              <div className="rounded bg-white border px-2.5 py-1.5">
                <span className="text-gray-500 block">Agent Amount</span>
                <span className="font-semibold text-gray-900">{formatPeso(calc.agent_amount)}</span>
              </div>
              <div className="rounded bg-white border px-2.5 py-1.5">
                <span className="text-gray-500 block">VAT</span>
                <span className="font-semibold text-gray-900">{formatPeso(calc.agent_vat)}</span>
              </div>
              <div className="rounded bg-white border px-2.5 py-1.5">
                <span className="text-gray-500 block">EWT</span>
                <span className="font-semibold text-gray-900">{formatPeso(calc.agent_ewt)}</span>
              </div>
              <div className="rounded bg-emerald-50 border border-emerald-200 px-2.5 py-1.5">
                <span className="text-emerald-700 block">Net Commission</span>
                <span className="font-bold text-emerald-700">{formatPeso(calc.agent_net_comm)}</span>
              </div>
            </div>
          </div>

          {/* Section 3: Unit Manager (UM) — Collapsible */}
          <div className="rounded-lg border border-gray-200 overflow-hidden">
            <button
              type="button"
              onClick={() => setShowUm((v) => !v)}
              className="w-full flex items-center justify-between px-4 py-2.5 bg-orange-50/40 hover:bg-orange-50/70 transition-colors"
            >
              <span className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-orange-800">
                <Users className="h-3.5 w-3.5" />
                3. Unit Manager (UM) Override
                {showUm && umName && (
                  <Badge variant="outline" className="normal-case font-medium text-orange-800 bg-white">
                    {umName} · {formatPeso(calc.um_net_comm)}
                  </Badge>
                )}
              </span>
              <span className="text-xs text-orange-700 flex items-center gap-1">
                {showUm ? "Hide" : "Add / Edit UM"}
                {showUm ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
              </span>
            </button>

            {showUm && (
              <div className="p-4 space-y-3 border-t border-orange-100 bg-white">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <Label className="text-xs font-medium text-gray-700">UM Name</Label>
                    <Input
                      value={umName}
                      onChange={(e) => setUmName(e.target.value)}
                      placeholder="Unit Manager name"
                      className="h-9 text-sm"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs font-medium text-gray-700">UM BDO Account #</Label>
                    <Input
                      value={umBdoAccount}
                      onChange={(e) => setUmBdoAccount(e.target.value)}
                      placeholder="Optional BDO account"
                      className="h-9 text-sm"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                  <div className="space-y-1 col-span-2 sm:col-span-1">
                    <Label className="text-xs font-medium text-gray-700">UM Calc Type</Label>
                    <Select value={umCalculationType} onValueChange={handleUmCalcTypeChange}>
                      <SelectTrigger className="h-9 text-sm bg-white">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {CALCULATION_TYPES.map((c) => (
                          <SelectItem key={c.value} value={c.value}>
                            {c.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs font-medium text-gray-700">UM Rate (%)</Label>
                    <Select value={umRate} onValueChange={setUmRate}>
                      <SelectTrigger className="h-9 text-sm bg-white">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {umRateChoices.map((r) => (
                          <SelectItem key={r} value={r}>
                            {r}%
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs font-medium text-gray-700">Dev Rate (%)</Label>
                    <Select value={umDevelopersRate} onValueChange={setUmDevelopersRate}>
                      <SelectTrigger className="h-9 text-sm bg-white">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {umDevRateChoices.map((r) => (
                          <SelectItem key={r} value={r}>
                            {r}%
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs font-medium text-gray-700">UM EWT (%)</Label>
                    <Select value={umEwtRate} onValueChange={setUmEwtRate}>
                      <SelectTrigger className="h-9 text-sm bg-white">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {!EWT_RATE_OPTIONS.includes(umEwtRate) && (
                          <SelectItem value={umEwtRate}>{umEwtRate}%</SelectItem>
                        )}
                        {EWT_RATE_OPTIONS.map((r) => (
                          <SelectItem key={r} value={r}>
                            {r}%
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
                  <div className="rounded bg-slate-50 border px-2.5 py-1.5">
                    <span className="text-gray-500 block">UM Amount</span>
                    <span className="font-semibold text-gray-900">{formatPeso(calc.um_amount)}</span>
                  </div>
                  <div className="rounded bg-slate-50 border px-2.5 py-1.5">
                    <span className="text-gray-500 block">UM VAT</span>
                    <span className="font-semibold text-gray-900">{formatPeso(calc.um_vat)}</span>
                  </div>
                  <div className="rounded bg-slate-50 border px-2.5 py-1.5">
                    <span className="text-gray-500 block">UM EWT</span>
                    <span className="font-semibold text-gray-900">{formatPeso(calc.um_ewt)}</span>
                  </div>
                  <div className="rounded bg-orange-50 border border-orange-200 px-2.5 py-1.5">
                    <span className="text-orange-700 block">UM Net Comm</span>
                    <span className="font-bold text-orange-700">{formatPeso(calc.um_net_comm)}</span>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Section 4: Team Leader (TL) — Collapsible */}
          <div className="rounded-lg border border-gray-200 overflow-hidden">
            <button
              type="button"
              onClick={() => setShowTl((v) => !v)}
              className="w-full flex items-center justify-between px-4 py-2.5 bg-amber-50/40 hover:bg-amber-50/70 transition-colors"
            >
              <span className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-amber-900">
                <ShieldCheck className="h-3.5 w-3.5" />
                4. Team Leader (TL) Override
                {showTl && tlName && (
                  <Badge variant="outline" className="normal-case font-medium text-amber-900 bg-white">
                    {tlName} · {formatPeso(calc.tl_net_comm)}
                  </Badge>
                )}
              </span>
              <span className="text-xs text-amber-800 flex items-center gap-1">
                {showTl ? "Hide" : "Add / Edit TL"}
                {showTl ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
              </span>
            </button>

            {showTl && (
              <div className="p-4 space-y-3 border-t border-amber-100 bg-white">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <Label className="text-xs font-medium text-gray-700">TL Name</Label>
                    <Input
                      value={tlName}
                      onChange={(e) => setTlName(e.target.value)}
                      placeholder="Team Leader name"
                      className="h-9 text-sm"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs font-medium text-gray-700">TL BDO Account #</Label>
                    <Input
                      value={tlBdoAccount}
                      onChange={(e) => setTlBdoAccount(e.target.value)}
                      placeholder="Optional BDO account"
                      className="h-9 text-sm"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                  <div className="space-y-1 col-span-2 sm:col-span-1">
                    <Label className="text-xs font-medium text-gray-700">TL Calc Type</Label>
                    <Select value={tlCalculationType} onValueChange={handleTlCalcTypeChange}>
                      <SelectTrigger className="h-9 text-sm bg-white">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {CALCULATION_TYPES.map((c) => (
                          <SelectItem key={c.value} value={c.value}>
                            {c.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs font-medium text-gray-700">TL Rate (%)</Label>
                    <Select value={tlRate} onValueChange={setTlRate}>
                      <SelectTrigger className="h-9 text-sm bg-white">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {tlRateChoices.map((r) => (
                          <SelectItem key={r} value={r}>
                            {r}%
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs font-medium text-gray-700">Dev Rate (%)</Label>
                    <Select value={tlDevelopersRate} onValueChange={setTlDevelopersRate}>
                      <SelectTrigger className="h-9 text-sm bg-white">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {tlDevRateChoices.map((r) => (
                          <SelectItem key={r} value={r}>
                            {r}%
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs font-medium text-gray-700">TL EWT (%)</Label>
                    <Select value={tlEwtRate} onValueChange={setTlEwtRate}>
                      <SelectTrigger className="h-9 text-sm bg-white">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {!EWT_RATE_OPTIONS.includes(tlEwtRate) && (
                          <SelectItem value={tlEwtRate}>{tlEwtRate}%</SelectItem>
                        )}
                        {EWT_RATE_OPTIONS.map((r) => (
                          <SelectItem key={r} value={r}>
                            {r}%
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
                  <div className="rounded bg-slate-50 border px-2.5 py-1.5">
                    <span className="text-gray-500 block">TL Amount</span>
                    <span className="font-semibold text-gray-900">{formatPeso(calc.tl_amount)}</span>
                  </div>
                  <div className="rounded bg-slate-50 border px-2.5 py-1.5">
                    <span className="text-gray-500 block">TL VAT</span>
                    <span className="font-semibold text-gray-900">{formatPeso(calc.tl_vat)}</span>
                  </div>
                  <div className="rounded bg-slate-50 border px-2.5 py-1.5">
                    <span className="text-gray-500 block">TL EWT</span>
                    <span className="font-semibold text-gray-900">{formatPeso(calc.tl_ewt)}</span>
                  </div>
                  <div className="rounded bg-amber-50 border border-amber-200 px-2.5 py-1.5">
                    <span className="text-amber-800 block">TL Net Comm</span>
                    <span className="font-bold text-amber-800">{formatPeso(calc.tl_net_comm)}</span>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Section 5: Remarks */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label className="text-xs font-medium text-gray-700">Remarks (Secretary)</Label>
              <Textarea
                rows={2}
                value={secretaryRemarks}
                onChange={(e) => setSecretaryRemarks(e.target.value)}
                placeholder="Optional secretary remarks..."
                className="text-sm resize-none"
              />
            </div>
            <div className="space-y-1">
              <Label className="text-xs font-medium text-gray-700">Remarks (Accounting)</Label>
              <Textarea
                rows={2}
                value={accountingRemarks}
                onChange={(e) => setAccountingRemarks(e.target.value)}
                placeholder="Optional accounting remarks..."
                className="text-sm resize-none"
              />
            </div>
          </div>

          {/* Section 6: Categorized Attachments */}
          <div className="rounded-lg border border-blue-200 bg-blue-50/30 p-4 space-y-3">
            <div className="flex items-center justify-between">
              <div className="text-xs font-semibold text-[#001f3f] flex items-center gap-1.5">
                <Paperclip className="h-4 w-4 text-[#3c8dbc]" />
                Agent Attachments ({existingAttachments.length + queuedFiles.length})
              </div>
              <span className="text-[11px] text-gray-500">Pick, drag-drop, or paste (Ctrl+V)</span>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
              {COMMISSION_ATTACHMENT_CATEGORIES.map((cat) => (
                <button
                  key={cat.value}
                  type="button"
                  onClick={() => setUploadCategory(cat.value)}
                  className={`px-2.5 py-1.5 rounded-md border text-[11px] font-medium text-left transition-colors ${
                    uploadCategory === cat.value
                      ? "bg-blue-600 text-white border-blue-600 shadow-sm"
                      : "bg-white text-gray-700 border-gray-200 hover:bg-gray-50"
                  }`}
                >
                  {cat.label}
                </button>
              ))}
            </div>

            <label
              onDragOver={(e) => {
                e.preventDefault()
                e.stopPropagation()
              }}
              onDrop={(e) => {
                e.preventDefault()
                e.stopPropagation()
                handleQueueFiles(Array.from(e.dataTransfer.files))
              }}
              className="flex flex-col items-center justify-center border-2 border-dashed border-blue-300 rounded-lg py-4 px-3 bg-white/80 hover:bg-blue-50/60 cursor-pointer transition-colors"
            >
              <Upload className="h-5 w-5 text-blue-500 mb-1" />
              <span className="text-xs font-medium text-[#001f3f]">
                Click to select files or drag and drop here
              </span>
              <span className="text-[11px] text-gray-500 mt-0.5">
                Images, PDF, Excel (.xlsx/.xls), or CSV
              </span>
              <input
                type="file"
                multiple
                accept={ATTACHMENT_ACCEPT}
                className="hidden"
                onChange={(e) => {
                  if (e.target.files) handleQueueFiles(Array.from(e.target.files))
                  e.target.value = ""
                }}
              />
            </label>

            {attachmentError && (
              <div className="text-xs text-red-600 bg-red-50 border border-red-200 rounded px-2.5 py-1.5">
                {attachmentError}
              </div>
            )}

            {queuedFiles.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-[11px] font-semibold text-blue-700">
                  Queued to upload on Save ({queuedFiles.length}):
                </div>
                {queuedFiles.map((item, idx) => (
                  <div
                    key={`${item.file.name}-${idx}`}
                    className="flex items-center justify-between gap-2 bg-white border border-blue-200 rounded px-2.5 py-1.5 text-xs"
                  >
                    <span className="truncate font-medium text-gray-800 flex-1">{item.file.name}</span>
                    <select
                      value={item.category}
                      onChange={(e) =>
                        setQueuedFiles((prev) =>
                          prev.map((f, i) => (i === idx ? { ...f, category: e.target.value } : f))
                        )
                      }
                      className="border border-gray-300 rounded px-1.5 py-0.5 text-[11px] bg-white"
                    >
                      {COMMISSION_ATTACHMENT_CATEGORIES.map((c) => (
                        <option key={c.value} value={c.value}>
                          {c.label}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      onClick={() => setQueuedFiles((prev) => prev.filter((_, i) => i !== idx))}
                      className="text-gray-400 hover:text-red-600"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}

            {existingAttachments.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-[11px] font-semibold text-gray-600">
                  Uploaded ({existingAttachments.length}):
                </div>
                {existingAttachments.map((file, idx) => (
                  <div
                    key={`${file.url}-${idx}`}
                    className="flex items-center justify-between gap-2 bg-white border border-gray-200 rounded px-2.5 py-1.5 text-xs"
                  >
                    <div className="flex items-center gap-2 min-w-0 flex-1">
                      <span
                        className={`inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold border shrink-0 ${getCategoryBadgeClass(
                          file.category
                        )}`}
                      >
                        {file.categoryLabel || getCommissionAttachmentCategoryLabel(file.category)}
                      </span>
                      <span className="truncate text-[#001f3f]" title={file.name}>
                        {file.name}
                      </span>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => window.open(file.url, "_blank")}
                        className="text-blue-600 hover:text-blue-800 p-0.5"
                        title="Open file"
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => handleRemoveExistingAttachment(idx)}
                        className="text-red-500 hover:text-red-700 p-0.5"
                        title="Remove file"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Footer */}
        <DialogFooter className="px-6 py-4 border-t border-gray-200 bg-slate-50/70 flex flex-row items-center justify-between gap-2">
          <div>
            {mode === "edit" && agent?.uuid && (
              confirmDelete ? (
                <div className="flex items-center gap-2">
                  <span className="text-xs text-red-600 font-medium">Remove this agent?</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="destructive"
                    onClick={handleDelete}
                    disabled={isDeleting}
                    className="h-8 text-xs"
                  >
                    {isDeleting ? <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" /> : null}
                    Confirm
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => setConfirmDelete(false)}
                    className="h-8 text-xs"
                  >
                    Cancel
                  </Button>
                </div>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => setConfirmDelete(true)}
                  className="text-red-600 hover:text-red-700 hover:bg-red-50 h-8"
                >
                  <Trash2 className="h-4 w-4 mr-1.5" />
                  Delete
                </Button>
              )
            )}
          </div>

          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" onClick={onClose} disabled={isSaving}>
              Cancel
            </Button>
            <Button
              type="button"
              onClick={handleSave}
              disabled={isSaving}
              className="bg-[#001f3f] hover:bg-[#003366] text-white"
            >
              {isSaving ? (
                <Loader2 className="h-4 w-4 animate-spin mr-2" />
              ) : mode === "add" ? (
                <UserPlus className="h-4 w-4 mr-2" />
              ) : (
                <Save className="h-4 w-4 mr-2" />
              )}
              {mode === "add" ? "Add Agent" : "Save Changes"}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
