"use client"

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  Send,
  LogOut,
  Search,
  Sparkles,
  CheckCircle2,
  Clock,
  AlertCircle,
  MessageSquare,
  Ticket,
  RefreshCw,
  ShieldCheck,
  ArrowLeft,
  Loader2,
  Lock,
  Mail,
  FileText,
  Receipt,
  Building2,
  User,
  HelpCircle,
} from "lucide-react"
import { toast } from "sonner"
import type {
  AgentSaleListItem,
  ResolvedSaleCommissionStatus,
} from "@/lib/commission-status-resolver"

interface AgentUser {
  memberid: string | null
  userId: number | string | null
  name: string
  email: string
  photoUrl: string | null
  role: string | null
}

interface ChatMessage {
  id: string
  sender: "bot" | "agent"
  text: string
  timestamp: string
  matches?: ResolvedSaleCommissionStatus[]
  suggestTicket?: boolean
  suggestedSale?: {
    lrsalesid?: string | null
    clientName?: string
    developerName?: string
    subject: string
    initialMessage: string
  }
}

interface SupportTicket {
  id: string
  ticket_number: string
  agent_name: string
  agent_email: string
  client_name?: string | null
  developer_name?: string | null
  lrsalesid?: string | null
  subject: string
  status: "open" | "in_progress" | "waiting_agent" | "resolved" | "closed"
  last_message_preview?: string | null
  last_sender_role?: string | null
  unread_by_agent?: boolean
  created_at: string
  updated_at: string
}

interface SupportMessage {
  id: string
  ticket_id: string
  sender_role: "agent" | "accounting" | "bot"
  sender_name: string
  message: string
  created_at: string
}

const IDLE_TIMEOUT_SECONDS = 10 * 60 // 10 minutes idle auto-logout
const IDLE_WARNING_SECONDS = 60 // warn at 1 minute remaining

function formatPhp(n?: number | null) {
  if (n == null || Number.isNaN(Number(n))) return "₱0.00"
  return new Intl.NumberFormat("en-PH", {
    style: "currency",
    currency: "PHP",
    minimumFractionDigits: 2,
  }).format(Number(n))
}

function toneBadgeClasses(tone: string) {
  switch (tone) {
    case "emerald":
      return "bg-emerald-100 text-emerald-900 border-emerald-400"
    case "blue":
      return "bg-sky-100 text-sky-900 border-sky-400"
    case "amber":
      return "bg-amber-100 text-amber-900 border-amber-400"
    case "rose":
      return "bg-rose-100 text-rose-900 border-rose-400"
    default:
      return "bg-slate-100 text-slate-700 border-slate-300"
  }
}

function ticketStatusStyle(status: string) {
  switch (status) {
    case "open":
      return { label: "Open", cls: "bg-amber-100 text-amber-900 border-amber-400" }
    case "in_progress":
      return { label: "In Progress", cls: "bg-sky-100 text-sky-900 border-sky-400" }
    case "waiting_agent":
      return { label: "Accounting Replied", cls: "bg-purple-100 text-purple-900 border-purple-400" }
    case "resolved":
      return { label: "Resolved", cls: "bg-emerald-100 text-emerald-900 border-emerald-400" }
    default:
      return { label: "Closed", cls: "bg-slate-200 text-slate-700 border-slate-400" }
  }
}

export default function CommissionAssistantPage() {
  const [checkingSession, setCheckingSession] = useState(true)
  const [user, setUser] = useState<AgentUser | null>(null)

  // Login form
  const [loginEmail, setLoginEmail] = useState("")
  const [loginPassword, setLoginPassword] = useState("")
  const [loggingIn, setLoggingIn] = useState(false)
  const [loginError, setLoginError] = useState<string | null>(null)
  const [autoLoggedOutReason, setAutoLoggedOutReason] = useState<string | null>(null)

  // Idle auto-logout timer
  const [secondsLeft, setSecondsLeft] = useState(IDLE_TIMEOUT_SECONDS)
  const lastActivityRef = useRef<number>(Date.now())

  // Sidebar: sales & tickets
  const [sidebarTab, setSidebarTab] = useState<"sales" | "tickets">("sales")
  const [sales, setSales] = useState<AgentSaleListItem[]>([])
  const [salesPage, setSalesPage] = useState(1)
  const [salesLastPage, setSalesLastPage] = useState(1)
  const [salesTotal, setSalesTotal] = useState(0)
  const [loadingSales, setLoadingSales] = useState(false)
  const [loadingMoreSales, setLoadingMoreSales] = useState(false)
  const [saleSearch, setSaleSearch] = useState("")

  // Chat state
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [chatInput, setChatInput] = useState("")
  const [sendingChat, setSendingChat] = useState(false)
  const chatEndRef = useRef<HTMLDivElement>(null)

  // Support tickets & active thread
  const [tickets, setTickets] = useState<SupportTicket[]>([])
  const [loadingTickets, setLoadingTickets] = useState(false)
  const [activeTicket, setActiveTicket] = useState<SupportTicket | null>(null)
  const [ticketMessages, setTicketMessages] = useState<SupportMessage[]>([])
  const [loadingThread, setLoadingThread] = useState(false)
  const [threadReply, setThreadReply] = useState("")
  const [sendingReply, setSendingReply] = useState(false)
  const threadEndRef = useRef<HTMLDivElement>(null)

  // Quick ticket composer modal
  const [ticketModalOpen, setTicketModalOpen] = useState(false)
  const [ticketSubject, setTicketSubject] = useState("")
  const [ticketClient, setTicketClient] = useState("")
  const [ticketDeveloper, setTicketDeveloper] = useState("")
  const [ticketLrSaleId, setTicketLrSaleId] = useState("")
  const [ticketInitialMsg, setTicketInitialMsg] = useState("")
  const [creatingTicket, setCreatingTicket] = useState(false)

  const handleLogout = useCallback(async (reason?: string) => {
    try {
      await fetch("/api/agent-assistant/auth", { method: "DELETE" })
    } catch {}
    setUser(null)
    setSales([])
    setMessages([])
    setTickets([])
    setActiveTicket(null)
    setTicketMessages([])
    setLoginPassword("")
    if (reason) {
      setAutoLoggedOutReason(reason)
    } else {
      setAutoLoggedOutReason(null)
      toast.success("Signed out safely. See you next time!")
    }
  }, [])

  const loadSales = useCallback(
    async (pageToLoad = 1, append = false) => {
      if (append) setLoadingMoreSales(true)
      else setLoadingSales(true)
      try {
        const res = await fetch(`/api/agent-assistant/sales?page=${pageToLoad}`)
        if (res.status === 401) {
          await handleLogout("Your session expired. Please sign in again.")
          return
        }
        const data = await res.json().catch(() => ({}))
        const list: AgentSaleListItem[] = Array.isArray(data.sales) ? data.sales : []
        setSales((prev) => (append ? [...prev, ...list] : list))
        setSalesPage(Number(data?.pagination?.current_page) || pageToLoad)
        setSalesLastPage(Number(data?.pagination?.last_page) || 1)
        setSalesTotal(Number(data?.pagination?.total) || list.length)
      } catch {
        toast.error("Could not load your sales right now.")
      } finally {
        if (append) setLoadingMoreSales(false)
        else setLoadingSales(false)
      }
    },
    [handleLogout]
  )

  const loadTickets = useCallback(async () => {
    setLoadingTickets(true)
    try {
      const res = await fetch("/api/agent-assistant/tickets")
      if (res.ok) {
        const data = await res.json().catch(() => ({}))
        setTickets(Array.isArray(data.tickets) ? data.tickets : [])
      }
    } catch {} finally {
      setLoadingTickets(false)
    }
  }, [])

  const hydrateWorkspace = useCallback(
    (
      u: AgentUser,
      initialSales?: AgentSaleListItem[],
      initialPagination?: { current_page?: number; last_page?: number; total?: number }
    ) => {
      setUser(u)
      setAutoLoggedOutReason(null)
      lastActivityRef.current = Date.now()
      setSecondsLeft(IDLE_TIMEOUT_SECONDS)
      setMessages([
        {
          id: "welcome",
          sender: "bot",
          timestamp: new Date().toISOString(),
          text: `Hi ${u.name.split(" ")[0]}! I'm Penny, your LR Accounting Buddy! 🎉\n\nClick any of your sales on the left — or type a client name, developer, or report number below — and I'll instantly check the commission status for you!`,
        },
      ])
      if (Array.isArray(initialSales)) {
        setSales(initialSales)
        setSalesPage(Number(initialPagination?.current_page) || 1)
        setSalesLastPage(Number(initialPagination?.last_page) || 1)
        setSalesTotal(Number(initialPagination?.total) || initialSales.length)
      } else {
        loadSales(1, false)
      }
      loadTickets()
    },
    [loadSales, loadTickets]
  )

  // Check existing session on mount
  useEffect(() => {
    const check = async () => {
      try {
        const res = await fetch("/api/agent-assistant/auth")
        const data = await res.json().catch(() => ({}))
        if (data?.authenticated && data?.user) {
          hydrateWorkspace(data.user)
        }
      } catch {} finally {
        setCheckingSession(false)
      }
    }
    check()
  }, [hydrateWorkspace])

  // Idle auto-logout monitor
  useEffect(() => {
    if (!user) return

    const resetIdle = () => {
      lastActivityRef.current = Date.now()
    }

    const events = ["mousedown", "keydown", "touchstart", "scroll"]
    events.forEach((ev) => window.addEventListener(ev, resetIdle, { passive: true }))

    const interval = setInterval(() => {
      const elapsed = Math.floor((Date.now() - lastActivityRef.current) / 1000)
      const remaining = Math.max(0, IDLE_TIMEOUT_SECONDS - elapsed)
      setSecondsLeft(remaining)
      if (remaining <= 0) {
        clearInterval(interval)
        handleLogout("You were automatically signed out after 10 minutes of inactivity to keep your commission data private.")
      }
    }, 1000)

    return () => {
      events.forEach((ev) => window.removeEventListener(ev, resetIdle))
      clearInterval(interval)
    }
  }, [user, handleLogout])

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" })
  }, [messages, sendingChat])

  useEffect(() => {
    threadEndRef.current?.scrollIntoView({ behavior: "smooth" })
  }, [ticketMessages])

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault()
    setLoginError(null)
    setAutoLoggedOutReason(null)
    setLoggingIn(true)
    try {
      const res = await fetch("/api/agent-assistant/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: loginEmail.trim(), password: loginPassword }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok || !data?.authenticated) {
        setLoginError(data?.error || "Login failed. Please check your LR account credentials.")
        return
      }
      toast.success(`Welcome back, ${data.user.name}!`)
      hydrateWorkspace(data.user, data.initialSales, data.pagination)
    } catch {
      setLoginError("Network error while signing in. Please try again.")
    } finally {
      setLoggingIn(false)
    }
  }

  const sendFollowUp = async (payload: {
    displayText: string
    message?: string
    breakdownUuid?: string | null
    lrsalesid?: string | null
    clientName?: string | null
    developerName?: string | null
    reservationDate?: string | null
    dateAdded?: string | null
    isCancelled?: boolean
    validationCode?: string | null
    validationLabel?: string | null
    lrStatus?: string | null
  }) => {
    setActiveTicket(null)
    const userMsg: ChatMessage = {
      id: `u-${Date.now()}`,
      sender: "agent",
      text: payload.displayText,
      timestamp: new Date().toISOString(),
    }
    setMessages((prev) => [...prev, userMsg])
    setSendingChat(true)

    try {
      const res = await fetch("/api/agent-assistant/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: payload.message ?? payload.displayText,
          breakdownUuid: payload.breakdownUuid,
          lrsalesid: payload.lrsalesid,
          clientName: payload.clientName,
          developerName: payload.developerName,
          reservationDate: payload.reservationDate,
          dateAdded: payload.dateAdded,
          isCancelled: payload.isCancelled,
          validationCode: payload.validationCode,
          validationLabel: payload.validationLabel,
          lrStatus: payload.lrStatus,
        }),
      })
      if (res.status === 401) {
        await handleLogout("Your session expired. Please sign in again.")
        return
      }
      const data = await res.json().catch(() => ({}))
      const botMsg: ChatMessage = {
        id: `b-${Date.now()}`,
        sender: "bot",
        text: data.reply || data.error || "Sorry, I couldn't check that right now.",
        timestamp: new Date().toISOString(),
        matches: Array.isArray(data.matches) ? data.matches : [],
        suggestTicket: Boolean(data.suggestTicket),
        suggestedSale: data.suggestedSale || undefined,
      }
      setMessages((prev) => [...prev, botMsg])
    } catch {
      setMessages((prev) => [
        ...prev,
        {
          id: `b-err-${Date.now()}`,
          sender: "bot",
          text: "Oops! I had trouble connecting to the accounting server. Please try again in a moment.",
          timestamp: new Date().toISOString(),
        },
      ])
    } finally {
      setSendingChat(false)
    }
  }

  const handleChatSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    const text = chatInput.trim()
    if (!text || sendingChat) return
    setChatInput("")
    sendFollowUp({ displayText: text, message: text })
  }

  const openTicketComposer = (prefill?: {
    subject?: string
    clientName?: string
    developerName?: string
    lrsalesid?: string | null
    initialMessage?: string
  }) => {
    setTicketSubject(prefill?.subject || "Commission Follow-Up")
    setTicketClient(prefill?.clientName || "")
    setTicketDeveloper(prefill?.developerName || "")
    setTicketLrSaleId(prefill?.lrsalesid || "")
    setTicketInitialMsg(prefill?.initialMessage || "")
    setTicketModalOpen(true)
  }

  const openTicketThread = async (ticket: SupportTicket) => {
    setActiveTicket(ticket)
    setSidebarTab("tickets")
    setLoadingThread(true)
    try {
      const res = await fetch(`/api/agent-assistant/tickets/${ticket.id}/messages`)
      if (res.ok) {
        const data = await res.json().catch(() => ({}))
        setTicketMessages(Array.isArray(data.messages) ? data.messages : [])
        if (data.ticket) {
          setActiveTicket(data.ticket)
          setTickets((prev) =>
            prev.map((t) =>
              t.id === ticket.id ? { ...t, ...data.ticket, unread_by_agent: false } : t
            )
          )
        }
      }
    } catch {
      toast.error("Failed to load conversation thread")
    } finally {
      setLoadingThread(false)
    }
  }

  const handleCreateTicket = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!ticketInitialMsg.trim()) {
      toast.error("Please write a short message for Accounting.")
      return
    }
    setCreatingTicket(true)
    try {
      const res = await fetch("/api/agent-assistant/tickets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          subject: ticketSubject.trim() || "Commission Follow-Up",
          clientName: ticketClient.trim() || null,
          developerName: ticketDeveloper.trim() || null,
          lrsalesid: ticketLrSaleId.trim() || null,
          message: ticketInitialMsg.trim(),
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        toast.error(data?.error || "Failed to create support ticket")
        return
      }
      toast.success(`Ticket ${data.ticket.ticket_number} sent to Accounting!`)
      setTicketModalOpen(false)
      setTickets((prev) => [data.ticket, ...prev])
      openTicketThread(data.ticket)
    } catch {
      toast.error("Network error creating ticket")
    } finally {
      setCreatingTicket(false)
    }
  }

  const handleSendThreadReply = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!activeTicket || !threadReply.trim() || sendingReply) return
    setSendingReply(true)
    try {
      const res = await fetch(`/api/agent-assistant/tickets/${activeTicket.id}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: threadReply.trim() }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        toast.error(data?.error || "Failed to send message")
        return
      }
      setThreadReply("")
      if (data.message) setTicketMessages((prev) => [...prev, data.message])
      if (data.ticket) {
        setActiveTicket(data.ticket)
        setTickets((prev) => prev.map((t) => (t.id === data.ticket.id ? data.ticket : t)))
      }
    } catch {
      toast.error("Failed to send reply")
    } finally {
      setSendingReply(false)
    }
  }

  const filteredSales = useMemo(() => {
    const q = saleSearch.trim().toLowerCase()
    if (!q) return sales
    return sales.filter((s) =>
      `${s.client} ${s.developer} ${s.reportNumber || ""} ${s.lrsalesid || ""} ${s.quickStatus}`
        .toLowerCase()
        .includes(q)
    )
  }, [sales, saleSearch])

  const unreadTicketsCount = useMemo(
    () => tickets.filter((t) => t.unread_by_agent).length,
    [tickets]
  )

  const formatTimer = (sec: number) => {
    const m = Math.floor(sec / 60)
    const s = sec % 60
    return `${m}:${String(s).padStart(2, "0")}`
  }

  if (checkingSession) {
    return (
      <div className="min-h-screen bg-[#eef7ff] flex flex-col items-center justify-center p-6">
        <img
          src="/images/penny-mascot.jpg"
          alt="Penny Accounting Mascot"
          className="w-24 h-24 rounded-full border-4 border-[#0f294a] shadow-[4px_4px_0px_#0f294a] object-cover animate-bounce"
        />
        <p className="mt-4 font-bold text-[#0f294a] text-lg">Waking up Penny...</p>
      </div>
    )
  }

  /* ============================================================================
   * SCREEN 1: CARTOONISH LR ACCOUNT LOGIN GATE
   * ========================================================================== */
  if (!user) {
    return (
      <div className="min-h-screen bg-gradient-to-br from-[#e0f2fe] via-[#fefce8] to-[#dcfce7] flex items-center justify-center p-4 sm:p-6">
        <div className="w-full max-w-4xl grid grid-cols-1 md:grid-cols-2 bg-white rounded-3xl border-[3px] border-[#0f294a] shadow-[8px_8px_0px_#0f294a] overflow-hidden">
          {/* Left Cartoon Hero Panel */}
          <div className="bg-gradient-to-b from-[#bae6fd] via-[#e0f2fe] to-[#fef9c3] p-6 sm:p-8 flex flex-col justify-between border-b-[3px] md:border-b-0 md:border-r-[3px] border-[#0f294a]">
            <div>
              <div className="inline-flex items-center gap-2 bg-white px-3 py-1 rounded-full border-2 border-[#0f294a] shadow-[2px_2px_0px_#0f294a] text-xs font-extrabold text-[#0f294a]">
                <Sparkles className="w-3.5 h-3.5 text-amber-500" />
                LR ACCOUNTING BUDDY
              </div>
              <h1 className="mt-4 text-2xl sm:text-3xl font-black text-[#0f294a] leading-tight">
                Track Your Commission in Seconds!
              </h1>
              <p className="mt-2 text-sm font-medium text-[#1e3a5f]">
                Meet <strong>Penny</strong> — your friendly cartoon accounting assistant! Sign in with your Leuterio Realty account to check your sales, trace vouchers &amp; releases, or message Accounting directly.
              </p>
            </div>

            <div className="my-6">
              <div className="rounded-2xl overflow-hidden border-[3px] border-[#0f294a] shadow-[5px_5px_0px_#0f294a] bg-white">
                <img
                  src="/images/accounting-squad-hero.jpg"
                  alt="Cute cartoon accounting team"
                  className="w-full h-48 sm:h-56 object-cover"
                />
              </div>
            </div>

            <div className="flex items-center gap-2 text-xs font-bold text-[#0f294a] bg-white/80 rounded-xl px-3 py-2 border-2 border-[#0f294a]">
              <ShieldCheck className="w-4 h-4 text-emerald-600 shrink-0" />
              <span>Private &amp; Secure — Only your own sales are shown, with automatic idle logout.</span>
            </div>
          </div>

          {/* Right Login Form Panel */}
          <div className="p-6 sm:p-8 flex flex-col justify-center bg-white">
            <div className="flex items-center gap-3 mb-5">
              <img
                src="/images/penny-mascot.jpg"
                alt="Penny"
                className="w-14 h-14 rounded-full border-[3px] border-[#0f294a] shadow-[3px_3px_0px_#0f294a] object-cover shrink-0"
              />
              <div className="bg-[#eff6ff] border-2 border-[#0f294a] rounded-2xl rounded-tl-none px-3.5 py-2 text-xs font-semibold text-[#0f294a]">
                &ldquo;Hi Agent! Log in with your <strong>LR Account</strong> so I can look up your commissions!&rdquo;
              </div>
            </div>

            {autoLoggedOutReason && (
              <div className="mb-4 rounded-xl bg-amber-50 border-2 border-amber-400 px-3.5 py-2.5 text-xs font-semibold text-amber-900 flex items-start gap-2">
                <Clock className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                <span>{autoLoggedOutReason}</span>
              </div>
            )}

            {loginError && (
              <div className="mb-4 rounded-xl bg-rose-50 border-2 border-rose-400 px-3.5 py-2.5 text-xs font-semibold text-rose-800 flex items-start gap-2">
                <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                <span>{loginError}</span>
              </div>
            )}

            <form onSubmit={handleLogin} className="space-y-4">
              <div>
                <label className="block text-xs font-extrabold text-[#0f294a] uppercase tracking-wide mb-1.5">
                  LR Account Email
                </label>
                <div className="relative">
                  <Mail className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="email"
                    required
                    value={loginEmail}
                    onChange={(e) => setLoginEmail(e.target.value)}
                    placeholder="agent@email.com"
                    className="w-full h-11 pl-10 pr-4 rounded-xl border-2 border-[#0f294a] text-sm font-medium text-[#0f294a] bg-[#f8fafc] focus:bg-white focus:outline-none focus:ring-2 focus:ring-sky-400"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-extrabold text-[#0f294a] uppercase tracking-wide mb-1.5">
                  LR Account Password
                </label>
                <div className="relative">
                  <Lock className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="password"
                    required
                    value={loginPassword}
                    onChange={(e) => setLoginPassword(e.target.value)}
                    placeholder="Enter your LR password"
                    className="w-full h-11 pl-10 pr-4 rounded-xl border-2 border-[#0f294a] text-sm font-medium text-[#0f294a] bg-[#f8fafc] focus:bg-white focus:outline-none focus:ring-2 focus:ring-sky-400"
                  />
                </div>
              </div>

              <button
                type="submit"
                disabled={loggingIn}
                className="w-full h-12 rounded-xl bg-[#2563eb] hover:bg-[#1d4ed8] active:translate-y-0.5 text-white font-black text-sm border-2 border-[#0f294a] shadow-[4px_4px_0px_#0f294a] transition flex items-center justify-center gap-2 disabled:opacity-60"
              >
                {loggingIn ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    Verifying LR Account...
                  </>
                ) : (
                  <>
                    <Sparkles className="w-4 h-4 text-amber-300" />
                    Sign In with LR Account
                  </>
                )}
              </button>
            </form>

            <p className="mt-5 text-[11px] text-center text-slate-500 font-medium">
              Powered by Leuterio Realty Accounting • LRSync Live Commission Tracker
            </p>
          </div>
        </div>
      </div>
    )
  }

  /* ============================================================================
   * SCREEN 2: AUTHENTICATED CARTOON COMMISSION ASSISTANT WORKSPACE
   * ========================================================================== */
  const showIdleWarning = secondsLeft <= IDLE_WARNING_SECONDS

  return (
    <div className="min-h-screen bg-gradient-to-br from-[#e0f2fe] via-[#f8fafc] to-[#fefce8] flex flex-col">
      {/* Top Cartoon Header */}
      <header className="bg-white border-b-[3px] border-[#0f294a] px-4 sm:px-6 py-3 sticky top-0 z-30">
        <div className="max-w-7xl mx-auto flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <img
              src="/images/penny-mascot.jpg"
              alt="Penny"
              className="w-11 h-11 rounded-full border-2 border-[#0f294a] shadow-[2px_2px_0px_#0f294a] object-cover"
            />
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-base sm:text-lg font-black text-[#0f294a] leading-none">
                  Penny — LR Commission Buddy
                </h1>
                <span className="hidden sm:inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-emerald-100 text-emerald-900 border border-emerald-500">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                  ONLINE
                </span>
              </div>
              <p className="text-xs font-medium text-slate-500 mt-0.5">
                Signed in as <strong className="text-[#0f294a]">{user.name}</strong>
                {user.memberid ? ` • ID #${user.memberid}` : ""}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 sm:gap-3">
            {/* Idle Auto-Logout Timer */}
            <div
              className={`px-3 py-1.5 rounded-xl border-2 text-xs font-bold flex items-center gap-1.5 ${
                showIdleWarning
                  ? "bg-amber-100 border-amber-500 text-amber-950 animate-pulse"
                  : "bg-slate-100 border-[#0f294a]/20 text-slate-600"
              }`}
              title="Auto-logs out after 10 minutes of inactivity"
            >
              <Clock className="w-3.5 h-3.5" />
              <span>Auto-logout: {formatTimer(secondsLeft)}</span>
              {showIdleWarning && (
                <button
                  type="button"
                  onClick={() => {
                    lastActivityRef.current = Date.now()
                    setSecondsLeft(IDLE_TIMEOUT_SECONDS)
                  }}
                  className="ml-1 underline text-[#0f294a] font-black"
                >
                  Stay
                </button>
              )}
            </div>

            <button
              type="button"
              onClick={() => handleLogout()}
              className="px-3.5 py-1.5 rounded-xl bg-rose-500 hover:bg-rose-600 text-white text-xs font-extrabold border-2 border-[#0f294a] shadow-[3px_3px_0px_#0f294a] active:translate-y-0.5 transition flex items-center gap-1.5"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span>I&apos;m Done / Sign Out</span>
            </button>
          </div>
        </div>
      </header>

      {/* Main Two-Column Cartoon Workspace */}
      <main className="flex-1 max-w-7xl w-full mx-auto p-4 sm:p-5 grid grid-cols-1 lg:grid-cols-12 gap-5">
        {/* Left Sidebar: My Sales & My Tickets */}
        <aside className="lg:col-span-4 bg-white rounded-3xl border-[3px] border-[#0f294a] shadow-[6px_6px_0px_#0f294a] flex flex-col overflow-hidden max-h-[calc(100vh-120px)]">
          {/* Sidebar Tabs */}
          <div className="grid grid-cols-2 p-2.5 gap-2 bg-[#f1f5f9] border-b-2 border-[#0f294a]">
            <button
              type="button"
              onClick={() => {
                setSidebarTab("sales")
                setActiveTicket(null)
              }}
              className={`py-2 px-3 rounded-xl text-xs font-black border-2 transition flex items-center justify-center gap-1.5 ${
                sidebarTab === "sales"
                  ? "bg-[#2563eb] text-white border-[#0f294a] shadow-[2px_2px_0px_#0f294a]"
                  : "bg-white text-[#0f294a] border-transparent hover:border-[#0f294a]/30"
              }`}
            >
              <Receipt className="w-3.5 h-3.5" />
              My Sales ({sales.length})
            </button>
            <button
              type="button"
              onClick={() => {
                setSidebarTab("tickets")
                loadTickets()
              }}
              className={`py-2 px-3 rounded-xl text-xs font-black border-2 transition flex items-center justify-center gap-1.5 relative ${
                sidebarTab === "tickets"
                  ? "bg-[#7c3aed] text-white border-[#0f294a] shadow-[2px_2px_0px_#0f294a]"
                  : "bg-white text-[#0f294a] border-transparent hover:border-[#0f294a]/30"
              }`}
            >
              <Ticket className="w-3.5 h-3.5" />
              Tickets ({tickets.length})
              {unreadTicketsCount > 0 && (
                <span className="ml-1 px-1.5 py-0.2 rounded-full bg-rose-500 text-white text-[10px] font-black">
                  {unreadTicketsCount}
                </span>
              )}
            </button>
          </div>

          {sidebarTab === "sales" ? (
            <>
              <div className="p-3 border-b border-slate-200 space-y-2">
                <div className="relative">
                  <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    value={saleSearch}
                    onChange={(e) => setSaleSearch(e.target.value)}
                    placeholder="Search client, developer, report #..."
                    className="w-full h-9 pl-9 pr-3 rounded-xl border-2 border-slate-300 focus:border-[#0f294a] text-xs font-medium text-[#0f294a] outline-none"
                  />
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-bold text-slate-500">
                    Tap a sale to check status
                  </span>
                  <button
                    type="button"
                    onClick={() => loadSales(1, false)}
                    className="text-[11px] font-bold text-[#2563eb] hover:underline flex items-center gap-1"
                  >
                    <RefreshCw className={`w-3 h-3 ${loadingSales ? "animate-spin" : ""}`} />
                    Refresh
                  </button>
                </div>
              </div>

              <div className="flex-1 overflow-y-auto p-3 space-y-2.5">
                {loadingSales ? (
                  <div className="py-12 text-center text-xs font-bold text-slate-400">
                    <Loader2 className="w-5 h-5 animate-spin mx-auto mb-2 text-[#2563eb]" />
                    Loading your sales...
                  </div>
                ) : filteredSales.length === 0 ? (
                  <div className="text-center py-8 px-4 bg-[#f8fafc] rounded-2xl border-2 border-dashed border-slate-300 space-y-2">
                    <img
                      src="/images/penny-mascot.jpg"
                      alt="Penny"
                      className="w-14 h-14 rounded-full mx-auto border-2 border-[#0f294a] object-cover"
                    />
                    <p className="text-xs font-bold text-[#0f294a]">
                      {saleSearch ? "No matching sales found" : "No encoded commission sales found yet"}
                    </p>
                    <p className="text-[11px] text-slate-500">
                      Can&apos;t see a sale you closed? Open a follow-up ticket and Accounting will check it for you!
                    </p>
                    <button
                      type="button"
                      onClick={() => openTicketComposer({ subject: "Missing Sale Commission Follow-Up" })}
                      className="mt-1 px-3 py-1.5 rounded-xl bg-amber-300 hover:bg-amber-400 text-[#0f294a] text-xs font-black border-2 border-[#0f294a] shadow-[2px_2px_0px_#0f294a]"
                    >
                      + Ask Accounting About a Sale
                    </button>
                  </div>
                ) : (
                  filteredSales.map((sale) => (
                    <button
                      key={sale.key}
                      type="button"
                      onClick={() =>
                        sendFollowUp({
                          displayText: `Check commission status for ${sale.client} (${sale.developer})`,
                          breakdownUuid: sale.breakdownUuid,
                          lrsalesid: sale.lrsalesid,
                          clientName: sale.client,
                          developerName: sale.developer,
                          reservationDate: sale.reservationDate,
                          dateAdded: sale.dateAdded,
                          isCancelled: sale.isCancelled,
                          validationCode: sale.validationCode,
                          validationLabel: sale.validationLabel,
                          lrStatus: sale.lrStatus,
                        })
                      }
                      className="w-full text-left p-3 rounded-2xl bg-white hover:bg-[#eff6ff] border-2 border-[#0f294a]/20 hover:border-[#0f294a] hover:shadow-[3px_3px_0px_#0f294a] transition space-y-1.5"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="font-extrabold text-xs text-[#0f294a] leading-snug">
                          {sale.client}
                        </div>
                        <span
                          className={`shrink-0 text-[10px] font-extrabold px-2 py-0.5 rounded-full border ${toneBadgeClasses(
                            sale.quickTone
                          )}`}
                        >
                          {sale.quickStatus}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-600 font-medium flex items-center gap-1 truncate">
                        <Building2 className="w-3 h-3 text-slate-400 shrink-0" />
                        <span className="truncate">
                          {sale.developer}
                          {sale.project ? ` • ${sale.project}` : ""}
                        </span>
                      </div>
                      <div className="flex items-center justify-between text-[11px] pt-0.5">
                        <span className="font-bold text-emerald-700">
                          {sale.netComm && sale.netComm > 0
                            ? `Net ${formatPhp(sale.netComm)}`
                            : sale.grossComm
                              ? `Gross ${formatPhp(sale.grossComm)}`
                              : sale.tcp
                                ? `TCP ${formatPhp(sale.tcp)}`
                                : "Tap to follow up"}
                        </span>
                        <span className="text-slate-400 font-semibold">
                          {sale.reportNumber
                            ? `Report #${sale.reportNumber}`
                            : sale.lrsalesid
                              ? `Sale #${sale.lrsalesid}`
                              : ""}
                        </span>
                      </div>
                    </button>
                  ))
                )}
                {!loadingSales && salesPage < salesLastPage && !saleSearch && (
                  <button
                    type="button"
                    disabled={loadingMoreSales}
                    onClick={() => loadSales(salesPage + 1, true)}
                    className="w-full py-2 rounded-xl bg-sky-100 hover:bg-sky-200 text-[#0f294a] text-xs font-extrabold border-2 border-[#0f294a] transition flex items-center justify-center gap-1.5"
                  >
                    {loadingMoreSales ? (
                      <>
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        Loading more sales...
                      </>
                    ) : (
                      <>Load More Sales (Page {salesPage + 1} of {salesLastPage})</>
                    )}
                  </button>
                )}
              </div>

              <div className="p-3 border-t-2 border-slate-100 bg-[#fefce8]">
                <button
                  type="button"
                  onClick={() => openTicketComposer()}
                  className="w-full py-2 px-3 rounded-xl bg-amber-300 hover:bg-amber-400 text-[#0f294a] text-xs font-black border-2 border-[#0f294a] shadow-[3px_3px_0px_#0f294a] active:translate-y-0.5 transition flex items-center justify-center gap-1.5"
                >
                  <HelpCircle className="w-4 h-4" />
                  Sale Not Listed? Message Accounting
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="p-3 border-b border-slate-200 flex items-center justify-between">
                <span className="text-xs font-extrabold text-[#0f294a]">
                  Your Support Threads
                </span>
                <button
                  type="button"
                  onClick={() => openTicketComposer()}
                  className="px-2.5 py-1 rounded-lg bg-[#7c3aed] text-white text-[11px] font-black border border-[#0f294a]"
                >
                  + New Ticket
                </button>
              </div>
              <div className="flex-1 overflow-y-auto p-3 space-y-2.5">
                {loadingTickets ? (
                  <div className="py-10 text-center text-xs font-bold text-slate-400">
                    <Loader2 className="w-5 h-5 animate-spin mx-auto mb-2 text-[#7c3aed]" />
                    Loading your tickets...
                  </div>
                ) : tickets.length === 0 ? (
                  <div className="text-center py-10 px-4 text-xs text-slate-500">
                    No support tickets yet! If Penny can&apos;t find a sale&apos;s status, you can open a thread with Accounting here.
                  </div>
                ) : (
                  tickets.map((t) => {
                    const st = ticketStatusStyle(t.status)
                    const isSelected = activeTicket?.id === t.id
                    return (
                      <button
                        key={t.id}
                        type="button"
                        onClick={() => openTicketThread(t)}
                        className={`w-full text-left p-3 rounded-2xl border-2 transition space-y-1.5 ${
                          isSelected
                            ? "bg-purple-50 border-[#0f294a] shadow-[3px_3px_0px_#0f294a]"
                            : "bg-white border-slate-200 hover:border-[#0f294a]"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[11px] font-black text-[#7c3aed]">
                            {t.ticket_number}
                          </span>
                          <span className={`text-[10px] font-extrabold px-2 py-0.5 rounded-full border ${st.cls}`}>
                            {st.label}
                          </span>
                        </div>
                        <div className="text-xs font-extrabold text-[#0f294a] line-clamp-1 flex items-center gap-1.5">
                          {t.unread_by_agent && (
                            <span className="w-2 h-2 rounded-full bg-rose-500 shrink-0" />
                          )}
                          <span>{t.subject}</span>
                        </div>
                        {t.last_message_preview && (
                          <p className="text-[11px] text-slate-500 line-clamp-2">
                            {t.last_message_preview}
                          </p>
                        )}
                      </button>
                    )
                  })
                )}
              </div>
            </>
          )}
        </aside>

        {/* Right Main Panel: Either Chat with Penny OR Active Support Ticket Thread */}
        <section className="lg:col-span-8 bg-white rounded-3xl border-[3px] border-[#0f294a] shadow-[6px_6px_0px_#0f294a] flex flex-col overflow-hidden min-h-[540px] max-h-[calc(100vh-120px)]">
          {activeTicket ? (
            /* ---- SUPPORT TICKET THREAD VIEW ---- */
            <>
              <div className="px-5 py-3.5 bg-purple-50 border-b-2 border-[#0f294a] flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={() => setActiveTicket(null)}
                    className="p-1.5 rounded-xl bg-white border-2 border-[#0f294a] hover:bg-slate-100"
                    title="Back to Penny Chat"
                  >
                    <ArrowLeft className="w-4 h-4 text-[#0f294a]" />
                  </button>
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-black text-[#7c3aed]">
                        {activeTicket.ticket_number}
                      </span>
                      <span
                        className={`text-[10px] font-extrabold px-2 py-0.5 rounded-full border ${
                          ticketStatusStyle(activeTicket.status).cls
                        }`}
                      >
                        {ticketStatusStyle(activeTicket.status).label}
                      </span>
                    </div>
                    <h2 className="text-sm font-black text-[#0f294a]">{activeTicket.subject}</h2>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => openTicketThread(activeTicket)}
                  className="px-3 py-1.5 rounded-xl bg-white border-2 border-[#0f294a] text-xs font-bold text-[#0f294a] hover:bg-slate-100 flex items-center gap-1.5"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${loadingThread ? "animate-spin" : ""}`} />
                  Refresh Thread
                </button>
              </div>

              {(activeTicket.client_name || activeTicket.developer_name) && (
                <div className="px-5 py-2 bg-amber-50 border-b border-amber-200 text-xs font-semibold text-amber-950 flex flex-wrap gap-x-4 gap-y-1">
                  {activeTicket.client_name && (
                    <span>
                      Client: <strong>{activeTicket.client_name}</strong>
                    </span>
                  )}
                  {activeTicket.developer_name && (
                    <span>
                      Developer: <strong>{activeTicket.developer_name}</strong>
                    </span>
                  )}
                  {activeTicket.lrsalesid && (
                    <span>
                      Sale ID: <strong>#{activeTicket.lrsalesid}</strong>
                    </span>
                  )}
                </div>
              )}

              <div className="flex-1 overflow-y-auto p-5 space-y-3 bg-[#fafbff]">
                {loadingThread ? (
                  <div className="py-12 text-center text-xs font-bold text-slate-400">
                    <Loader2 className="w-5 h-5 animate-spin mx-auto mb-2 text-[#7c3aed]" />
                    Loading conversation...
                  </div>
                ) : (
                  ticketMessages.map((m) => {
                    const isMe = m.sender_role === "agent"
                    return (
                      <div
                        key={m.id}
                        className={`flex flex-col ${isMe ? "items-end" : "items-start"}`}
                      >
                        <div className="text-[10px] font-bold text-slate-500 mb-1 px-1">
                          {isMe ? "You" : `${m.sender_name} (Accounting)`} •{" "}
                          {new Date(m.created_at).toLocaleString()}
                        </div>
                        <div
                          className={`max-w-[82%] px-4 py-2.5 rounded-2xl border-2 text-sm whitespace-pre-wrap ${
                            isMe
                              ? "bg-[#2563eb] text-white border-[#0f294a] rounded-tr-none shadow-[3px_3px_0px_#0f294a]"
                              : "bg-white text-[#0f294a] border-[#0f294a] rounded-tl-none shadow-[3px_3px_0px_#c4b5fd]"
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
                onSubmit={handleSendThreadReply}
                className="p-3.5 bg-white border-t-2 border-[#0f294a] flex items-center gap-2"
              >
                <input
                  value={threadReply}
                  onChange={(e) => setThreadReply(e.target.value)}
                  placeholder="Write a reply to Accounting..."
                  disabled={sendingReply || activeTicket.status === "closed"}
                  className="flex-1 h-11 px-4 rounded-xl border-2 border-[#0f294a] text-sm font-medium text-[#0f294a] bg-[#f8fafc] focus:bg-white outline-none"
                />
                <button
                  type="submit"
                  disabled={sendingReply || !threadReply.trim() || activeTicket.status === "closed"}
                  className="h-11 px-5 rounded-xl bg-[#7c3aed] hover:bg-[#6d28d9] text-white font-black text-sm border-2 border-[#0f294a] shadow-[3px_3px_0px_#0f294a] disabled:opacity-50 flex items-center gap-1.5"
                >
                  {sendingReply ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
                  Send
                </button>
              </form>
            </>
          ) : (
            /* ---- CHAT WITH PENNY VIEW ---- */
            <>
              <div className="px-5 py-3 bg-[#eff6ff] border-b-2 border-[#0f294a] flex items-center justify-between">
                <div className="flex items-center gap-2.5">
                  <MessageSquare className="w-4 h-4 text-[#2563eb]" />
                  <span className="text-sm font-black text-[#0f294a]">
                    Commission Status Chat with Penny
                  </span>
                </div>
                <span className="text-[11px] font-bold text-slate-500">
                  Checks Reports, Vouchers &amp; Releases live
                </span>
              </div>

              <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-4 bg-[#f8fbff]">
                {messages.map((msg) => {
                  const isBot = msg.sender === "bot"
                  return (
                    <div
                      key={msg.id}
                      className={`flex items-start gap-3 ${isBot ? "justify-start" : "justify-end"}`}
                    >
                      {isBot && (
                        <img
                          src="/images/penny-mascot.jpg"
                          alt="Penny"
                          className="w-10 h-10 rounded-full border-2 border-[#0f294a] shadow-[2px_2px_0px_#0f294a] object-cover shrink-0 mt-0.5"
                        />
                      )}

                      <div className={`max-w-[88%] space-y-2.5 ${isBot ? "" : "items-end flex flex-col"}`}>
                        <div
                          className={`px-4 py-3 rounded-2xl border-2 text-sm leading-relaxed whitespace-pre-wrap ${
                            isBot
                              ? "bg-white text-[#0f294a] border-[#0f294a] rounded-tl-none shadow-[3px_3px_0px_#bae6fd]"
                              : "bg-[#2563eb] text-white border-[#0f294a] rounded-tr-none shadow-[3px_3px_0px_#0f294a] font-medium"
                          }`}
                        >
                          {msg.text}
                        </div>

                        {/* Rich 4-Stage Status Cards */}
                        {msg.matches && msg.matches.length > 0 && (
                          <div className="space-y-3 w-full">
                            {msg.matches.map((m) => (
                              <div
                                key={m.breakdownUuid}
                                className="bg-white rounded-2xl border-2 border-[#0f294a] shadow-[4px_4px_0px_#0f294a] p-4 space-y-3"
                              >
                                <div className="flex flex-wrap items-start justify-between gap-2">
                                  <div>
                                    <div className="text-sm font-black text-[#0f294a]">
                                      {m.client}
                                    </div>
                                    <div className="text-xs font-semibold text-slate-600">
                                      {m.developer}
                                      {m.reportNumber ? ` • Report #${m.reportNumber}` : ""}
                                      {m.voucherNumber ? ` • Voucher #${m.voucherNumber}` : ""}
                                    </div>
                                  </div>
                                  <span
                                    className={`text-xs font-black px-3 py-1 rounded-full border-2 ${toneBadgeClasses(
                                      m.overallTone
                                    )}`}
                                  >
                                    {m.overallBadge}
                                  </span>
                                </div>

                                <div className="grid grid-cols-2 gap-2 bg-[#f8fafc] rounded-xl p-2.5 border border-slate-200 text-xs">
                                  <div>
                                    <span className="text-slate-500 font-semibold block">Gross Commission</span>
                                    <strong className="text-[#0f294a] text-sm">{formatPhp(m.grossComm)}</strong>
                                  </div>
                                  <div>
                                    <span className="text-slate-500 font-semibold block">Net Commission</span>
                                    <strong className="text-emerald-700 text-sm">
                                      {m.netComm > 0 ? formatPhp(m.netComm) : "Pending computation"}
                                    </strong>
                                  </div>
                                </div>

                                {/* 4-Stage Visual Progress */}
                                <div className="space-y-2">
                                  {m.stages.map((st, idx) => (
                                    <div key={st.key} className="flex items-start gap-2.5 text-xs">
                                      <div className="mt-0.5 shrink-0">
                                        {st.state === "completed" ? (
                                          <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                                        ) : st.state === "issue" ? (
                                          <AlertCircle className="w-4 h-4 text-rose-600" />
                                        ) : st.state === "current" ? (
                                          <Clock className="w-4 h-4 text-amber-500" />
                                        ) : (
                                          <span className="w-4 h-4 rounded-full border-2 border-slate-300 inline-flex items-center justify-center text-[9px] font-bold text-slate-400">
                                            {idx + 1}
                                          </span>
                                        )}
                                      </div>
                                      <div className="min-w-0 flex-1">
                                        <div className="font-extrabold text-[#0f294a]">{st.label}</div>
                                        <div className="text-slate-600">{st.detail}</div>
                                      </div>
                                    </div>
                                  ))}
                                </div>

                                {(m.accountingRemarks || m.secretaryRemarks) && (
                                  <div className="rounded-xl bg-amber-50 border border-amber-300 px-3 py-2 text-xs text-amber-950">
                                    <strong>Accounting / Secretary Note:</strong>{" "}
                                    {m.accountingRemarks || m.secretaryRemarks}
                                  </div>
                                )}

                                <div className="pt-1 flex justify-end">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      openTicketComposer({
                                        subject: `Commission Question: ${m.client} (${m.developer})`,
                                        clientName: m.client,
                                        developerName: m.developer,
                                        lrsalesid: m.lrsalesid,
                                        initialMessage: `Hi Accounting, I checked my commission for ${m.client} (${m.developer}, Report #${m.reportNumber || "N/A"}). I would like to ask about its status: `,
                                      })
                                    }
                                    className="px-3 py-1.5 rounded-xl bg-[#fef3c7] hover:bg-amber-300 text-[#0f294a] text-xs font-extrabold border-2 border-[#0f294a] transition flex items-center gap-1.5"
                                  >
                                    <Ticket className="w-3.5 h-3.5" />
                                    Need More Help? Ask Accounting
                                  </button>
                                </div>
                              </div>
                            ))}
                          </div>
                        )}

                        {/* No status found -> 1-Click Notify Accounting Support Ticket CTA */}
                        {msg.suggestTicket && msg.suggestedSale && (
                          <div className="bg-[#fefce8] rounded-2xl border-2 border-[#0f294a] shadow-[4px_4px_0px_#0f294a] p-4 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
                            <div className="text-xs text-[#0f294a]">
                              <div className="font-black text-sm">Open a Follow-Up Ticket with Accounting</div>
                              <p className="text-slate-600 mt-0.5">
                                Accounting will be notified immediately and can reply to you right inside this thread!
                              </p>
                            </div>
                            <button
                              type="button"
                              onClick={() => openTicketComposer(msg.suggestedSale)}
                              className="shrink-0 px-4 py-2 rounded-xl bg-[#7c3aed] hover:bg-[#6d28d9] text-white text-xs font-black border-2 border-[#0f294a] shadow-[3px_3px_0px_#0f294a] active:translate-y-0.5 transition flex items-center gap-1.5"
                            >
                              <Ticket className="w-4 h-4" />
                              Notify Accounting
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  )
                })}

                {sendingChat && (
                  <div className="flex items-center gap-3">
                    <img
                      src="/images/penny-mascot.jpg"
                      alt="Penny"
                      className="w-10 h-10 rounded-full border-2 border-[#0f294a] object-cover"
                    />
                    <div className="px-4 py-2.5 rounded-2xl bg-white border-2 border-[#0f294a] text-xs font-bold text-[#0f294a] flex items-center gap-2">
                      <Loader2 className="w-4 h-4 animate-spin text-[#2563eb]" />
                      Penny is checking accounting records...
                    </div>
                  </div>
                )}

                <div ref={chatEndRef} />
              </div>

              <form
                onSubmit={handleChatSubmit}
                className="p-3.5 bg-white border-t-2 border-[#0f294a] flex items-center gap-2"
              >
                <input
                  value={chatInput}
                  onChange={(e) => setChatInput(e.target.value)}
                  placeholder="Type a client name, developer, or report # to follow up..."
                  disabled={sendingChat}
                  className="flex-1 h-11 px-4 rounded-xl border-2 border-[#0f294a] text-sm font-medium text-[#0f294a] bg-[#f8fafc] focus:bg-white outline-none"
                />
                <button
                  type="submit"
                  disabled={sendingChat || !chatInput.trim()}
                  className="h-11 px-5 rounded-xl bg-[#2563eb] hover:bg-[#1d4ed8] text-white font-black text-sm border-2 border-[#0f294a] shadow-[3px_3px_0px_#0f294a] active:translate-y-0.5 disabled:opacity-50 transition flex items-center gap-1.5"
                >
                  <Send className="w-4 h-4" />
                  Ask Penny
                </button>
              </form>
            </>
          )}
        </section>
      </main>

      {/* Create Support Ticket Modal */}
      {ticketModalOpen && (
        <div
          className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
          onClick={() => !creatingTicket && setTicketModalOpen(false)}
        >
          <div
            className="bg-white rounded-3xl border-[3px] border-[#0f294a] shadow-[8px_8px_0px_#0f294a] max-w-lg w-full p-6 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-3">
              <img
                src="/images/penny-mascot.jpg"
                alt="Penny"
                className="w-12 h-12 rounded-full border-2 border-[#0f294a] object-cover"
              />
              <div>
                <h3 className="text-base font-black text-[#0f294a]">
                  Notify Accounting (Support Thread)
                </h3>
                <p className="text-xs text-slate-500 font-medium">
                  Accounting will see your inquiry and reply right here in your Tickets tab!
                </p>
              </div>
            </div>

            <form onSubmit={handleCreateTicket} className="space-y-3">
              <div>
                <label className="block text-xs font-extrabold text-[#0f294a] mb-1">Subject</label>
                <input
                  required
                  value={ticketSubject}
                  onChange={(e) => setTicketSubject(e.target.value)}
                  className="w-full h-10 px-3 rounded-xl border-2 border-[#0f294a] text-sm font-medium"
                />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div>
                  <label className="block text-xs font-extrabold text-[#0f294a] mb-1">
                    Client Name
                  </label>
                  <input
                    value={ticketClient}
                    onChange={(e) => setTicketClient(e.target.value)}
                    placeholder="e.g. Juan Dela Cruz"
                    className="w-full h-10 px-3 rounded-xl border-2 border-slate-300 focus:border-[#0f294a] text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs font-extrabold text-[#0f294a] mb-1">
                    Developer
                  </label>
                  <input
                    value={ticketDeveloper}
                    onChange={(e) => setTicketDeveloper(e.target.value)}
                    placeholder="e.g. VCDU Realty"
                    className="w-full h-10 px-3 rounded-xl border-2 border-slate-300 focus:border-[#0f294a] text-sm"
                  />
                </div>
              </div>
              <div>
                <label className="block text-xs font-extrabold text-[#0f294a] mb-1">
                  Message to Accounting <span className="text-rose-500">*</span>
                </label>
                <textarea
                  required
                  rows={4}
                  value={ticketInitialMsg}
                  onChange={(e) => setTicketInitialMsg(e.target.value)}
                  placeholder="Include reservation date, project, or any details to help Accounting check faster..."
                  className="w-full p-3 rounded-xl border-2 border-[#0f294a] text-sm"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  disabled={creatingTicket}
                  onClick={() => setTicketModalOpen(false)}
                  className="px-4 py-2 rounded-xl border-2 border-[#0f294a] text-xs font-bold text-[#0f294a] bg-white hover:bg-slate-100"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={creatingTicket}
                  className="px-5 py-2 rounded-xl bg-[#7c3aed] hover:bg-[#6d28d9] text-white text-xs font-black border-2 border-[#0f294a] shadow-[3px_3px_0px_#0f294a] flex items-center gap-1.5"
                >
                  {creatingTicket ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <Send className="w-3.5 h-3.5" />
                  )}
                  Send Ticket to Accounting
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  )
}
