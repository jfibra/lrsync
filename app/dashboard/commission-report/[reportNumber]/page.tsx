"use client"

import * as XLSX from "xlsx";
import { format } from "date-fns";
import { useState, useEffect, useMemo } from "react"
import { useParams, useRouter } from "next/navigation"
import { supabase } from "@/lib/supabase/client"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { SortableTableHead, sortData } from "@/components/ui/sortable-header"
import { ArrowLeft, User, Calendar, Hash, FileText, PhilippinePeso, Users, Building2, MapPin, Plus, Pencil, Paperclip, FolderOpen } from "lucide-react"
import { Skeleton } from "@/components/ui/skeleton"
import { CommissionReportAgentModal } from "@/components/commission-report-agent-modal"
import {
  AgentAttachmentsModal,
  OverallCommissionAttachmentsModal,
  parseCommissionAttachments,
  type CommissionAttachmentItem,
  type AgentAttachmentEntry,
} from "@/components/commission-attachments-modals"
import { logNotification } from "@/utils/logNotification"; // Adjust path as needed

interface CommissionReport {
  uuid: string
  report_number: number
  sales_uuids: string[]
  created_by: string
  created_at: string
  updated_at: string
  remarks: string | null
  status: string
  history: any[]
  secretary_pot: any
  accounting_pot: any
  user_profiles: {
    full_name: string
    assigned_area: string
  }
}

interface AgentBreakdown {
  uuid: string
  commission_report_number: number
  agent_name: string
  developer: string
  client: string
  comm: number
  agents_rate: number
  calculationType: string
  agent_net_comm: number
  status: string
  secretary_remarks: string
  accounting_remarks: string

  // Additional fields for full Excel export:
  reservation_date?: string
  type?: string
  bdo_account?: string
  net_of_vat?: number
  agent?: number
  vat?: number
  ewt?: number
  net_comm?: number
  um_name?: string
  um_bdo_account?: string
  umCalculationType: string
  um_rate?: number
  um_amount?: number
  um_vat?: number
  um_ewt?: number
  um_net_comm?: number
  tl_name?: string
  tlCalculationType: string
  tl_bdo_account?: string
  tl_rate?: number
  tl_amount?: number
  tl_vat?: number
  tl_ewt?: number
  tl_net_comm?: number
  remarks?: string
  invoice_number?: string
  attachments?: any
}

interface SalesData {
  id: string
  tin: string
  name: string
  tax_month: string
  type: string
  substreet_street_brgy: string
  district_city_zip: string
  gross_taxable: number
  invoice_number: string
  tax_type: string
  pickup_date: string
  total_actual_amount: number
  sale_type: string
  is_complete: boolean
  remarks: string
  user_full_name: string
  user_uuid?: string | null
  created_at: string
}

export default function CommissionReportViewer() {
  const params = useParams()
  const router = useRouter()
  const reportNumber = params.reportNumber as string

  const [report, setReport] = useState<CommissionReport | null>(null)
  const [agentBreakdown, setAgentBreakdown] = useState<AgentBreakdown[]>([])
  const [salesData, setSalesData] = useState<SalesData[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [attachmentsModalOpen, setAttachmentsModalOpen] = useState(false);
  const [selectedAgentForAttachments, setSelectedAgentForAttachments] = useState<{
    uuid: string
    agent_name: string
    developer?: string
    client?: string
    attachments?: any
    recipientRole: "agent" | "um" | "tl"
  } | null>(null);
  const [agentAttachmentsModalOpen, setAgentAttachmentsModalOpen] = useState(false);

  const [selectedAgent, setSelectedAgent] = useState<any>(null);
  const [agentModalOpen, setAgentModalOpen] = useState(false);
  const [agentModalMode, setAgentModalMode] = useState<"add" | "edit">("edit");

  const [profile, setProfile] = useState<any>(null);

  const canManageAgents = ["super_admin", "admin", "secretary"].includes(
    String(profile?.role || "").toLowerCase()
  );

  const canManageAgentAttachments = ["super_admin", "admin", "secretary", "accounting"].includes(
    String(profile?.role || "").toLowerCase()
  );

  const allAgentAttachments: AgentAttachmentEntry[] = useMemo(() => {
    const entries: AgentAttachmentEntry[] = []
    for (const agent of agentBreakdown) {
      const files = parseCommissionAttachments(agent.attachments)
      for (const file of files) {
        entries.push({
          ...file,
          agent_uuid: agent.uuid,
          agent_name: agent.agent_name || "Unknown Agent",
          client: agent.client || undefined,
          developer: agent.developer || undefined,
        })
      }
    }
    return entries
  }, [agentBreakdown])

  const overallAttachmentsCount = useMemo(() => {
    const accCount = parseCommissionAttachments(report?.accounting_pot).length
    const secCount = parseCommissionAttachments(report?.secretary_pot).length
    return accCount + secCount + allAgentAttachments.length
  }, [report?.accounting_pot, report?.secretary_pot, allAgentAttachments])

  const handleOpenAgentAttachments = (
    agent: AgentBreakdown,
    recipientRole: "agent" | "um" | "tl" = "agent",
    displayName?: string
  ) => {
    setSelectedAgentForAttachments({
      uuid: agent.uuid,
      agent_name: displayName || agent.agent_name,
      developer: agent.developer,
      client: agent.client,
      attachments: agent.attachments,
      recipientRole,
    })
    setAgentAttachmentsModalOpen(true)
  }

  const handleAgentAttachmentsUpdated = (agentUuid: string, updatedList: CommissionAttachmentItem[]) => {
    setAgentBreakdown((prev) =>
      prev.map((a) => (a.uuid === agentUuid ? { ...a, attachments: updatedList } : a))
    )
    setSelectedAgentForAttachments((prev) =>
      prev && prev.uuid === agentUuid ? { ...prev, attachments: updatedList } : prev
    )
  }

  const handleAddAgentClick = () => {
    if (!canManageAgents) return;
    setSelectedAgent(null);
    setAgentModalMode("add");
    setAgentModalOpen(true);
  };

  const handleAgentRowClick = (agent: any) => {
    if (!canManageAgents) return;
    setSelectedAgent(agent);
    setAgentModalMode("edit");
    setAgentModalOpen(true);
  };

  const handleAgentModalClose = () => {
    setAgentModalOpen(false);
    setSelectedAgent(null);
  };

  const handleAgentSaved = (savedRow: any, mode: "add" | "edit") => {
    if (mode === "add") {
      setAgentBreakdown((prev) => [...prev, savedRow]);
    } else {
      setAgentBreakdown((prev) =>
        prev.map((a) => (a.uuid === savedRow.uuid ? { ...a, ...savedRow } : a))
      );
    }
    setReport((prev) => (prev ? { ...prev, updated_at: new Date().toISOString() } : prev));
    setAgentModalOpen(false);
    setSelectedAgent(null);
  };

  const handleAgentDeleted = (deletedUuid: string) => {
    setAgentBreakdown((prev) => prev.filter((a) => a.uuid !== deletedUuid));
    setReport((prev) => (prev ? { ...prev, updated_at: new Date().toISOString() } : prev));
    setAgentModalOpen(false);
    setSelectedAgent(null);
  };

  const [authUserId, setAuthUserId] = useState<string | null>(null)

  const [agentSortField, setAgentSortField] = useState("agent_name")
  const [agentSortDirection, setAgentSortDirection] = useState<"asc" | "desc">("asc")

  const handleAgentSort = (field: string) => {
    if (agentSortField === field) {
      setAgentSortDirection(agentSortDirection === "asc" ? "desc" : "asc")
    } else {
      setAgentSortField(field)
      setAgentSortDirection("asc")
    }
  }

  const [salesSortField, setSalesSortField] = useState("tax_month")
  const [salesSortDirection, setSalesSortDirection] = useState<"asc" | "desc">("desc")

  const handleSalesSort = (field: string) => {
    if (salesSortField === field) {
      setSalesSortDirection(salesSortDirection === "asc" ? "desc" : "asc")
    } else {
      setSalesSortField(field)
      setSalesSortDirection("asc")
    }
  }

  const sortedAgentBreakdown = useMemo(() => {
    return sortData(agentBreakdown, agentSortField, agentSortDirection)
  }, [agentBreakdown, agentSortField, agentSortDirection])

  const expandedBreakdownRows = useMemo(() => {
    const rows: Array<{
      rowKey: string
      role: "agent" | "um" | "tl"
      agent: AgentBreakdown
      displayName: string
      parentAgentName?: string
      commAmount: number
      rate: number
      netComm: number
      hasShareSiblings: boolean
    }> = []

    for (const agent of sortedAgentBreakdown) {
      const hasUm = Boolean(
        (agent.um_name && agent.um_name.trim() !== "") ||
          Number(agent.um_net_comm) > 0 ||
          Number(agent.um_amount) > 0
      )
      const hasTl = Boolean(
        (agent.tl_name && agent.tl_name.trim() !== "") ||
          Number(agent.tl_net_comm) > 0 ||
          Number(agent.tl_amount) > 0
      )

      rows.push({
        rowKey: `${agent.uuid}-agent`,
        role: "agent",
        agent,
        displayName: agent.agent_name,
        commAmount: Number(agent.comm) || 0,
        rate: Number(agent.agents_rate) || 0,
        netComm: Number(agent.agent_net_comm) || 0,
        hasShareSiblings: hasUm || hasTl,
      })

      if (hasUm) {
        rows.push({
          rowKey: `${agent.uuid}-um`,
          role: "um",
          agent,
          displayName: agent.um_name?.trim() || "Unit Manager",
          parentAgentName: agent.agent_name,
          commAmount: Number(agent.um_amount) || Number(agent.comm) || 0,
          rate: Number(agent.um_rate) || 0,
          netComm: Number(agent.um_net_comm) || 0,
          hasShareSiblings: true,
        })
      }

      if (hasTl) {
        rows.push({
          rowKey: `${agent.uuid}-tl`,
          role: "tl",
          agent,
          displayName: agent.tl_name?.trim() || "Team Leader",
          parentAgentName: agent.agent_name,
          commAmount: Number(agent.tl_amount) || Number(agent.comm) || 0,
          rate: Number(agent.tl_rate) || 0,
          netComm: Number(agent.tl_net_comm) || 0,
          hasShareSiblings: true,
        })
      }
    }

    return rows
  }, [sortedAgentBreakdown])

  const sortedSalesData = useMemo(() => {
    return sortData(salesData, salesSortField, salesSortDirection)
  }, [salesData, salesSortField, salesSortDirection])

  useEffect(() => {
    const getUser = async () => {
      const { data: { user } } = await supabase.auth.getUser()
      setAuthUserId(user?.id || null)
    }
    getUser()
  }, [supabase])

  useEffect(() => {
    const fetchUserProfiles = async () => {
      if (!salesData.length) return;
      const userUuids = Array.from(new Set(salesData.map(sale => sale.user_uuid).filter(Boolean)));
      if (userUuids.length === 0) return;
      const { data, error } = await supabase
        .from("user_profiles")
        .select("auth_user_id, full_name")
        .in("auth_user_id", userUuids);
      if (!error && data) {
        const profiles: { [key: string]: string } = {};
        data.forEach((profile: any) => {
          profiles[profile.auth_user_id] = profile.full_name;
        });
        setUserProfiles(profiles);
      }
    };
    fetchUserProfiles();
  }, [salesData]);

  useEffect(() => {
    console.log("reportNumber:", reportNumber);
    if (reportNumber) {
      fetchReportData()
    }
  }, [reportNumber])

  useEffect(() => {
    const getUserProfile = async () => {
      if (!authUserId) return;
      const { data, error } = await supabase
        .from("user_profiles")
        .select("*")
        .eq("auth_user_id", authUserId)
        .single();
      if (!error && data) setProfile({ ...data, id: authUserId });
    };
    getUserProfile();
  }, [authUserId, supabase]);

  useEffect(() => {
    if (profile && report?.report_number) {
      logNotification(supabase, {
        action: "commission_report_viewed",
        description: `Commission report #${report.report_number} viewed by ${profile.full_name || profile.id}`,
        ip_address: null,
        location: null,
        meta: JSON.stringify({
          report_number: report.report_number,
          viewed_by: {
            user_id: profile.id,
            user_name: profile.full_name || profile.id,
            user_email: profile.email,
          },
        }),
        user_agent: typeof window !== "undefined" ? window.navigator.userAgent : "server",
        user_email: profile.email,
        user_name: profile.full_name || profile.id,
        user_uuid: profile.id,
      });
    }
  }, [profile, report, supabase]);

  const [userProfiles, setUserProfiles] = useState<{ [key: string]: string }>({})

  // Helper functions (copy from modal)
  function formatTaxMonth(taxMonth: string) {
    if (!taxMonth) return "N/A";
    const date = new Date(taxMonth);
    return date.toLocaleString("en-US", { month: "short", year: "numeric" });
  }
  function formatTin(tin: string) {
    if (!tin) return "N/A";
    return tin.replace(/\D/g, "").replace(/(\d{3})(?=\d)/g, "$1-");
  }
  function formatCurrency(amount: number | null | undefined) {
    if (amount === null || amount === undefined || isNaN(amount)) {
      return "₱0.00";
    }
    return new Intl.NumberFormat("en-PH", {
      style: "currency",
      currency: "PHP",
    }).format(amount);
  }
  function formatPercentage(rate: number) {
    return `${Number(rate).toFixed(2)}%`;
  }

  const safeFormatExcelDate = (raw?: string | null, fallback = "") => {
    if (!raw) return fallback
    const trimmed = String(raw).trim()
    if (!trimmed || trimmed.toLowerCase() === "n/a") return fallback
    const parsed = new Date(trimmed)
    if (Number.isNaN(parsed.getTime())) return trimmed
    return format(parsed, "MMM dd, yyyy")
  }

  const normalizeInvoiceKey = (inv?: string | null) => {
    const s = String(inv ?? "").trim().toLowerCase()
    if (!s || s === "n/a" || s === "no invoice" || s === "null" || s === "undefined") return ""
    return s
  }

  const handleExportToExcel = () => {
    try {
      const workbook = XLSX.utils.book_new();
      const worksheetData: any[][] = [];

      // Title
      worksheetData.push([
        `Commission Report #${report.report_number} - ${report.user_profiles?.full_name || "User"} - ${format(new Date(), "yyyy-MM-dd HH-mm")}`,
      ]);
      worksheetData.push([]);

      // Report Info Section
      worksheetData.push(["Report Number:", report.report_number]);
      worksheetData.push(["Created By:", report.user_profiles?.full_name || ""]);
      worksheetData.push(["Area:", report.user_profiles?.assigned_area || ""]);
      worksheetData.push(["Status:", report.status]);
      worksheetData.push(["Created At:", safeFormatExcelDate(report.created_at)]);
      worksheetData.push([]);

      const matchedAgentUuids = new Set<string>();

      const pushBreakdownRows = (rows: any[]) => {
        rows.forEach((agent) => {
          const agentAmount = Number(agent.agent_amount ?? agent.agent) || 0
          const agentVat = Number(agent.agent_vat ?? agent.vat) || 0
          const agentEwt = Number(agent.agent_ewt ?? agent.ewt) || 0
          const agentNetComm = Number(agent.agent_net_comm ?? agent.net_comm) || 0
          const umAmount = Number(agent.um_amount) || 0
          const umVat = Number(agent.um_vat) || 0
          const umEwt = Number(agent.um_ewt) || 0
          const umNetComm = Number(agent.um_net_comm) || 0
          const tlAmount = Number(agent.tl_amount) || 0
          const tlVat = Number(agent.tl_vat) || 0
          const tlEwt = Number(agent.tl_ewt) || 0
          const tlNetComm = Number(agent.tl_net_comm) || 0
          const combinedRemarks = [agent.secretary_remarks || agent.remarks, agent.accounting_remarks]
            .filter(Boolean)
            .join(" | ")

          worksheetData.push([
            safeFormatExcelDate(agent.reservation_date),
            agent.developer || "",
            agent.agent_name || "",
            agent.client || "",
            agent.comm_type || agent.type || "COMM",
            agent.bdo_account || "",
            Number(agent.comm) || 0,
            Number(agent.net_of_vat) || 0,
            agent.status || "",
            agent.calculation_type || agent.calculationType || "",
            agent.agents_rate ?? "",
            agentAmount,
            agentVat,
            agentEwt,
            agentNetComm,
            agent.um_name || "",
            agent.um_bdo_account || "",
            agent.um_calculation_type || agent.umCalculationType || "",
            agent.um_rate ?? "",
            umAmount,
            umVat,
            umEwt,
            umNetComm,
            agent.tl_name || "",
            agent.tl_bdo_account || "",
            agent.tl_calculation_type || agent.tlCalculationType || "",
            agent.tl_rate ?? "",
            tlAmount,
            tlVat,
            tlEwt,
            tlNetComm,
            combinedRemarks,
          ]);
        });

        // Totals row aligned 1-to-1 with the 32 header columns
        worksheetData.push([
          "", // 1 RESERVATION DATE
          "", // 2 DEVELOPER
          "", // 3 AGENT NAME
          "Totals:", // 4 CLIENT
          "", // 5 TYPE
          "", // 6 BDO ACCOUNT #
          rows.reduce((sum, r) => sum + (Number(r.comm) || 0), 0), // 7 COMM
          rows.reduce((sum, r) => sum + (Number(r.net_of_vat) || 0), 0), // 8 NET OF VAT
          "", // 9 STATUS
          "", // 10 AGENT CALC TYPE
          "", // 11 AGENT'S RATE
          rows.reduce((sum, r) => sum + (Number(r.agent_amount ?? r.agent) || 0), 0), // 12 AGENT
          rows.reduce((sum, r) => sum + (Number(r.agent_vat ?? r.vat) || 0), 0), // 13 VAT
          rows.reduce((sum, r) => sum + (Number(r.agent_ewt ?? r.ewt) || 0), 0), // 14 EWT
          rows.reduce((sum, r) => sum + (Number(r.agent_net_comm ?? r.net_comm) || 0), 0), // 15 NET COMM
          "", // 16 UM NAME
          "", // 17 UM BDO ACCOUNT #
          "", // 18 UM CALC TYPE
          "", // 19 UM RATE
          rows.reduce((sum, r) => sum + (Number(r.um_amount) || 0), 0), // 20 UM AMOUNT
          rows.reduce((sum, r) => sum + (Number(r.um_vat) || 0), 0), // 21 UM VAT
          rows.reduce((sum, r) => sum + (Number(r.um_ewt) || 0), 0), // 22 UM EWT
          rows.reduce((sum, r) => sum + (Number(r.um_net_comm) || 0), 0), // 23 UM NET COMM
          "", // 24 TL NAME
          "", // 25 TL BDO ACCOUNT #
          "", // 26 TL CALC TYPE
          "", // 27 TL RATE
          rows.reduce((sum, r) => sum + (Number(r.tl_amount) || 0), 0), // 28 TL AMOUNT
          rows.reduce((sum, r) => sum + (Number(r.tl_vat) || 0), 0), // 29 TL VAT
          rows.reduce((sum, r) => sum + (Number(r.tl_ewt) || 0), 0), // 30 TL EWT
          rows.reduce((sum, r) => sum + (Number(r.tl_net_comm) || 0), 0), // 31 TL NET COMM
          "", // 32 REMARKS
        ]);
      };

      const BREAKDOWN_HEADER = [
        "RESERVATION DATE",
        "DEVELOPER",
        "AGENT NAME",
        "CLIENT",
        "TYPE",
        "BDO ACCOUNT #",
        "COMM",
        "NET OF VAT",
        "STATUS",
        "AGENT CALC TYPE",
        "AGENT'S RATE",
        "AGENT",
        "VAT",
        "EWT",
        "NET COMM",
        "UM NAME",
        "UM BDO ACCOUNT #",
        "UM CALC TYPE",
        "UM RATE",
        "UM AMOUNT",
        "UM VAT",
        "UM EWT",
        "UM NET COMM",
        "TL NAME",
        "TL BDO ACCOUNT #",
        "TL CALC TYPE",
        "TL RATE",
        "TL AMOUNT",
        "TL VAT",
        "TL EWT",
        "TL NET COMM",
        "REMARKS",
      ];

      // Loop through each sale
      salesData.forEach((sale) => {
        worksheetData.push([`Sale Record Details - Invoice # ${sale.invoice_number || "N/A"}`]);
        worksheetData.push([
          "Tax Month:",
          formatTaxMonth(sale.tax_month),
          "",
          "",
          "Tax Type:",
          sale.tax_type?.toUpperCase(),
          "",
          "",
          "Total Actual Amount:",
          formatCurrency(Number(sale.total_actual_amount) || 0),
        ]);
        worksheetData.push([
          "TIN:",
          formatTin(sale.tin),
          "",
          "",
          "Sale Type:",
          sale.sale_type?.toUpperCase() || "INVOICE",
          "",
          "",
          "Invoice #:",
          sale.invoice_number || "N/A",
        ]);
        worksheetData.push([
          "Name:",
          sale.name,
          "",
          "",
          "Gross Taxable:",
          formatCurrency(Number(sale.gross_taxable) || 0),
          "",
          "",
          "Pickup Date:",
          safeFormatExcelDate(sale.pickup_date, "N/A"),
        ]);
        worksheetData.push(["Area:", report.user_profiles?.assigned_area || "N/A"]);
        worksheetData.push([]);

        // Agent Breakdown Table Header
        worksheetData.push(BREAKDOWN_HEADER);

        const saleInvNorm = normalizeInvoiceKey(sale.invoice_number);

        // Match by sales_uuid first, then normalized invoice_number, or fallback when there is a single sale
        const saleAgents = agentBreakdown.filter((agent: any) => {
          if (String(agent.commission_report_number) !== String(report.report_number)) {
            return false;
          }
          if (agent.sales_uuid && String(agent.sales_uuid) === String(sale.id)) {
            return true;
          }
          const agentInvNorm = normalizeInvoiceKey(agent.invoice_number);
          if (saleInvNorm && agentInvNorm && saleInvNorm === agentInvNorm) {
            return true;
          }
          if (!saleInvNorm && !agentInvNorm) {
            // Both have no invoice number — match by developer name or single sale
            if (salesData.length === 1) return true;
            if (
              agent.developer &&
              sale.name &&
              String(agent.developer).trim().toLowerCase() === String(sale.name).trim().toLowerCase()
            ) {
              return true;
            }
          }
          return false;
        });

        saleAgents.forEach((a: any) => {
          if (a.uuid) matchedAgentUuids.add(String(a.uuid));
        });

        if (saleAgents.length > 0) {
          pushBreakdownRows(saleAgents);
        } else {
          worksheetData.push(["No commission records added yet."]);
        }

        worksheetData.push([]);
        worksheetData.push([]);
      });

      // Include any remaining unmatched breakdown rows (e.g. standalone unencoded sales) so nothing is ever lost
      const unmatchedAgents = agentBreakdown.filter(
        (agent: any) => !agent.uuid || !matchedAgentUuids.has(String(agent.uuid))
      );
      if (unmatchedAgents.length > 0) {
        worksheetData.push(["Additional / Unencoded Commission Breakdown"]);
        worksheetData.push(BREAKDOWN_HEADER);
        pushBreakdownRows(unmatchedAgents);
        worksheetData.push([]);
      }

      // Create worksheet from data
      const worksheet = XLSX.utils.aoa_to_sheet(worksheetData);

      // Set column widths for readability (optional)
      worksheet["!cols"] = [
        { wch: 18 }, // RESERVATION DATE
        { wch: 15 }, // DEVELOPER
        { wch: 20 }, // AGENT NAME
        { wch: 20 }, // CLIENT
        { wch: 10 }, // TYPE
        { wch: 18 }, // BDO ACCOUNT #
        { wch: 15 }, // COMM
        { wch: 15 }, // NET OF VAT
        { wch: 12 }, // STATUS
        { wch: 15 }, // AGENT'S RATE
        { wch: 15 }, // AGENT
        { wch: 15 }, // VAT
        { wch: 15 }, // EWT
        { wch: 15 }, // NET COMM
        { wch: 15 }, // UM NAME
        { wch: 18 }, // UM BDO ACCOUNT #
        { wch: 12 }, // UM RATE
        { wch: 15 }, // UM AMOUNT
        { wch: 15 }, // UM VAT
        { wch: 15 }, // UM EWT
        { wch: 15 }, // UM NET COMM
        { wch: 15 }, // TL NAME
        { wch: 18 }, // TL BDO ACCOUNT #
        { wch: 12 }, // TL RATE
        { wch: 15 }, // TL AMOUNT
        { wch: 15 }, // TL VAT
        { wch: 15 }, // TL EWT
        { wch: 15 }, // TL NET COMM
        { wch: 20 }, // REMARKS
      ];

      XLSX.utils.book_append_sheet(workbook, worksheet, "Commission Report");
      const fileName = `Commission Report #${report.report_number} - ${report.user_profiles?.full_name || "User"} - ${format(new Date(), "yyyy-MM-dd HH-mm")}.xlsx`;
      XLSX.writeFile(workbook, fileName);

      // Log notification for Excel export
      if (profile?.id && report?.report_number) {
        logNotification(supabase, {
          action: "commission_report_excel_generated",
          description: `Commission report #${report.report_number} Excel generated by ${profile.full_name || profile.id}`,
          ip_address: null,
          location: null,
          meta: JSON.stringify({
            report_uuid: report.uuid,
            report_number: report.report_number,
            generated_by: {
              user_id: profile.id,
              user_name: profile.full_name || profile.id,
              user_email: profile.email,
            },
          }),
          user_agent: typeof window !== "undefined" ? window.navigator.userAgent : "server",
          user_email: profile.email,
          user_name: profile.full_name || profile.id,
          user_uuid: profile.id,
        });
      }
    } catch (error) {
      console.error("Error generating Excel:", error);
      alert("Failed to generate Excel report. Please try again.");
    }
  };

  const fetchReportData = async () => {
    try {
      setLoading(true)
      setError(null)
      console.log("Fetching report data for", reportNumber);

      // Fetch commission report
      const { data: rawReportData, error: reportError } = await supabase
        .from("commission_report")
        .select("*")
        .eq("report_number", reportNumber)
        .single()

      if (reportError || !rawReportData) throw reportError || new Error("Report not found")

      let reportData = { ...rawReportData, user_profiles: { full_name: "Unknown User", assigned_area: "Unknown" } }
      if (rawReportData.created_by) {
        const { data: pData } = await supabase
          .from("user_profiles")
          .select("full_name, assigned_area")
          .or(`id.eq.${rawReportData.created_by},auth_user_id.eq.${rawReportData.created_by}`)
          .maybeSingle()

        if (pData) {
          reportData.user_profiles = pData
        }
      }

      setReport(reportData)
      console.log("Report data:", reportData);

      // Fetch agent breakdown
      const { data: agentData, error: agentError } = await supabase
        .from("commission_agent_breakdown")
        .select("*")
        .eq("commission_report_number", reportNumber)

      if (agentError) throw agentError
      setAgentBreakdown(agentData || [])

      console.log("Report data:", reportData);
      console.log("Agent breakdown:", agentData);
      console.log("Sales data:", salesData);

      // Fetch sales data
      if (reportData?.sales_uuids && reportData.sales_uuids.length > 0) {
        const { data: salesData, error: salesError } = await supabase
          .from("sales")
          .select(`
            id,
            tin,
            name,
            tax_month,
            type,
            substreet_street_brgy,
            district_city_zip,
            gross_taxable,
            invoice_number,
            tax_type,
            pickup_date,
            total_actual_amount,
            sale_type,
            is_complete,
            remarks,
            user_full_name,
            user_uuid,  
            created_at
          `)
          .in("id", reportData.sales_uuids)
          .order("created_at", { ascending: false })

        if (salesError) throw salesError
        setSalesData(salesData || [])
      } else {
        setSalesData([]) // <-- ADD THIS LINE
      }
    } catch (err: any) {
      console.error("Error fetching report data:", err)
      setError(err.message || "Failed to fetch report data")
    } finally {
      setLoading(false)
    }
  }

  if (loading) {
    return (
      <div className="min-h-screen bg-white">
        <div className="container mx-auto p-6 space-y-6">
          <div className="flex items-center gap-4">
            <Skeleton className="h-10 w-10" />
            <Skeleton className="h-8 w-64" />
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
            <Skeleton className="h-32" />
            <Skeleton className="h-32" />
            <Skeleton className="h-32" />
          </div>
          <Skeleton className="h-96" />
        </div>
      </div>
    )
  }

  if (error || !report) {
    return (
      <div className="min-h-screen bg-white">
        <div className="container mx-auto p-6">
          <div className="flex items-center gap-4 mb-6">
            <Button
              variant="outline"
              onClick={() => router.back()}
              className="border-[#3c8dbc] text-[#3c8dbc] hover:bg-[#3c8dbc] hover:text-white"
            >
              <ArrowLeft className="h-4 w-4 mr-2" />
              Back
            </Button>
          </div>
          <Card className="bg-white border-gray-200">
            <CardContent className="p-6 text-center">
              <p className="text-red-600">{error || "Commission report not found"}</p>
            </CardContent>
          </Card>
        </div>
      </div>
    )
  }

  const totalCommission = agentBreakdown.reduce((sum, agent) => sum + (Number(agent.comm) || 0), 0)
  const totalNetCommission = agentBreakdown.reduce(
    (sum, agent) =>
      sum +
      (Number(agent.agent_net_comm) || 0) +
      (Number(agent.um_net_comm) || 0) +
      (Number(agent.tl_net_comm) || 0),
    0
  )
  const totalSalesAmount = salesData.reduce((sum, sale) => sum + (Number(sale.total_actual_amount) || 0), 0)

  return (
    <div className="min-h-screen bg-white">
      <div className="container mx-auto p-6 space-y-6">
        {/* Header */}
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
          <div className="flex items-center gap-4">
            <div>
              <h1 className="text-2xl font-bold text-[#001f3f]">
                Commission Report #{report.report_number}
              </h1>
              <p className="text-gray-600">Detailed breakdown and sales information</p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              className="border-[#3c8dbc] text-[#001f3f] bg-white hover:bg-blue-50"
              onClick={() => setAttachmentsModalOpen(true)}
            >
              <FolderOpen className="h-4 w-4 mr-2 text-[#3c8dbc]" />
              Overall Attachments ({overallAttachmentsCount})
            </Button>
            <Button
              variant="outline"
              className="bg-[#001f3f] border-[#001f3f] text-white hover:bg-white hover:text-[#001f3f]"
              onClick={handleExportToExcel}
            >
              Generate Commission Report To Excel
            </Button>
          </div>
        </div>

        {/* Report Summary Cards */}
        <div className="grid grid-cols-1 md:grid-cols-4 gap-6">
          <Card className="bg-white border-gray-200">
            <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
              <CardTitle className="text-sm font-medium text-[#001f3f]">Report Status</CardTitle>
              <FileText className="h-4 w-4 text-[#3c8dbc]" />
            </CardHeader>
            <CardContent>
              <Badge
                className={
                  report.status.toLowerCase() === "active"
                    ? "bg-[#28a745] text-white hover:bg-[#28a745]/90"
                    : report.status.toLowerCase() === "pending"
                      ? "bg-[#ffc107] text-[#001f3f] hover:bg-[#ffc107]/90"
                      : "bg-[#3c8dbc] text-white hover:bg-[#3c8dbc]/90"
                }
              >
                {report.status.toUpperCase()}
              </Badge>
            </CardContent>
          </Card>

          <Card className="bg-white border-gray-200">
            <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
              <CardTitle className="text-sm font-medium text-[#001f3f]">Total Commission</CardTitle>
              <PhilippinePeso className="h-4 w-4 text-[#28a745]" />
            </CardHeader>
            <CardContent>
              <div className="text-2xl font-bold text-[#28a745]">{formatCurrency(totalCommission)}</div>
            </CardContent>
          </Card>

          <Card className="bg-white border-gray-200">
            <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
              <CardTitle className="text-sm font-medium text-[#001f3f]">Net Commission</CardTitle>
              <PhilippinePeso className="h-4 w-4 text-[#01ff70]" />
            </CardHeader>
            <CardContent>
              <div className="text-2xl font-bold text-[#01ff70]">{formatCurrency(totalNetCommission)}</div>
            </CardContent>
          </Card>

          <Card className="bg-white border-gray-200">
            <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
              <CardTitle className="text-sm font-medium text-[#001f3f]">Total Sales</CardTitle>
              <Hash className="h-4 w-4 text-[#ff851b]" />
            </CardHeader>
            <CardContent>
              <div className="text-2xl font-bold text-[#ff851b]">{salesData.length}</div>
              <p className="text-xs text-gray-600">{formatCurrency(totalSalesAmount)}</p>
            </CardContent>
          </Card>
        </div>

        {/* Report Details */}
        <Card className="bg-white border-gray-200">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-[#001f3f]">
              <FileText className="h-5 w-5 text-[#3c8dbc]" />
              Report Information
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="flex items-center gap-2">
                <User className="h-4 w-4 text-[#3c8dbc]" />
                <span className="font-medium text-[#001f3f]">Created By:</span>
                <span className="text-gray-700">{report.user_profiles?.full_name || "Unknown User"}</span>
              </div>
              <div className="flex items-center gap-2">
                <MapPin className="h-4 w-4 text-[#3c8dbc]" />
                <span className="font-medium text-[#001f3f]">Assigned Area:</span>
                <span className="text-gray-700">{report.user_profiles?.assigned_area || "N/A"}</span>
              </div>
              <div className="flex items-center gap-2">
                <Calendar className="h-4 w-4 text-[#3c8dbc]" />
                <span className="font-medium text-[#001f3f]">Created Date:</span>
                <span className="text-gray-700">{new Date(report.created_at).toLocaleDateString()}</span>
              </div>
              <div className="flex items-center gap-2">
                <Calendar className="h-4 w-4 text-[#3c8dbc]" />
                <span className="font-medium text-[#001f3f]">Last Updated:</span>
                <span className="text-gray-700">{new Date(report.updated_at).toLocaleDateString()}</span>
              </div>
            </div>
            {report.remarks && (
              <div>
                <span className="font-medium text-[#001f3f]">Remarks:</span>
                <p className="mt-1 text-gray-700">{report.remarks}</p>
              </div>
            )}
          </CardContent>
        </Card>

        {/* Agent Breakdown */}
        <Card className="bg-white border-gray-200">
          <CardHeader className="flex flex-row items-center justify-between gap-4 space-y-0">
            <CardTitle className="flex items-center gap-2 text-[#001f3f]">
              <Users className="h-5 w-5 text-[#3c8dbc]" />
              Commission Agent Breakdown
            </CardTitle>
            {canManageAgents && (
              <Button
                size="sm"
                onClick={handleAddAgentClick}
                className="bg-[#3c8dbc] hover:bg-[#367fa9] text-white"
              >
                <Plus className="h-4 w-4 mr-1.5" />
                Add Agent
              </Button>
            )}
          </CardHeader>
          <CardContent>
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow className="border-gray-200">
                    <SortableTableHead field="agent_name" currentSort={agentSortField} direction={agentSortDirection} onSort={handleAgentSort} className="text-[#001f3f] font-semibold">Agent</SortableTableHead>
                    <SortableTableHead field="developer" currentSort={agentSortField} direction={agentSortDirection} onSort={handleAgentSort} className="text-[#001f3f] font-semibold">Developer</SortableTableHead>
                    <SortableTableHead field="client" currentSort={agentSortField} direction={agentSortDirection} onSort={handleAgentSort} className="text-[#001f3f] font-semibold">Client</SortableTableHead>
                    <SortableTableHead field="comm" currentSort={agentSortField} direction={agentSortDirection} onSort={handleAgentSort} className="text-[#001f3f] font-semibold">Commission</SortableTableHead>
                    <SortableTableHead field="agents_rate" currentSort={agentSortField} direction={agentSortDirection} onSort={handleAgentSort} className="text-[#001f3f] font-semibold">Agent Rate</SortableTableHead>
                    <SortableTableHead field="agent_net_comm" currentSort={agentSortField} direction={agentSortDirection} onSort={handleAgentSort} className="text-[#001f3f] font-semibold">Net Commission</SortableTableHead>
                    <SortableTableHead field="status" currentSort={agentSortField} direction={agentSortDirection} onSort={handleAgentSort} className="text-[#001f3f] font-semibold">Status</SortableTableHead>
                    <TableHead className="text-[#001f3f] font-semibold">Remarks (Secretary)</TableHead>
                    <TableHead className="text-[#001f3f] font-semibold">Remarks (Accounting)</TableHead>
                    <TableHead className="text-[#001f3f] font-semibold">Attachments</TableHead>
                    {canManageAgents && <TableHead className="text-[#001f3f] font-semibold text-right">Action</TableHead>}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {expandedBreakdownRows.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={canManageAgents ? 11 : 10} className="text-center py-8 text-gray-400">
                        No agent breakdown data found
                      </TableCell>
                    </TableRow>
                  ) : (
                    expandedBreakdownRows.map((row) => {
                      const { agent, role, displayName, parentAgentName, commAmount, rate, netComm, hasShareSiblings } = row
                      const roleFiles = parseCommissionAttachments(agent.attachments).filter(
                        (f) => (f.recipientRole || "agent") === role
                      )
                      return (
                      <TableRow
                        key={row.rowKey}
                        className={
                          role === "um"
                            ? canManageAgents
                              ? "border-gray-100 bg-violet-50/35 cursor-pointer hover:bg-violet-50/80"
                              : "border-gray-100 bg-violet-50/35"
                            : role === "tl"
                              ? canManageAgents
                                ? "border-gray-100 bg-teal-50/35 cursor-pointer hover:bg-teal-50/80"
                                : "border-gray-100 bg-teal-50/35"
                              : canManageAgents
                                ? "border-gray-100 cursor-pointer hover:bg-blue-50"
                                : "border-gray-100"
                        }
                        onClick={() => canManageAgents && handleAgentRowClick(agent)}
                      >
                        <TableCell className="font-medium text-gray-900">
                          <div className="space-y-0.5">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span>{displayName}</span>
                              {role === "um" && (
                                <Badge className="bg-violet-100 text-violet-800 border border-violet-200 hover:bg-violet-100 text-[10px] px-1.5 py-0">
                                  Unit Manager
                                </Badge>
                              )}
                              {role === "tl" && (
                                <Badge className="bg-teal-100 text-teal-800 border border-teal-200 hover:bg-teal-100 text-[10px] px-1.5 py-0">
                                  Team Leader
                                </Badge>
                              )}
                              {role === "agent" && hasShareSiblings && (
                                <Badge className="bg-blue-50 text-blue-700 border border-blue-200 hover:bg-blue-50 text-[10px] px-1.5 py-0">
                                  Agent
                                </Badge>
                              )}
                            </div>
                            {parentAgentName && (
                              <div className="text-[11px] text-gray-500 font-normal">
                                ↳ Share from {parentAgentName}
                              </div>
                            )}
                          </div>
                        </TableCell>
                        <TableCell className="text-gray-700">{agent.developer || "N/A"}</TableCell>
                        <TableCell className="text-gray-700">{agent.client || "N/A"}</TableCell>
                        <TableCell className="text-[#001f3f] font-medium">{formatCurrency(commAmount)}</TableCell>
                        <TableCell className="text-gray-700">{formatPercentage(rate)}</TableCell>
                        <TableCell className="text-[#001f3f] font-medium">
                          {formatCurrency(netComm)}
                        </TableCell>
                        <TableCell className="text-[#001f3f] font-medium">{agent.status}</TableCell>
                        <TableCell className="text-[#001f3f] font-medium">{agent.secretary_remarks}</TableCell>
                        <TableCell className="text-[#001f3f] font-medium">{agent.accounting_remarks}</TableCell>
                        <TableCell>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className={`h-7 px-2.5 text-xs ${
                              roleFiles.length > 0
                                ? role === "tl"
                                  ? "border-teal-300 bg-teal-50 text-teal-700 hover:bg-teal-100 font-semibold"
                                  : role === "um"
                                    ? "border-violet-300 bg-violet-50 text-violet-700 hover:bg-violet-100 font-semibold"
                                    : "border-indigo-300 bg-indigo-50 text-indigo-700 hover:bg-indigo-100 font-semibold"
                                : "border-gray-300 bg-white text-gray-600 hover:bg-blue-50 hover:text-blue-700 hover:border-blue-300"
                            }`}
                            onClick={(e) => {
                              e.stopPropagation()
                              handleOpenAgentAttachments(agent, role, displayName)
                            }}
                          >
                            <Paperclip className="h-3.5 w-3.5 mr-1" />
                            {roleFiles.length > 0
                              ? `${roleFiles.length} file${roleFiles.length > 1 ? "s" : ""}`
                              : canManageAgentAttachments
                                ? "Attach"
                                : "0 files"}
                          </Button>
                        </TableCell>
                        {canManageAgents && (
                          <TableCell className="text-right">
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="h-7 px-2 text-[#3c8dbc] hover:text-[#001f3f] hover:bg-blue-100"
                              onClick={(e) => {
                                e.stopPropagation()
                                handleAgentRowClick(agent)
                              }}
                            >
                              <Pencil className="h-3.5 w-3.5 mr-1" />
                              Edit
                            </Button>
                          </TableCell>
                        )}
                      </TableRow>
                      )
                    })
                  )}
                </TableBody>
              </Table>
            </div>
          </CardContent>
        </Card>

        {/* Sales Information */}
        <Card className="bg-white border-gray-200">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-[#001f3f]">
              <Building2 className="h-5 w-5 text-[#3c8dbc]" />
              Sales Information
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow className="border-gray-200">
                    <SortableTableHead field="id" currentSort={salesSortField} direction={salesSortDirection} onSort={handleSalesSort} className="text-[#001f3f] font-semibold">Sale ID</SortableTableHead>
                    <SortableTableHead field="tax_month" currentSort={salesSortField} direction={salesSortDirection} onSort={handleSalesSort} className="text-[#001f3f] font-semibold">Tax Month</SortableTableHead>
                    <SortableTableHead field="tin" currentSort={salesSortField} direction={salesSortDirection} onSort={handleSalesSort} className="text-[#001f3f] font-semibold">TIN</SortableTableHead>
                    <SortableTableHead field="name" currentSort={salesSortField} direction={salesSortDirection} onSort={handleSalesSort} className="text-[#001f3f] font-semibold">Taxpayer Name</SortableTableHead>
                    <TableHead className="text-[#001f3f] font-semibold">Address</TableHead>
                    <SortableTableHead field="gross_taxable" currentSort={salesSortField} direction={salesSortDirection} onSort={handleSalesSort} className="text-[#001f3f] font-semibold">Gross Taxable</SortableTableHead>
                    <SortableTableHead field="tax_type" currentSort={salesSortField} direction={salesSortDirection} onSort={handleSalesSort} className="text-[#001f3f] font-semibold">Tax Type</SortableTableHead>
                    <SortableTableHead field="invoice_number" currentSort={salesSortField} direction={salesSortDirection} onSort={handleSalesSort} className="text-[#001f3f] font-semibold">Invoice Number</SortableTableHead>
                    <SortableTableHead field="total_actual_amount" currentSort={salesSortField} direction={salesSortDirection} onSort={handleSalesSort} className="text-[#001f3f] font-semibold">Actual Amount</SortableTableHead>
                    <TableHead className="text-[#001f3f] font-semibold">Created By</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {sortedSalesData.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={9} className="text-center py-8 text-gray-400">
                        No sales data found
                      </TableCell>
                    </TableRow>
                  ) : (
                    sortedSalesData.map((sale) => (
                      <TableRow key={sale.id} className="border-gray-100">
                        <TableCell className="text-gray-700">{sale.id}</TableCell>
                        <TableCell className="text-gray-700">{formatTaxMonth(sale.tax_month)}</TableCell>
                        <TableCell className="font-mono text-gray-900">{formatTin(sale.tin)}</TableCell>
                        <TableCell className="font-medium text-gray-900">{sale.name || "N/A"}</TableCell>
                        <TableCell className="text-gray-700 max-w-xs truncate">
                          {`${sale.substreet_street_brgy || ""} ${sale.district_city_zip || ""}`.trim() || "N/A"}
                        </TableCell>
                        <TableCell className="text-[#28a745] font-medium">
                          {formatCurrency(sale.gross_taxable)}
                        </TableCell>
                        <TableCell>
                          <Badge
                            className={
                              sale.tax_type?.toLowerCase() === "vat"
                                ? "bg-[#3c8dbc] text-white hover:bg-[#3c8dbc]/90"
                                : "bg-[#ffc107] text-[#001f3f] hover:bg-[#ffc107]/90"
                            }
                          >
                            {sale.tax_type?.toUpperCase() || "N/A"}
                          </Badge>
                        </TableCell>
                        <TableCell className="font-mono text-gray-700">{sale.invoice_number || "N/A"}</TableCell>
                        <TableCell className="text-[#01ff70] font-medium">
                          {formatCurrency(sale.total_actual_amount)}
                        </TableCell>
                        <TableCell className="text-gray-700">
                          {userProfiles[sale.user_uuid] || "N/A"}
                        </TableCell>
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
            </div>
          </CardContent>
        </Card>
      </div>
      {canManageAgents && (
        <CommissionReportAgentModal
          open={agentModalOpen}
          mode={agentModalMode}
          agent={selectedAgent}
          reportUuid={report.uuid}
          reportNumber={report.report_number}
          salesOptions={salesData.map((s) => ({
            id: s.id,
            name: s.name,
            invoice_number: s.invoice_number,
            total_actual_amount: s.total_actual_amount,
            tax_type: s.tax_type,
          }))}
          profile={profile}
          onClose={handleAgentModalClose}
          onSaved={handleAgentSaved}
          onDeleted={handleAgentDeleted}
        />
      )}
      <AgentAttachmentsModal
        open={agentAttachmentsModalOpen}
        onClose={() => {
          setAgentAttachmentsModalOpen(false)
          setSelectedAgentForAttachments(null)
        }}
        reportNumber={report.report_number}
        assignedArea={report.user_profiles?.assigned_area || "Unknown"}
        agent={selectedAgentForAttachments}
        recipientRole={selectedAgentForAttachments?.recipientRole || "agent"}
        profile={profile}
        canUpload={canManageAgentAttachments}
        canDelete={canManageAgentAttachments}
        onUpdated={handleAgentAttachmentsUpdated}
      />
      <OverallCommissionAttachmentsModal
        open={attachmentsModalOpen}
        onClose={() => setAttachmentsModalOpen(false)}
        report={report}
        agentAttachments={allAgentAttachments}
        profile={profile}
        canDeleteAccounting={["super_admin", "admin"].includes(String(profile?.role || "").toLowerCase())}
        canDeleteSecretary={["super_admin", "admin", "secretary"].includes(String(profile?.role || "").toLowerCase())}
        canDeleteAgent={canManageAgentAttachments}
        onAttachmentDeleted={({ source, agentUuid, updatedList }) => {
          if (source === "accounting") {
            setReport((prev) => (prev ? { ...prev, accounting_pot: JSON.stringify(updatedList) } : prev))
          } else if (source === "secretary") {
            setReport((prev) => (prev ? { ...prev, secretary_pot: JSON.stringify(updatedList) } : prev))
          } else if (source === "agent" && agentUuid) {
            handleAgentAttachmentsUpdated(agentUuid, updatedList)
          }
        }}
      />
    </div>
  )
}
