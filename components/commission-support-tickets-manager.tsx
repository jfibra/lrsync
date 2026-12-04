"use client"

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react"
import Link from "next/link"
import {
  Ticket,
  Search,
  RefreshCw,
  Send,
  Loader2,
  CheckCircle2,
  Clock,
  MessageSquare,
  ExternalLink,
  User,
  Building2,
  AlertCircle,
} from "lucide-react"
import { toast } from "sonner"
import { supabase } from "@/lib/supabase/client"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Badge } from "@/components/ui/badge"
import { Card } from "@/components/ui/card"

interface SupportTicket {
  id: string
  ticket_number: string
  agent_memberid?: string | null
  agent_name: string
  agent_email: string
  agent_photo_url?: string | null
  lrsalesid?: string | null
  client_name?: string | null
  developer_name?: string | null
  subject: string
  status: "open" | "in_progress" | "waiting_agent" | "resolved" | "closed"
  last_message_preview?: string | null
  last_sender_role?: string | null
  unread_by_accounting?: boolean
  resolved_by?: string | null
  resolved_at?: string | null
  created_at: string
  updated_at: string
}

interface SupportMessage {
  id: string
  ticket_id: string
  sender_role: "agent" | "accounting" | "bot"
  sender_name: string
  sender_email?: string | null
  message: string
  created_at: string
}

const STATUS_META: Record<string, { label: string; cls: string }> = {
  open: { label: "Open", cls: "bg-amber-100 text-amber-800 border-amber-300" },
  in_progress: { label: "In Progress", cls: "bg-sky-100 text-sky-800 border-sky-300" },
  waiting_agent: { label: "Waiting on Agent", cls: "bg-purple-100 text-purple-800 border-purple-300" },
  resolved: { label: "Resolved", cls: "bg-emerald-100 text-emerald-800 border-emerald-300" },
  closed: { label: "Closed", cls: "bg-slate-200 text-slate-700 border-slate-300" },
}

export function CommissionSupportTicketsManager() {
  const [tickets, setTickets] = useState<SupportTicket[]>([])
  const [loading, setLoading] = useState(true)
  const [migrationWarning, setMigrationWarning] = useState<string | null>(null)
  const [statusFilter, setStatusFilter] = useState<string>("all")
  const [searchQuery, setSearchQuery] = useState("")

  const [selectedTicket, setSelectedTicket] = useState<SupportTicket | null>(null)
  const [messages, setMessages] = useState<SupportMessage[]>([])
  const [loadingThread, setLoadingThread] = useState(false)
  const [replyText, setReplyText] = useState("")
  const [sendingReply, setSendingReply] = useState(false)
  const [updatingStatus, setUpdatingStatus] = useState(false)
  const threadEndRef = useRef<HTMLDivElement>(null)

  const getAuthHeaders = async (): Promise<Record<string, string>> => {
    const {
      data: { session },
    } = await supabase.auth.getSession()
    const headers: Record<string, string> = { "Content-Type": "application/json" }
    if (session?.access_token) {
      headers.Authorization = `Bearer ${session.access_token}`
    }
    return headers
  }

  const fetchTickets = useCallback(async () => {
    setLoading(true)
    try {
      const headers = await getAuthHeaders()
      const res = await fetch(
        `/api/agent-assistant/tickets?scope=accounting&status=${encodeURIComponent(statusFilter)}`,
        { headers }
      )
      const data = await res.json().catch(() => ({}))
      if (data?.migrationRequired) {
        setMigrationWarning(data.error || "Please run migration scripts/41-create-commission-support-tickets.sql")
      } else {
        setMigrationWarning(null)
      }
      setTickets(Array.isArray(data.tickets) ? data.tickets : [])
    } catch {
      toast.error("Failed to load agent follow-up tickets")
    } finally {
      setLoading(false)
    }
  }, [statusFilter])

  useEffect(() => {
    fetchTickets()
  }, [fetchTickets])

  useEffect(() => {
    threadEndRef.current?.scrollIntoView({ behavior: "smooth" })
  }, [messages])

  const openThread = async (ticket: SupportTicket) => {
    setSelectedTicket(ticket)
    setLoadingThread(true)
    try {
      const headers = await getAuthHeaders()
      const res = await fetch(`/api/agent-assistant/tickets/${ticket.id}/messages`, { headers })
      const data = await res.json().catch(() => ({}))
      if (res.ok) {
        setMessages(Array.isArray(data.messages) ? data.messages : [])
        if (data.ticket) {
          setSelectedTicket(data.ticket)
          setTickets((prev) =>
            prev.map((t) =>
              t.id === ticket.id ? { ...t, ...data.ticket, unread_by_accounting: false } : t
            )
          )
        }
      }
    } catch {
      toast.error("Failed to load ticket messages")
    } finally {
      setLoadingThread(false)
    }
  }

  const handleSendReply = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!selectedTicket || !replyText.trim() || sendingReply) return
    setSendingReply(true)
    try {
      const headers = await getAuthHeaders()
      const res = await fetch(`/api/agent-assistant/tickets/${selectedTicket.id}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ message: replyText.trim() }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        toast.error(data?.error || "Failed to send reply")
        return
      }
      setReplyText("")
      if (data.message) setMessages((prev) => [...prev, data.message])
      if (data.ticket) {
        setSelectedTicket(data.ticket)
        setTickets((prev) => prev.map((t) => (t.id === data.ticket.id ? data.ticket : t)))
      }
      toast.success("Reply sent to agent")
    } catch {
      toast.error("Failed to send reply")
    } finally {
      setSendingReply(false)
    }
  }

  const handleStatusChange = async (nextStatus: string) => {
    if (!selectedTicket || updatingStatus) return
    setUpdatingStatus(true)
    try {
      const headers = await getAuthHeaders()
      const res = await fetch(`/api/agent-assistant/tickets/${selectedTicket.id}/messages`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ status: nextStatus }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        toast.error(data?.error || "Failed to update ticket status")
        return
      }
      if (data.ticket) {
        setSelectedTicket(data.ticket)
        setTickets((prev) => prev.map((t) => (t.id === data.ticket.id ? data.ticket : t)))
      }
      toast.success(`Ticket marked as ${STATUS_META[nextStatus]?.label || nextStatus}`)
    } catch {
      toast.error("Failed to update status")
    } finally {
      setUpdatingStatus(false)
    }
  }

  const filteredTickets = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (!q) return tickets
    return tickets.filter((t) =>
      `${t.ticket_number} ${t.agent_name} ${t.agent_email} ${t.client_name || ""} ${t.developer_name || ""} ${t.subject}`
        .toLowerCase()
        .includes(q)
    )
  }, [tickets, searchQuery])

  const counts = useMemo(
    () => ({
      total: tickets.length,
      open: tickets.filter((t) => t.status === "open" || t.status === "in_progress").length,
      unread: tickets.filter((t) => t.unread_by_accounting).length,
      resolved: tickets.filter((t) => t.status === "resolved" || t.status === "closed").length,
    }),
    [tickets]
  )

  return (
    <div className="container mx-auto p-4 sm:p-6 space-y-5">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <img
            src="/images/penny-mascot.jpg"
            alt="Penny"
            className="w-12 h-12 rounded-2xl border-2 border-[#001f3f] object-cover shadow-sm"
          />
          <div>
            <h1 className="text-2xl font-bold text-[#001f3f] flex items-center gap-2">
              Agent Commission Follow-Up Tickets
            </h1>
            <p className="text-sm text-slate-500">
              Threaded inquiries escalated from Penny (LR Commission Assistant) when an agent needs accounting help
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Link href="/commission-assistant" target="_blank">
            <Button variant="outline" size="sm" className="border-[#001f3f] text-[#001f3f]">
              <ExternalLink className="w-4 h-4 mr-1.5" />
              Open Agent Chatbot
            </Button>
          </Link>
          <Button variant="outline" size="sm" onClick={fetchTickets} disabled={loading}>
            <RefreshCw className={`w-4 h-4 mr-1.5 ${loading ? "animate-spin" : ""}`} />
            Refresh
          </Button>
        </div>
      </div>

      {migrationWarning && (
        <div className="rounded-xl bg-amber-50 border border-amber-300 px-4 py-3 text-sm text-amber-900 flex items-center gap-2">
          <AlertCircle className="w-4 h-4 text-amber-600 shrink-0" />
          <span>{migrationWarning}</span>
        </div>
      )}

      {/* Summary Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <Card className="p-4 bg-white border-slate-200">
          <div className="text-xs font-semibold text-slate-500 uppercase">Total Tickets</div>
          <div className="text-2xl font-bold text-[#001f3f] mt-1">{counts.total}</div>
        </Card>
        <Card className="p-4 bg-white border-amber-200">
          <div className="text-xs font-semibold text-amber-700 uppercase">Active / Open</div>
          <div className="text-2xl font-bold text-amber-700 mt-1">{counts.open}</div>
        </Card>
        <Card className="p-4 bg-white border-rose-200">
          <div className="text-xs font-semibold text-rose-700 uppercase">Unread by Accounting</div>
          <div className="text-2xl font-bold text-rose-600 mt-1">{counts.unread}</div>
        </Card>
        <Card className="p-4 bg-white border-emerald-200">
          <div className="text-xs font-semibold text-emerald-700 uppercase">Resolved</div>
          <div className="text-2xl font-bold text-emerald-700 mt-1">{counts.resolved}</div>
        </Card>
      </div>

      {/* Main Split View */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 min-h-[580px]">
        {/* Left Ticket List */}
        <Card className="lg:col-span-5 bg-white border-slate-200 flex flex-col overflow-hidden max-h-[72vh]">
          <div className="p-3.5 border-b border-slate-200 space-y-2.5">
            <div className="relative">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <Input
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search ticket #, agent, client, developer..."
                className="pl-9 h-9 text-sm bg-white"
              />
            </div>
            <div className="flex flex-wrap gap-1.5">
              {[
                { id: "all", label: "All" },
                { id: "open", label: "Open" },
                { id: "in_progress", label: "In Progress" },
                { id: "waiting_agent", label: "Waiting Agent" },
                { id: "resolved", label: "Resolved" },
              ].map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setStatusFilter(tab.id)}
                  className={`px-2.5 py-1 rounded-md text-xs font-semibold border transition ${
                    statusFilter === tab.id
                      ? "bg-[#001f3f] text-white border-[#001f3f]"
                      : "bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100"
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>

          <div className="flex-1 overflow-y-auto divide-y divide-slate-100">
            {loading ? (
              <div className="p-10 text-center text-sm text-slate-400">
                <Loader2 className="w-5 h-5 animate-spin mx-auto mb-2 text-[#3c8dbc]" />
                Loading tickets...
              </div>
            ) : filteredTickets.length === 0 ? (
              <div className="p-10 text-center text-sm text-slate-400 space-y-2">
                <Ticket className="w-8 h-8 mx-auto text-slate-300" />
                <p>No agent follow-up tickets found.</p>
              </div>
            ) : (
              filteredTickets.map((t) => {
                const st = STATUS_META[t.status] || STATUS_META.open
                const active = selectedTicket?.id === t.id
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => openThread(t)}
                    className={`w-full text-left p-3.5 transition ${
                      active ? "bg-blue-50 border-l-4 border-l-[#3c8dbc]" : "hover:bg-slate-50"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-bold text-[#3c8dbc] flex items-center gap-1.5">
                        {t.unread_by_accounting && (
                          <span className="w-2 h-2 rounded-full bg-rose-500" />
                        )}
                        {t.ticket_number}
                      </span>
                      <Badge variant="outline" className={`text-[10px] px-1.5 py-0 ${st.cls}`}>
                        {st.label}
                      </Badge>
                    </div>
                    <div className="text-sm font-semibold text-[#001f3f] mt-1 line-clamp-1">
                      {t.subject}
                    </div>
                    <div className="text-xs text-slate-600 mt-0.5 flex items-center gap-1.5">
                      <User className="w-3 h-3 text-slate-400" />
                      <span>{t.agent_name}</span>
                      {t.client_name && (
                        <span className="text-slate-400">• Client: {t.client_name}</span>
                      )}
                    </div>
                    {t.last_message_preview && (
                      <p className="text-xs text-slate-500 mt-1 line-clamp-2">
                        {t.last_message_preview}
                      </p>
                    )}
                    <div className="text-[11px] text-slate-400 mt-1">
                      Updated {new Date(t.updated_at).toLocaleString()}
                    </div>
                  </button>
                )
              })
            )}
          </div>
        </Card>

        {/* Right Thread View */}
        <Card className="lg:col-span-7 bg-white border-slate-200 flex flex-col overflow-hidden max-h-[72vh]">
          {!selectedTicket ? (
            <div className="flex-1 flex flex-col items-center justify-center p-10 text-center text-slate-400 space-y-2">
              <MessageSquare className="w-10 h-10 text-slate-300" />
              <p className="text-sm font-medium text-slate-600">Select a ticket to view the conversation thread</p>
              <p className="text-xs text-slate-400">
                Replies sent here appear immediately in the agent&apos;s Commission Assistant Tickets tab.
              </p>
            </div>
          ) : (
            <>
              <div className="p-4 border-b border-slate-200 bg-slate-50/70 flex flex-wrap items-start justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-bold text-[#3c8dbc]">
                      {selectedTicket.ticket_number}
                    </span>
                    <Badge
                      variant="outline"
                      className={`text-[10px] ${(STATUS_META[selectedTicket.status] || STATUS_META.open).cls}`}
                    >
                      {(STATUS_META[selectedTicket.status] || STATUS_META.open).label}
                    </Badge>
                  </div>
                  <h2 className="text-base font-bold text-[#001f3f] mt-0.5">
                    {selectedTicket.subject}
                  </h2>
                  <div className="text-xs text-slate-600 mt-1 flex flex-wrap gap-x-3 gap-y-0.5">
                    <span>
                      Agent: <strong>{selectedTicket.agent_name}</strong> ({selectedTicket.agent_email})
                    </span>
                    {selectedTicket.agent_memberid && (
                      <span>Member ID: #{selectedTicket.agent_memberid}</span>
                    )}
                  </div>
                  {(selectedTicket.client_name || selectedTicket.developer_name) && (
                    <div className="text-xs text-slate-600 mt-1 flex flex-wrap gap-x-3 gap-y-0.5">
                      {selectedTicket.client_name && (
                        <span>
                          Client: <strong>{selectedTicket.client_name}</strong>
                        </span>
                      )}
                      {selectedTicket.developer_name && (
                        <span className="inline-flex items-center gap-1">
                          <Building2 className="w-3 h-3 text-slate-400" />
                          <strong>{selectedTicket.developer_name}</strong>
                        </span>
                      )}
                    </div>
                  )}
                </div>

                <div className="flex items-center gap-2">
                  <select
                    value={selectedTicket.status}
                    disabled={updatingStatus}
                    onChange={(e) => handleStatusChange(e.target.value)}
                    className="h-8 rounded-md border border-slate-300 bg-white px-2.5 text-xs font-semibold text-[#001f3f]"
                  >
                    <option value="open">Open</option>
                    <option value="in_progress">In Progress</option>
                    <option value="waiting_agent">Waiting on Agent</option>
                    <option value="resolved">Resolved</option>
                    <option value="closed">Closed</option>
                  </select>
                </div>
              </div>

              <div className="flex-1 overflow-y-auto p-4 space-y-3 bg-slate-50/40">
                {loadingThread ? (
                  <div className="py-12 text-center text-sm text-slate-400">
                    <Loader2 className="w-5 h-5 animate-spin mx-auto mb-2 text-[#3c8dbc]" />
                    Loading thread...
                  </div>
                ) : (
                  messages.map((m) => {
                    const isAccounting = m.sender_role === "accounting"
                    return (
                      <div
                        key={m.id}
                        className={`flex flex-col ${isAccounting ? "items-end" : "items-start"}`}
                      >
                        <div className="text-[11px] text-slate-500 mb-1 px-1">
                          <strong>{m.sender_name}</strong> ({isAccounting ? "Accounting" : "Agent"}) •{" "}
                          {new Date(m.created_at).toLocaleString()}
                        </div>
                        <div
                          className={`max-w-[82%] px-3.5 py-2.5 rounded-xl text-sm whitespace-pre-wrap border ${
                            isAccounting
                              ? "bg-[#001f3f] text-white border-[#001f3f] rounded-tr-none"
                              : "bg-white text-slate-800 border-slate-200 rounded-tl-none shadow-sm"
                          }`}
                        >
                          {m.message}
                        </div>
                      </div>
                    )
                  })
                )}
                <div ref={threadEndRef} />
              </div>

              <form
                onSubmit={handleSendReply}
                className="p-3.5 border-t border-slate-200 bg-white flex items-center gap-2"
              >
                <Input
                  value={replyText}
                  onChange={(e) => setReplyText(e.target.value)}
                  placeholder="Type your reply to the agent..."
                  disabled={sendingReply}
                  className="flex-1 h-10 text-sm bg-white"
                />
                <Button
                  type="submit"
                  disabled={sendingReply || !replyText.trim()}
                  className="bg-[#001f3f] hover:bg-[#003366] text-white h-10 px-4"
                >
                  {sendingReply ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <>
                      <Send className="w-4 h-4 mr-1.5" />
                      Reply
                    </>
                  )}
                </Button>
              </form>
            </>
          )}
        </Card>
      </div>
    </div>
  )
}
