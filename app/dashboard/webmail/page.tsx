"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import Link from "next/link"
import {
  Mail,
  Inbox,
  Send,
  FileEdit,
  Trash2,
  AlertOctagon,
  Folder,
  PenSquare,
  RefreshCw,
  Search,
  Star,
  Paperclip,
  Reply,
  ReplyAll,
  Forward,
  MailOpen,
  Download,
  Loader2,
  Lock,
  ChevronLeft,
  ChevronRight,
  X,
  Save,
  ArrowLeft,
  CheckCircle2,
  Tag,
  Plus,
  Check,
} from "lucide-react"
import { toast } from "sonner"
import { supabase } from "@/lib/supabase/client"
import { useAuth } from "@/contexts/auth-context"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { Badge } from "@/components/ui/badge"
import { EmailTagInput } from "@/components/email-tag-input"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog"
import { cn } from "@/lib/utils"

interface FolderItem {
  path: string
  name: string
  label: string
  role: "inbox" | "drafts" | "sent" | "junk" | "trash" | "custom"
  order: number
  total: number
  unseen: number
}

interface AddressEntry {
  name: string
  address: string
}

interface MessageSummary {
  uid: number
  subject: string
  from: AddressEntry[]
  to: AddressEntry[]
  date: string
  seen: boolean
  flagged: boolean
  answered: boolean
  draft: boolean
  size: number
  hasAttachments: boolean
}

interface AttachmentMeta {
  index: number
  filename: string
  contentType: string
  size: number
  contentDisposition: string
  cid: string | null
}

interface FullMessage {
  uid: number
  folder: string
  messageId: string
  inReplyTo: string
  references: string
  subject: string
  from: AddressEntry[]
  to: AddressEntry[]
  cc: AddressEntry[]
  replyTo: AddressEntry[]
  date: string
  seen: boolean
  flagged: boolean
  draft: boolean
  html: string
  text: string
  attachments: AttachmentMeta[]
}

interface ComposeAttachment {
  filename: string
  content: string // base64
  contentType: string
  size: number
}

function formatAddressDisplay(list?: AddressEntry[]): string {
  if (!list || list.length === 0) return "(Unknown)"
  return list
    .map((a) => (a.name ? `${a.name} <${a.address}>` : a.address))
    .join(", ")
}

function formatShortSender(list?: AddressEntry[]): string {
  if (!list || list.length === 0) return "(No sender)"
  const first = list[0]
  return first.name || first.address || "(Unknown)"
}

function formatMessageDate(iso?: string): string {
  if (!iso) return ""
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ""
  const now = new Date()
  const isSameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  if (isSameDay) {
    return d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })
  }
  const isSameYear = d.getFullYear() === now.getFullYear()
  if (isSameYear) {
    return d.toLocaleDateString("en-US", { month: "short", day: "numeric" })
  }
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "2-digit" })
}

function formatFullDate(iso?: string): string {
  if (!iso) return ""
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ""
  return d.toLocaleString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  })
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function buildSandboxedEmailHtml(rawHtml: string): string {
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<base target="_blank" />
<style>
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    font-size: 14px;
    line-height: 1.55;
    color: #1e293b;
    margin: 0;
    padding: 16px;
    background: #ffffff;
    word-wrap: break-word;
    overflow-wrap: break-word;
  }
  img { max-width: 100%; height: auto; }
  a { color: #2563eb; }
  pre, code { white-space: pre-wrap; max-width: 100%; }
  table { max-width: 100%; }
  blockquote {
    border-left: 3px solid #cbd5e1;
    margin: 8px 0;
    padding-left: 12px;
    color: #475569;
  }
</style>
</head>
<body>${rawHtml}</body>
</html>`
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

function textToHtml(text: string): string {
  return `<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-size: 14px; line-height: 1.6; color: #1e293b;">${escapeHtml(text).replace(/\n/g, "<br/>")}</div>`
}

interface WebmailLabel {
  id: string
  name: string
  color: string
}

interface WebmailLabelAssignment {
  id: string
  folder: string
  uid: number
  label_id: string
}

const LABEL_COLOR_MAP: Record<string, { dot: string; pill: string }> = {
  blue: { dot: "bg-blue-500", pill: "bg-blue-100 text-blue-800 border-blue-200" },
  emerald: { dot: "bg-emerald-500", pill: "bg-emerald-100 text-emerald-800 border-emerald-200" },
  amber: { dot: "bg-amber-500", pill: "bg-amber-100 text-amber-800 border-amber-200" },
  rose: { dot: "bg-rose-500", pill: "bg-rose-100 text-rose-800 border-rose-200" },
  purple: { dot: "bg-purple-500", pill: "bg-purple-100 text-purple-800 border-purple-200" },
  teal: { dot: "bg-teal-500", pill: "bg-teal-100 text-teal-800 border-teal-200" },
  slate: { dot: "bg-slate-500", pill: "bg-slate-100 text-slate-700 border-slate-200" },
}

const LABEL_COLOR_KEYS = Object.keys(LABEL_COLOR_MAP)

export default function HostingerWebmailPage() {
  const { user, profile, loading: authLoading } = useAuth()
  const userId = user?.id ?? null

  // Access check
  const [checkingAccess, setCheckingAccess] = useState(true)
  const [hasAccess, setHasAccess] = useState(false)
  const [accountEmail, setAccountEmail] = useState("")
  const [accountName, setAccountName] = useState("")

  // Folders & messages
  const [folders, setFolders] = useState<FolderItem[]>([])
  const [loadingFolders, setLoadingFolders] = useState(false)
  const [activeFolder, setActiveFolder] = useState("INBOX")

  const [messages, setMessages] = useState<MessageSummary[]>([])
  const [loadingMessages, setLoadingMessages] = useState(false)
  const [page, setPage] = useState(1)
  const [totalPages, setTotalPages] = useState(1)
  const [totalMessages, setTotalMessages] = useState(0)
  const [searchInput, setSearchInput] = useState("")
  const [activeQuery, setActiveQuery] = useState("")
  const [unreadOnly, setUnreadOnly] = useState(false)

  // Labels (Gmail-style per-user email tags)
  const [labels, setLabels] = useState<WebmailLabel[]>([])
  const [labelAssignments, setLabelAssignments] = useState<WebmailLabelAssignment[]>([])
  const [activeLabelId, setActiveLabelId] = useState<string | null>(null)
  const [creatingLabel, setCreatingLabel] = useState(false)
  const [newLabelName, setNewLabelName] = useState("")
  const [newLabelColor, setNewLabelColor] = useState("blue")
  const [labelPickerOpen, setLabelPickerOpen] = useState(false)

  // Selected email reading pane
  const [selectedUid, setSelectedUid] = useState<number | null>(null)
  const [selectedMessage, setSelectedMessage] = useState<FullMessage | null>(null)
  const [loadingDetail, setLoadingDetail] = useState(false)
  const [actionBusy, setActionBusy] = useState(false)
  const [downloadingIndex, setDownloadingIndex] = useState<number | null>(null)

  // Compose / Reply / Draft modal
  const [composeOpen, setComposeOpen] = useState(false)
  const [composeTitle, setComposeTitle] = useState("New Message")
  const [composeTo, setComposeTo] = useState("")
  const [composeCc, setComposeCc] = useState("")
  const [composeBcc, setComposeBcc] = useState("")
  const [showCcBcc, setShowCcBcc] = useState(false)
  const [composeSubject, setComposeSubject] = useState("")
  const [composeBody, setComposeBody] = useState("")
  const [composeInReplyTo, setComposeInReplyTo] = useState("")
  const [composeReferences, setComposeReferences] = useState("")
  const [composeDraftUid, setComposeDraftUid] = useState<number | null>(null)
  const [composeDraftFolder, setComposeDraftFolder] = useState<string | null>(null)
  const [composeAttachments, setComposeAttachments] = useState<ComposeAttachment[]>([])
  const [isSending, setIsSending] = useState(false)
  const [isSavingDraft, setIsSavingDraft] = useState(false)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const getAuthHeaders = useCallback(async () => {
    const {
      data: { session },
    } = await supabase.auth.getSession()
    const headers: Record<string, string> = {}
    if (session?.access_token) {
      headers.Authorization = `Bearer ${session.access_token}`
    }
    return headers
  }, [])

  const loadLabels = useCallback(async () => {
    try {
      const headers = await getAuthHeaders()
      const res = await fetch("/api/webmail/labels", { headers })
      if (!res.ok) return
      const data = await res.json().catch(() => ({}))
      if (Array.isArray(data.labels)) setLabels(data.labels)
      if (Array.isArray(data.assignments)) setLabelAssignments(data.assignments)
    } catch {
      // ignore
    }
  }, [getAuthHeaders])

  const handleCreateLabel = async (e: React.FormEvent) => {
    e.preventDefault()
    const name = newLabelName.trim()
    if (!name) return
    try {
      const headers = { ...(await getAuthHeaders()), "Content-Type": "application/json" }
      const res = await fetch("/api/webmail/labels", {
        method: "POST",
        headers,
        body: JSON.stringify({ action: "create_label", name, color: newLabelColor }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        toast.error(data.error || "Failed to create label")
        return
      }
      if (data.label) {
        setLabels((prev) => [...prev, data.label])
        setNewLabelName("")
        setCreatingLabel(false)
        toast.success(`Label "${data.label.name}" created`)
      }
    } catch {
      toast.error("Failed to create label")
    }
  }

  const handleDeleteLabel = async (label: WebmailLabel) => {
    if (!window.confirm(`Delete label "${label.name}"?`)) return
    try {
      const headers = await getAuthHeaders()
      const res = await fetch(`/api/webmail/labels?id=${encodeURIComponent(label.id)}`, {
        method: "DELETE",
        headers,
      })
      if (!res.ok) {
        toast.error("Failed to delete label")
        return
      }
      setLabels((prev) => prev.filter((l) => l.id !== label.id))
      setLabelAssignments((prev) => prev.filter((a) => a.label_id !== label.id))
      if (activeLabelId === label.id) setActiveLabelId(null)
      toast.success(`Deleted label "${label.name}"`)
    } catch {
      toast.error("Failed to delete label")
    }
  }

  const handleToggleMessageLabel = async (folder: string, uid: number, labelId: string) => {
    try {
      const headers = { ...(await getAuthHeaders()), "Content-Type": "application/json" }
      const res = await fetch("/api/webmail/labels", {
        method: "POST",
        headers,
        body: JSON.stringify({ action: "toggle_message_label", folder, uid, labelId }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        toast.error(data.error || "Failed to update label")
        return
      }
      if (data.added && data.assignment) {
        setLabelAssignments((prev) => [...prev, data.assignment])
      } else {
        setLabelAssignments((prev) =>
          prev.filter((a) => !(a.folder === folder && Number(a.uid) === Number(uid) && a.label_id === labelId))
        )
      }
    } catch {
      toast.error("Failed to update label")
    }
  }

  const getMessageLabels = useCallback(
    (folder: string, uid: number): WebmailLabel[] => {
      const labelIds = new Set(
        labelAssignments
          .filter((a) => a.folder === folder && Number(a.uid) === Number(uid))
          .map((a) => a.label_id)
      )
      return labels.filter((l) => labelIds.has(l.id))
    },
    [labelAssignments, labels]
  )

  const displayedMessages = useMemo(() => {
    if (!activeLabelId) return messages
    const matchingUids = new Set(
      labelAssignments
        .filter((a) => a.folder === activeFolder && a.label_id === activeLabelId)
        .map((a) => Number(a.uid))
    )
    return messages.filter((m) => matchingUids.has(Number(m.uid)))
  }, [messages, activeLabelId, labelAssignments, activeFolder])

  const activeLabelObj = useMemo(
    () => labels.find((l) => l.id === activeLabelId) || null,
    [labels, activeLabelId]
  )

  useEffect(() => {
    if (hasAccess) {
      loadLabels()
    }
  }, [hasAccess, loadLabels])

  useEffect(() => {
    setLabelPickerOpen(false)
  }, [selectedUid, activeFolder])

  // 1. Verify access to Hostinger Webmail. Keyed on the user id (not the user object) and
  // only the first check shows the full-page loader, so returning to the tab doesn't reload.
  useEffect(() => {
    if (authLoading) return
    if (!userId) {
      setCheckingAccess(false)
      setHasAccess(false)
      return
    }

    let cancelled = false
    const check = async () => {
      try {
        const headers = await getAuthHeaders()
        const res = await fetch("/api/webmail/access", { headers })
        const data = await res.json().catch(() => ({}))
        if (!cancelled) {
          setHasAccess(Boolean(data?.allowed))
          setAccountEmail(data?.email || "")
          setAccountName(data?.displayName || "")
        }
      } catch {
        if (!cancelled) setHasAccess(false)
      } finally {
        if (!cancelled) setCheckingAccess(false)
      }
    }
    check()
    return () => {
      cancelled = true
    }
  }, [authLoading, userId, getAuthHeaders])

  // 2. Fetch folders
  const fetchFolders = useCallback(async () => {
    setLoadingFolders(true)
    try {
      const headers = await getAuthHeaders()
      const res = await fetch("/api/webmail/folders", { headers })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || "Failed to load folders")
      setFolders(data.folders || [])
      if (data.email) setAccountEmail(data.email)
      if (data.displayName) setAccountName(data.displayName)
    } catch (err: any) {
      toast.error(err?.message || "Could not connect to Hostinger mailbox")
    } finally {
      setLoadingFolders(false)
    }
  }, [getAuthHeaders])

  // 3. Fetch messages in active folder
  const fetchMessages = useCallback(
    async (folderPath: string, pageNum: number, query: string, onlyUnread: boolean) => {
      setLoadingMessages(true)
      try {
        const headers = await getAuthHeaders()
        const params = new URLSearchParams({
          folder: folderPath,
          page: String(pageNum),
          limit: "25",
        })
        if (query) params.set("q", query)
        if (onlyUnread) params.set("unreadOnly", "true")

        const res = await fetch(`/api/webmail/messages?${params.toString()}`, { headers })
        const data = await res.json()
        if (!res.ok) throw new Error(data.error || "Failed to load messages")
        setMessages(data.messages || [])
        setTotalPages(data.totalPages || 1)
        setTotalMessages(data.total || 0)
      } catch (err: any) {
        toast.error(err?.message || "Failed to fetch emails")
      } finally {
        setLoadingMessages(false)
      }
    },
    [getAuthHeaders]
  )

  useEffect(() => {
    if (hasAccess) {
      fetchFolders()
    }
  }, [hasAccess, fetchFolders])

  useEffect(() => {
    if (hasAccess) {
      fetchMessages(activeFolder, page, activeQuery, unreadOnly)
    }
  }, [hasAccess, activeFolder, page, activeQuery, unreadOnly, fetchMessages])

  // 4. Open a single message
  const openMessage = async (msg: MessageSummary) => {
    setSelectedUid(msg.uid)
    setLoadingDetail(true)
    try {
      const headers = await getAuthHeaders()
      const res = await fetch(
        `/api/webmail/messages/${msg.uid}?folder=${encodeURIComponent(activeFolder)}`,
        { headers }
      )
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || "Failed to load email")
      setSelectedMessage(data.message)

      // Update local read state + folder unread count
      if (!msg.seen) {
        setMessages((prev) =>
          prev.map((m) => (m.uid === msg.uid ? { ...m, seen: true } : m))
        )
        setFolders((prev) =>
          prev.map((f) =>
            f.path === activeFolder ? { ...f, unseen: Math.max(0, f.unseen - 1) } : f
          )
        )
      }
    } catch (err: any) {
      toast.error(err?.message || "Failed to open email")
    } finally {
      setLoadingDetail(false)
    }
  }

  // Message actions (star, mark read/unread, trash/delete)
  const performMessageAction = async (
    uid: number,
    action: "markRead" | "markUnread" | "star" | "unstar" | "trash" | "delete"
  ) => {
    setActionBusy(true)
    try {
      const headers = await getAuthHeaders()
      const res = await fetch(`/api/webmail/messages/${uid}`, {
        method: "PATCH",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ folder: activeFolder, action }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || "Action failed")

      if (action === "star" || action === "unstar") {
        const flagged = action === "star"
        setMessages((prev) => prev.map((m) => (m.uid === uid ? { ...m, flagged } : m)))
        if (selectedMessage?.uid === uid) {
          setSelectedMessage((prev) => (prev ? { ...prev, flagged } : prev))
        }
      } else if (action === "markRead" || action === "markUnread") {
        const seen = action === "markRead"
        setMessages((prev) => prev.map((m) => (m.uid === uid ? { ...m, seen } : m)))
        if (selectedMessage?.uid === uid) {
          setSelectedMessage((prev) => (prev ? { ...prev, seen } : prev))
        }
        setFolders((prev) =>
          prev.map((f) =>
            f.path === activeFolder
              ? { ...f, unseen: Math.max(0, f.unseen + (seen ? -1 : 1)) }
              : f
          )
        )
        toast.success(seen ? "Marked as read" : "Marked as unread")
      } else if (action === "trash" || action === "delete") {
        setMessages((prev) => prev.filter((m) => m.uid !== uid))
        if (selectedUid === uid) {
          setSelectedUid(null)
          setSelectedMessage(null)
        }
        toast.success(action === "delete" ? "Deleted permanently" : "Moved to Trash")
        fetchFolders()
      }
    } catch (err: any) {
      toast.error(err?.message || "Failed to update message")
    } finally {
      setActionBusy(false)
    }
  }

  // Download attachment
  const handleDownloadAttachment = async (att: AttachmentMeta) => {
    if (!selectedMessage) return
    setDownloadingIndex(att.index)
    try {
      const headers = await getAuthHeaders()
      const res = await fetch(
        `/api/webmail/messages/${selectedMessage.uid}/attachment?folder=${encodeURIComponent(
          selectedMessage.folder
        )}&index=${att.index}`,
        { headers }
      )
      if (!res.ok) throw new Error("Download failed")
      const blob = await res.blob()
      const url = URL.createObjectURL(blob)
      const a = document.createElement("a")
      a.href = url
      a.download = att.filename || "attachment"
      document.body.appendChild(a)
      a.click()
      a.remove()
      URL.revokeObjectURL(url)
    } catch (err: any) {
      toast.error(err?.message || "Could not download attachment")
    } finally {
      setDownloadingIndex(null)
    }
  }

  // Open Compose Modal helpers
  const openNewCompose = () => {
    setComposeTitle("New Message")
    setComposeTo("")
    setComposeCc("")
    setComposeBcc("")
    setShowCcBcc(false)
    setComposeSubject("")
    setComposeBody("")
    setComposeInReplyTo("")
    setComposeReferences("")
    setComposeDraftUid(null)
    setComposeDraftFolder(null)
    setComposeAttachments([])
    setComposeOpen(true)
  }

  const openReply = (replyAll: boolean) => {
    if (!selectedMessage) return
    const replyTarget =
      selectedMessage.replyTo.length > 0 ? selectedMessage.replyTo : selectedMessage.from
    const toList = replyTarget.map((a) => a.address).filter(Boolean)

    let ccList: string[] = []
    if (replyAll) {
      const myEmail = accountEmail.toLowerCase()
      ccList = [...selectedMessage.to, ...selectedMessage.cc]
        .map((a) => a.address)
        .filter((addr) => addr && addr.toLowerCase() !== myEmail && !toList.includes(addr))
    }

    const subj = /^re:/i.test(selectedMessage.subject)
      ? selectedMessage.subject
      : `Re: ${selectedMessage.subject}`
    const quoted = `\n\n--- On ${formatFullDate(selectedMessage.date)}, ${formatAddressDisplay(
      selectedMessage.from
    )} wrote: ---\n${selectedMessage.text || ""}`

    setComposeTitle(replyAll ? "Reply All" : "Reply")
    setComposeTo(toList.join(", "))
    setComposeCc(ccList.join(", "))
    setComposeBcc("")
    setShowCcBcc(ccList.length > 0)
    setComposeSubject(subj)
    setComposeBody(quoted)
    setComposeInReplyTo(selectedMessage.messageId || "")
    setComposeReferences(
      [selectedMessage.references, selectedMessage.messageId].filter(Boolean).join(" ")
    )
    setComposeDraftUid(null)
    setComposeDraftFolder(null)
    setComposeAttachments([])
    setComposeOpen(true)
  }

  const openForward = () => {
    if (!selectedMessage) return
    const subj = /^fwd:/i.test(selectedMessage.subject)
      ? selectedMessage.subject
      : `Fwd: ${selectedMessage.subject}`
    const forwarded = `\n\n---------- Forwarded message ----------\nFrom: ${formatAddressDisplay(
      selectedMessage.from
    )}\nDate: ${formatFullDate(selectedMessage.date)}\nSubject: ${
      selectedMessage.subject
    }\nTo: ${formatAddressDisplay(selectedMessage.to)}\n\n${selectedMessage.text || ""}`

    setComposeTitle("Forward Message")
    setComposeTo("")
    setComposeCc("")
    setComposeBcc("")
    setShowCcBcc(false)
    setComposeSubject(subj)
    setComposeBody(forwarded)
    setComposeInReplyTo("")
    setComposeReferences("")
    setComposeDraftUid(null)
    setComposeDraftFolder(null)
    setComposeAttachments([])
    setComposeOpen(true)
  }

  const openEditDraft = () => {
    if (!selectedMessage) return
    setComposeTitle("Edit Draft")
    setComposeTo(selectedMessage.to.map((a) => a.address).join(", "))
    setComposeCc(selectedMessage.cc.map((a) => a.address).join(", "))
    setComposeBcc("")
    setShowCcBcc(selectedMessage.cc.length > 0)
    setComposeSubject(
      selectedMessage.subject === "(No subject)" ? "" : selectedMessage.subject
    )
    setComposeBody(selectedMessage.text || "")
    setComposeInReplyTo(selectedMessage.inReplyTo || "")
    setComposeReferences(selectedMessage.references || "")
    setComposeDraftUid(selectedMessage.uid)
    setComposeDraftFolder(selectedMessage.folder)
    setComposeAttachments([])
    setComposeOpen(true)
  }

  const handleFilePick = async (files: FileList | null) => {
    if (!files || files.length === 0) return
    const maxBytes = 10 * 1024 * 1024
    const nextList: ComposeAttachment[] = []

    for (const file of Array.from(files)) {
      if (file.size > maxBytes) {
        toast.error(`${file.name} exceeds 10 MB limit`)
        continue
      }
      const base64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => {
          const result = String(reader.result || "")
          const commaIdx = result.indexOf(",")
          resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result)
        }
        reader.onerror = reject
        reader.readAsDataURL(file)
      })
      nextList.push({
        filename: file.name,
        content: base64,
        contentType: file.type || "application/octet-stream",
        size: file.size,
      })
    }

    setComposeAttachments((prev) => [...prev, ...nextList])
    if (fileInputRef.current) fileInputRef.current.value = ""
  }

  const handleSendEmail = async () => {
    if (!composeTo.trim()) {
      toast.error("Please enter at least one recipient in To")
      return
    }
    setIsSending(true)
    try {
      const headers = await getAuthHeaders()
      const res = await fetch("/api/webmail/send", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          to: composeTo.trim(),
          cc: composeCc.trim() || undefined,
          bcc: composeBcc.trim() || undefined,
          subject: composeSubject.trim() || "(No subject)",
          text: composeBody,
          html: textToHtml(composeBody),
          inReplyTo: composeInReplyTo || undefined,
          references: composeReferences || undefined,
          draftUid: composeDraftUid,
          draftFolder: composeDraftFolder,
          attachments: composeAttachments.map((a) => ({
            filename: a.filename,
            content: a.content,
            contentType: a.contentType,
          })),
        }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || "Failed to send email")

      toast.success("Email sent successfully")
      setComposeOpen(false)
      if (composeDraftUid && selectedUid === composeDraftUid) {
        setSelectedUid(null)
        setSelectedMessage(null)
      }
      fetchFolders()
      fetchMessages(activeFolder, page, activeQuery, unreadOnly)
    } catch (err: any) {
      toast.error(err?.message || "Failed to send email")
    } finally {
      setIsSending(false)
    }
  }

  const handleSaveDraft = async () => {
    setIsSavingDraft(true)
    try {
      const headers = await getAuthHeaders()
      const res = await fetch("/api/webmail/drafts", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          to: composeTo.trim(),
          cc: composeCc.trim() || undefined,
          bcc: composeBcc.trim() || undefined,
          subject: composeSubject.trim() || "(No subject)",
          text: composeBody,
          html: textToHtml(composeBody),
          inReplyTo: composeInReplyTo || undefined,
          references: composeReferences || undefined,
          draftUid: composeDraftUid,
          draftFolder: composeDraftFolder,
          attachments: composeAttachments.map((a) => ({
            filename: a.filename,
            content: a.content,
            contentType: a.contentType,
          })),
        }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || "Failed to save draft")

      toast.success("Draft saved to Hostinger Drafts")
      setComposeOpen(false)
      fetchFolders()
      if (activeFolderMeta?.role === "drafts") {
        fetchMessages(activeFolder, page, activeQuery, unreadOnly)
      }
    } catch (err: any) {
      toast.error(err?.message || "Failed to save draft")
    } finally {
      setIsSavingDraft(false)
    }
  }

  const activeFolderMeta = useMemo(
    () => folders.find((f) => f.path === activeFolder),
    [folders, activeFolder]
  )

  const dashboardHref =
    profile?.role === "super_admin"
      ? "/dashboard/super-admin"
      : profile?.role === "admin"
        ? "/dashboard/admin"
        : profile?.role === "secretary"
          ? "/dashboard/secretary"
          : "/dashboard"

  const getFolderIcon = (role: FolderItem["role"]) => {
    switch (role) {
      case "inbox":
        return Inbox
      case "drafts":
        return FileEdit
      case "sent":
        return Send
      case "junk":
        return AlertOctagon
      case "trash":
        return Trash2
      default:
        return Folder
    }
  }

  // Loading state
  if (authLoading || checkingAccess) {
    return (
      <div className="min-h-[calc(100vh-4rem)] flex items-center justify-center bg-slate-50">
        <div className="text-center space-y-3">
          <Loader2 className="h-9 w-9 animate-spin text-[#3c8dbc] mx-auto" />
          <p className="text-sm text-slate-600">Connecting to Hostinger Webmail...</p>
        </div>
      </div>
    )
  }

  // Restricted screen for non-configured accounts
  if (!user || !hasAccess) {
    return (
      <div className="min-h-[calc(100vh-4rem)] flex items-center justify-center bg-slate-50 px-4">
        <div className="max-w-md w-full bg-white rounded-2xl border border-slate-200 shadow-sm p-8 text-center space-y-4">
          <div className="mx-auto w-12 h-12 rounded-full bg-slate-100 flex items-center justify-center">
            <Lock className="h-6 w-6 text-[#001f3f]" />
          </div>
          <h1 className="text-xl font-bold text-[#001f3f]">Hostinger Webmail Access Restricted</h1>
          <p className="text-sm text-slate-600 leading-relaxed">
            This email portal is only accessible to authorized team accounts with configured
            Hostinger email credentials. Please contact your system administrator if you need access.
          </p>
          <Button asChild className="bg-[#001f3f] hover:bg-[#003366] text-white">
            <Link href={dashboardHref}>Back to Dashboard</Link>
          </Button>
        </div>
      </div>
    )
  }

  return (
    <div className="h-[calc(100vh-4rem)] bg-slate-100 flex flex-col overflow-hidden">
      {/* Top Webmail Bar */}
      <div className="bg-white border-b border-slate-200 px-4 py-2.5 flex items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-8 h-8 rounded-lg bg-[#001f3f] text-white flex items-center justify-center shrink-0">
            <Mail className="h-4 w-4" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h1 className="text-sm font-bold text-[#001f3f] truncate">Hostinger Webmail</h1>
              <Badge
                variant="outline"
                className="text-[11px] border-emerald-200 bg-emerald-50 text-emerald-700 font-medium hidden sm:inline-flex items-center gap-1"
              >
                <CheckCircle2 className="h-3 w-3" />
                Connected
              </Badge>
            </div>
            <p className="text-xs text-slate-500 truncate">{accountEmail}</p>
          </div>
        </div>

        {/* Search Form */}
        <form
          onSubmit={(e) => {
            e.preventDefault()
            setPage(1)
            setActiveQuery(searchInput.trim())
          }}
          className="flex-1 max-w-md flex items-center gap-1.5"
        >
          <div className="relative flex-1">
            <Search className="h-4 w-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <Input
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder={`Search in ${activeFolderMeta?.label || activeFolder}...`}
              className="h-9 pl-9 pr-8 text-sm bg-slate-50 border-slate-200 focus:bg-white"
            />
            {searchInput && (
              <button
                type="button"
                onClick={() => {
                  setSearchInput("")
                  setActiveQuery("")
                  setPage(1)
                }}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
          <Button type="submit" size="sm" variant="outline" className="h-9 px-3 shrink-0">
            Search
          </Button>
        </form>

        <div className="flex items-center gap-2 shrink-0">
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => {
              fetchFolders()
              fetchMessages(activeFolder, page, activeQuery, unreadOnly)
            }}
            disabled={loadingMessages || loadingFolders}
            className="h-9"
          >
            <RefreshCw
              className={cn("h-4 w-4", (loadingMessages || loadingFolders) && "animate-spin")}
            />
            <span className="hidden md:inline ml-1.5">Sync</span>
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={openNewCompose}
            className="h-9 bg-[#001f3f] hover:bg-[#003366] text-white"
          >
            <PenSquare className="h-4 w-4 mr-1.5" />
            Compose
          </Button>
        </div>
      </div>

      {/* Main 3-Pane Workspace */}
      <div className="flex-1 flex min-h-0 overflow-hidden">
        {/* Pane 1: Folders Sidebar */}
        <aside className="w-52 lg:w-56 bg-white border-r border-slate-200 flex flex-col shrink-0 overflow-y-auto p-3 space-y-1">
          <div className="px-2 pb-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            Mailboxes
          </div>

          {loadingFolders && folders.length === 0 ? (
            <div className="p-4 text-center text-xs text-slate-400">
              <Loader2 className="h-4 w-4 animate-spin mx-auto mb-1" />
              Loading folders...
            </div>
          ) : (
            folders.map((folder) => {
              const Icon = getFolderIcon(folder.role)
              const isActive = folder.path === activeFolder
              return (
                <button
                  key={folder.path}
                  type="button"
                  onClick={() => {
                    setActiveFolder(folder.path)
                    setPage(1)
                    setSelectedUid(null)
                    setSelectedMessage(null)
                  }}
                  className={cn(
                    "w-full flex items-center justify-between gap-2 px-3 py-2 rounded-lg text-sm transition-colors text-left",
                    isActive
                      ? "bg-[#001f3f] text-white font-medium shadow-sm"
                      : "text-slate-700 hover:bg-slate-100"
                  )}
                >
                  <span className="flex items-center gap-2.5 min-w-0">
                    <Icon
                      className={cn(
                        "h-4 w-4 shrink-0",
                        isActive ? "text-sky-300" : "text-slate-500"
                      )}
                    />
                    <span className="truncate">{folder.label}</span>
                  </span>
                  {folder.unseen > 0 ? (
                    <span
                      className={cn(
                        "text-[11px] font-semibold px-1.5 py-0.5 rounded-full shrink-0",
                        isActive ? "bg-sky-400/25 text-white" : "bg-blue-100 text-[#001f3f]"
                      )}
                    >
                      {folder.unseen}
                    </span>
                  ) : folder.total > 0 ? (
                    <span
                      className={cn(
                        "text-[11px] shrink-0",
                        isActive ? "text-slate-300" : "text-slate-400"
                      )}
                    >
                      {folder.total}
                    </span>
                  ) : null}
                </button>
              )
            })
          )}

          {/* Labels Section */}
          <div className="pt-4 mt-3 border-t border-slate-200">
            <div className="flex items-center justify-between px-2.5 pb-1.5">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                Labels
              </span>
              <button
                type="button"
                onClick={() => setCreatingLabel((v) => !v)}
                className="p-0.5 rounded text-slate-400 hover:text-[#001f3f] hover:bg-slate-200/70"
                title="Create new label"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            </div>

            {creatingLabel && (
              <form
                onSubmit={handleCreateLabel}
                className="mb-2 p-2 rounded-lg bg-white border border-slate-200 shadow-sm space-y-2"
              >
                <input
                  value={newLabelName}
                  onChange={(e) => setNewLabelName(e.target.value)}
                  placeholder="Label name..."
                  autoFocus
                  className="w-full h-7 px-2 text-xs border border-slate-300 rounded outline-none focus:border-[#3c8dbc]"
                />
                <div className="flex items-center justify-between gap-1">
                  <div className="flex items-center gap-1">
                    {LABEL_COLOR_KEYS.map((c) => (
                      <button
                        key={c}
                        type="button"
                        onClick={() => setNewLabelColor(c)}
                        className={cn(
                          "w-4 h-4 rounded-full transition-transform",
                          LABEL_COLOR_MAP[c].dot,
                          newLabelColor === c ? "ring-2 ring-offset-1 ring-[#001f3f] scale-110" : "opacity-70 hover:opacity-100"
                        )}
                      />
                    ))}
                  </div>
                  <button
                    type="submit"
                    className="px-2 py-0.5 rounded bg-[#001f3f] text-white text-[11px] font-medium hover:bg-[#003366]"
                  >
                    Add
                  </button>
                </div>
              </form>
            )}

            <div className="space-y-0.5">
              {labels.map((lbl) => {
                const style = LABEL_COLOR_MAP[lbl.color] || LABEL_COLOR_MAP.blue
                const countInFolder = labelAssignments.filter(
                  (a) => a.folder === activeFolder && a.label_id === lbl.id
                ).length
                const isSelected = activeLabelId === lbl.id
                return (
                  <div
                    key={lbl.id}
                    className={cn(
                      "group flex items-center justify-between gap-1.5 px-2.5 py-1.5 rounded-lg text-xs cursor-pointer transition-colors",
                      isSelected
                        ? "bg-[#001f3f] text-white font-semibold"
                        : "text-slate-700 hover:bg-slate-200/70"
                    )}
                    onClick={() => setActiveLabelId(isSelected ? null : lbl.id)}
                  >
                    <span className="flex items-center gap-2 min-w-0">
                      <span className={cn("w-2.5 h-2.5 rounded-full shrink-0", style.dot)} />
                      <span className="truncate">{lbl.name}</span>
                    </span>
                    <div className="flex items-center gap-1 shrink-0">
                      {countInFolder > 0 && (
                        <span
                          className={cn(
                            "text-[10px] font-semibold px-1.5 py-0.2 rounded-full",
                            isSelected ? "bg-white/20 text-white" : "bg-slate-200 text-slate-600"
                          )}
                        >
                          {countInFolder}
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation()
                          handleDeleteLabel(lbl)
                        }}
                        className={cn(
                          "opacity-0 group-hover:opacity-100 p-0.5 rounded transition-opacity",
                          isSelected ? "hover:bg-white/20 text-white" : "hover:bg-red-100 text-slate-400 hover:text-red-600"
                        )}
                        title={`Delete "${lbl.name}"`}
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        </aside>

        {/* Pane 2: Message List */}
        <section
          className={cn(
            "w-full md:w-80 lg:w-96 bg-white border-r border-slate-200 flex flex-col shrink-0 min-h-0",
            selectedUid !== null && "hidden md:flex"
          )}
        >
          {/* List Subheader */}
          <div className="px-3 py-2 border-b border-slate-100 flex items-center justify-between gap-2 bg-slate-50/70">
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => {
                  setUnreadOnly(false)
                  setActiveLabelId(null)
                  setPage(1)
                }}
                className={cn(
                  "px-2.5 py-1 rounded-md text-xs font-medium transition-colors",
                  !unreadOnly && !activeLabelId
                    ? "bg-[#001f3f] text-white"
                    : "text-slate-600 hover:bg-slate-200/70"
                )}
              >
                All ({totalMessages})
              </button>
              <button
                type="button"
                onClick={() => {
                  setUnreadOnly(true)
                  setPage(1)
                }}
                className={cn(
                  "px-2.5 py-1 rounded-md text-xs font-medium transition-colors",
                  unreadOnly
                    ? "bg-[#3c8dbc] text-white"
                    : "text-slate-600 hover:bg-slate-200/70"
                )}
              >
                Unread
              </button>
            </div>

            <div className="flex items-center gap-1 text-xs text-slate-500">
              <span>
                {page}/{totalPages}
              </span>
              <Button
                type="button"
                size="icon"
                variant="ghost"
                className="h-7 w-7"
                disabled={page <= 1 || loadingMessages}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
              >
                <ChevronLeft className="h-4 w-4" />
              </Button>
              <Button
                type="button"
                size="icon"
                variant="ghost"
                className="h-7 w-7"
                disabled={page >= totalPages || loadingMessages}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              >
                <ChevronRight className="h-4 w-4" />
              </Button>
            </div>
          </div>

          {/* Active Label Filter Banner */}
          {activeLabelObj && (
            <div className="px-3 py-1.5 bg-blue-50 border-b border-blue-100 flex items-center justify-between text-xs">
              <span className="flex items-center gap-1.5 font-medium text-[#001f3f]">
                <span
                  className={cn(
                    "w-2 h-2 rounded-full",
                    (LABEL_COLOR_MAP[activeLabelObj.color] || LABEL_COLOR_MAP.blue).dot
                  )}
                />
                Label: <strong>{activeLabelObj.name}</strong> ({displayedMessages.length})
              </span>
              <button
                type="button"
                onClick={() => setActiveLabelId(null)}
                className="text-slate-500 hover:text-red-600 flex items-center gap-0.5 text-[11px]"
              >
                <X className="h-3 w-3" />
                Clear
              </button>
            </div>
          )}

          {/* Scrollable Messages */}
          <div className="flex-1 overflow-y-auto divide-y divide-slate-100">
            {loadingMessages ? (
              <div className="p-10 text-center text-sm text-slate-400">
                <Loader2 className="h-5 w-5 animate-spin mx-auto mb-2 text-[#3c8dbc]" />
                Loading messages...
              </div>
            ) : displayedMessages.length === 0 ? (
              <div className="p-10 text-center text-sm text-slate-400 space-y-2">
                <MailOpen className="h-8 w-8 mx-auto text-slate-300" />
                <p>
                  {activeLabelObj
                    ? `No emails labeled "${activeLabelObj.name}" on this page`
                    : `No emails in ${activeFolderMeta?.label || activeFolder}`}
                </p>
              </div>
            ) : (
              displayedMessages.map((msg) => {
                const isSelected = msg.uid === selectedUid
                const isSentOrDraft =
                  activeFolderMeta?.role === "sent" || activeFolderMeta?.role === "drafts"
                const displayParty = isSentOrDraft
                  ? `To: ${formatShortSender(msg.to)}`
                  : formatShortSender(msg.from)
                const msgLabels = getMessageLabels(activeFolder, msg.uid)

                return (
                  <div
                    key={msg.uid}
                    onClick={() => openMessage(msg)}
                    className={cn(
                      "px-3.5 py-3 cursor-pointer transition-colors flex items-start gap-2.5",
                      isSelected
                        ? "bg-blue-50/90 border-l-4 border-l-[#3c8dbc]"
                        : !msg.seen
                          ? "bg-slate-50/70 hover:bg-blue-50/40"
                          : "bg-white hover:bg-slate-50"
                    )}
                  >
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation()
                        performMessageAction(msg.uid, msg.flagged ? "unstar" : "star")
                      }}
                      className="mt-0.5 text-slate-300 hover:text-amber-500 shrink-0"
                      title={msg.flagged ? "Remove star" : "Star email"}
                    >
                      <Star
                        className={cn(
                          "h-4 w-4",
                          msg.flagged && "fill-amber-400 text-amber-400"
                        )}
                      />
                    </button>

                    <div className="flex-1 min-w-0">
                      <div className="flex items-center justify-between gap-2">
                        <span
                          className={cn(
                            "text-sm truncate flex items-center gap-1.5",
                            !msg.seen
                              ? "font-bold text-[#001f3f]"
                              : "font-medium text-slate-700"
                          )}
                        >
                          {!msg.seen && (
                            <span className="inline-block w-2 h-2 rounded-full bg-[#3c8dbc] shrink-0" />
                          )}
                          <span className="truncate">{displayParty}</span>
                        </span>
                        <span className="text-[11px] text-slate-400 shrink-0">
                          {formatMessageDate(msg.date)}
                        </span>
                      </div>

                      <div className="flex items-center justify-between gap-2 mt-0.5">
                        <p
                          className={cn(
                            "text-xs truncate",
                            !msg.seen ? "font-semibold text-slate-900" : "text-slate-600"
                          )}
                        >
                          {msg.draft && (
                            <span className="text-red-600 font-semibold mr-1">[Draft]</span>
                          )}
                          {msg.subject}
                        </p>
                        {msg.hasAttachments && (
                          <Paperclip className="h-3.5 w-3.5 text-slate-400 shrink-0" />
                        )}
                      </div>
                      {msgLabels.length > 0 && (
                        <div className="flex flex-wrap gap-1 mt-1">
                          {msgLabels.map((lbl) => {
                            const st = LABEL_COLOR_MAP[lbl.color] || LABEL_COLOR_MAP.blue
                            return (
                              <span
                                key={lbl.id}
                                className={cn(
                                  "inline-flex items-center px-1.5 py-0 rounded text-[10px] font-semibold border",
                                  st.pill
                                )}
                              >
                                {lbl.name}
                              </span>
                            )
                          })}
                        </div>
                      )}
                    </div>
                  </div>
                )
              })
            )}
          </div>
        </section>

        {/* Pane 3: Email Reader */}
        <main
          className={cn(
            "flex-1 bg-white flex flex-col min-w-0 min-h-0",
            selectedUid === null && "hidden md:flex"
          )}
        >
          {loadingDetail ? (
            <div className="flex-1 flex items-center justify-center text-sm text-slate-500">
              <Loader2 className="h-5 w-5 animate-spin mr-2 text-[#3c8dbc]" />
              Loading email...
            </div>
          ) : !selectedMessage ? (
            <div className="flex-1 flex flex-col items-center justify-center text-slate-400 p-8 text-center space-y-3">
              <div className="w-14 h-14 rounded-2xl bg-slate-100 flex items-center justify-center">
                <Mail className="h-7 w-7 text-slate-300" />
              </div>
              <div>
                <p className="text-sm font-medium text-slate-600">Select an email to read</p>
                <p className="text-xs text-slate-400 mt-0.5">
                  Or click Compose to send a new message from {accountEmail}
                </p>
              </div>
            </div>
          ) : (
            <>
              {/* Reader Toolbar */}
              <div className="px-4 py-2.5 border-b border-slate-200 bg-slate-50/60 flex flex-wrap items-center justify-between gap-2 shrink-0">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="md:hidden h-8 px-2"
                    onClick={() => {
                      setSelectedUid(null)
                      setSelectedMessage(null)
                    }}
                  >
                    <ArrowLeft className="h-4 w-4 mr-1" />
                    Back
                  </Button>

                  {(selectedMessage.draft || activeFolderMeta?.role === "drafts") ? (
                    <Button
                      type="button"
                      size="sm"
                      onClick={openEditDraft}
                      className="h-8 bg-[#3c8dbc] hover:bg-[#367fa9] text-white"
                    >
                      <FileEdit className="h-3.5 w-3.5 mr-1.5" />
                      Continue Draft
                    </Button>
                  ) : (
                    <>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => openReply(false)}
                        className="h-8"
                      >
                        <Reply className="h-3.5 w-3.5 mr-1.5" />
                        Reply
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => openReply(true)}
                        className="h-8"
                      >
                        <ReplyAll className="h-3.5 w-3.5 mr-1.5" />
                        Reply All
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={openForward}
                        className="h-8"
                      >
                        <Forward className="h-3.5 w-3.5 mr-1.5" />
                        Forward
                      </Button>
                    </>
                  )}
                </div>

                <div className="flex items-center gap-1.5 relative">
                  {/* Label Picker Dropdown */}
                  <div className="relative">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => setLabelPickerOpen((v) => !v)}
                      className="h-8 text-xs text-slate-700"
                      title="Apply labels to this email"
                    >
                      <Tag className="h-3.5 w-3.5 mr-1 text-[#3c8dbc]" />
                      Labels
                    </Button>
                    {labelPickerOpen && (
                      <div className="absolute right-0 mt-1 w-48 bg-white border border-slate-200 rounded-lg shadow-lg z-30 py-1.5">
                        <div className="px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                          Apply Labels
                        </div>
                        {labels.length === 0 ? (
                          <div className="px-3 py-2 text-xs text-slate-400">
                            No labels yet. Add one in the sidebar.
                          </div>
                        ) : (
                          labels.map((lbl) => {
                            const applied = getMessageLabels(activeFolder, selectedMessage.uid).some(
                              (m) => m.id === lbl.id
                            )
                            const st = LABEL_COLOR_MAP[lbl.color] || LABEL_COLOR_MAP.blue
                            return (
                              <button
                                key={lbl.id}
                                type="button"
                                onClick={() =>
                                  handleToggleMessageLabel(activeFolder, selectedMessage.uid, lbl.id)
                                }
                                className="w-full px-3 py-1.5 text-left text-xs hover:bg-slate-50 flex items-center justify-between gap-2"
                              >
                                <span className="flex items-center gap-2 min-w-0">
                                  <span className={cn("w-2.5 h-2.5 rounded-full shrink-0", st.dot)} />
                                  <span className="truncate text-slate-700 font-medium">{lbl.name}</span>
                                </span>
                                {applied && <Check className="h-3.5 w-3.5 text-[#001f3f] shrink-0" />}
                              </button>
                            )
                          })
                        )}
                      </div>
                    )}
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={actionBusy}
                    onClick={() =>
                      performMessageAction(
                        selectedMessage.uid,
                        selectedMessage.flagged ? "unstar" : "star"
                      )
                    }
                    className="h-8 px-2"
                    title={selectedMessage.flagged ? "Unstar" : "Star"}
                  >
                    <Star
                      className={cn(
                        "h-4 w-4",
                        selectedMessage.flagged
                          ? "fill-amber-400 text-amber-400"
                          : "text-slate-500"
                      )}
                    />
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={actionBusy}
                    onClick={() =>
                      performMessageAction(selectedMessage.uid, "markUnread")
                    }
                    className="h-8 text-xs text-slate-600"
                  >
                    <MailOpen className="h-3.5 w-3.5 mr-1" />
                    Unread
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={actionBusy}
                    onClick={() =>
                      performMessageAction(
                        selectedMessage.uid,
                        activeFolderMeta?.role === "trash" || activeFolderMeta?.role === "drafts"
                          ? "delete"
                          : "trash"
                      )
                    }
                    className="h-8 text-xs text-red-600 hover:text-red-700 hover:bg-red-50"
                  >
                    <Trash2 className="h-3.5 w-3.5 mr-1" />
                    {activeFolderMeta?.role === "trash" ? "Delete Forever" : "Trash"}
                  </Button>
                </div>
              </div>

              {/* Message Header */}
              <div className="px-5 py-4 border-b border-slate-100 space-y-2 shrink-0">
                <h2 className="text-lg font-bold text-[#001f3f] break-words">
                  {selectedMessage.subject}
                </h2>
                {getMessageLabels(activeFolder, selectedMessage.uid).length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {getMessageLabels(activeFolder, selectedMessage.uid).map((lbl) => {
                      const st = LABEL_COLOR_MAP[lbl.color] || LABEL_COLOR_MAP.blue
                      return (
                        <span
                          key={lbl.id}
                          className={cn(
                            "inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold border",
                            st.pill
                          )}
                        >
                          {lbl.name}
                          <button
                            type="button"
                            onClick={() =>
                              handleToggleMessageLabel(activeFolder, selectedMessage.uid, lbl.id)
                            }
                            className="hover:text-red-600"
                            title={`Remove "${lbl.name}"`}
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </span>
                      )
                    })}
                  </div>
                )}
                <div className="text-xs text-slate-600 space-y-1">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <div>
                      <span className="font-semibold text-slate-800">From: </span>
                      <span>{formatAddressDisplay(selectedMessage.from)}</span>
                    </div>
                    <span className="text-slate-400">{formatFullDate(selectedMessage.date)}</span>
                  </div>
                  <div>
                    <span className="font-semibold text-slate-800">To: </span>
                    <span>{formatAddressDisplay(selectedMessage.to)}</span>
                  </div>
                  {selectedMessage.cc.length > 0 && (
                    <div>
                      <span className="font-semibold text-slate-800">Cc: </span>
                      <span>{formatAddressDisplay(selectedMessage.cc)}</span>
                    </div>
                  )}
                </div>

                {/* Attachments */}
                {selectedMessage.attachments.length > 0 && (
                  <div className="pt-2 flex flex-wrap gap-2">
                    {selectedMessage.attachments.map((att) => (
                      <button
                        key={att.index}
                        type="button"
                        onClick={() => handleDownloadAttachment(att)}
                        disabled={downloadingIndex === att.index}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 hover:bg-blue-50 hover:border-blue-200 px-2.5 py-1.5 text-xs text-slate-700 transition-colors"
                      >
                        {downloadingIndex === att.index ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin text-[#3c8dbc]" />
                        ) : (
                          <Download className="h-3.5 w-3.5 text-[#3c8dbc]" />
                        )}
                        <span className="max-w-[200px] truncate font-medium">{att.filename}</span>
                        <span className="text-slate-400">({formatBytes(att.size)})</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* Message Body */}
              <div className="flex-1 min-h-0 overflow-y-auto bg-white">
                {selectedMessage.html ? (
                  <iframe
                    title="Email content"
                    srcDoc={buildSandboxedEmailHtml(selectedMessage.html)}
                    sandbox="allow-popups allow-popups-to-escape-sandbox"
                    className="w-full h-full border-0 min-h-[420px]"
                  />
                ) : (
                  <pre className="p-5 text-sm text-slate-800 whitespace-pre-wrap font-sans leading-relaxed">
                    {selectedMessage.text || "(Empty message)"}
                  </pre>
                )}
              </div>
            </>
          )}
        </main>
      </div>

      {/* Compose / Reply / Draft Modal */}
      <Dialog open={composeOpen} onOpenChange={setComposeOpen}>
        <DialogContent className="max-w-2xl bg-white p-0 gap-0 overflow-hidden">
          <DialogHeader className="px-5 py-3.5 bg-[#001f3f] text-white">
            <DialogTitle className="text-base font-semibold flex items-center justify-between">
              <span className="flex items-center gap-2">
                <PenSquare className="h-4 w-4 text-sky-300" />
                {composeTitle}
              </span>
              <span className="text-xs font-normal text-slate-300 mr-6">{accountEmail}</span>
            </DialogTitle>
          </DialogHeader>

          <div className="p-5 space-y-3">
            <div className="flex items-start gap-2">
              <span className="text-xs font-medium text-slate-500 w-14 shrink-0 pt-2.5">To</span>
              <EmailTagInput
                value={composeTo}
                onChange={setComposeTo}
                userEmail={accountEmail || undefined}
                placeholder="Search team, name, or type recipient email..."
                className="flex-1"
              />
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setShowCcBcc((v) => !v)}
                className="text-xs text-[#3c8dbc] shrink-0 mt-0.5"
              >
                {showCcBcc ? "Hide Cc/Bcc" : "Cc / Bcc"}
              </Button>
            </div>

            {showCcBcc && (
              <>
                <div className="flex items-start gap-2">
                  <span className="text-xs font-medium text-slate-500 w-14 shrink-0 pt-2.5">Cc</span>
                  <EmailTagInput
                    value={composeCc}
                    onChange={setComposeCc}
                    userEmail={accountEmail || undefined}
                    placeholder="Search team, name, or type CC email..."
                    className="flex-1"
                  />
                </div>
                <div className="flex items-start gap-2">
                  <span className="text-xs font-medium text-slate-500 w-14 shrink-0 pt-2.5">Bcc</span>
                  <EmailTagInput
                    value={composeBcc}
                    onChange={setComposeBcc}
                    userEmail={accountEmail || undefined}
                    placeholder="Search team, name, or type BCC email..."
                    className="flex-1"
                  />
                </div>
              </>
            )}

            <div className="flex items-center gap-2">
              <span className="text-xs font-medium text-slate-500 w-14 shrink-0">Subject</span>
              <Input
                value={composeSubject}
                onChange={(e) => setComposeSubject(e.target.value)}
                placeholder="Email subject"
                className="h-9 text-sm"
              />
            </div>

            <Textarea
              rows={11}
              value={composeBody}
              onChange={(e) => setComposeBody(e.target.value)}
              placeholder="Write your message..."
              className="text-sm resize-y"
            />

            {/* Staged Attachments */}
            <div className="flex flex-wrap items-center gap-2">
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="hidden"
                onChange={(e) => handleFilePick(e.target.files)}
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => fileInputRef.current?.click()}
                className="h-8 text-xs"
              >
                <Paperclip className="h-3.5 w-3.5 mr-1.5" />
                Attach Files
              </Button>
              {composeAttachments.map((att, idx) => (
                <span
                  key={`${att.filename}-${idx}`}
                  className="inline-flex items-center gap-1.5 rounded-md bg-slate-100 border border-slate-200 px-2 py-1 text-xs text-slate-700"
                >
                  <span className="max-w-[160px] truncate">{att.filename}</span>
                  <span className="text-slate-400">({formatBytes(att.size)})</span>
                  <button
                    type="button"
                    onClick={() =>
                      setComposeAttachments((prev) => prev.filter((_, i) => i !== idx))
                    }
                    className="text-slate-400 hover:text-red-600"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </span>
              ))}
            </div>
          </div>

          <DialogFooter className="px-5 py-3.5 border-t border-slate-200 bg-slate-50 flex flex-row items-center justify-between gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={handleSaveDraft}
              disabled={isSavingDraft || isSending}
              className="text-slate-700"
            >
              {isSavingDraft ? (
                <Loader2 className="h-4 w-4 animate-spin mr-1.5" />
              ) : (
                <Save className="h-4 w-4 mr-1.5" />
              )}
              Save Draft
            </Button>

            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="ghost"
                onClick={() => setComposeOpen(false)}
                disabled={isSending || isSavingDraft}
              >
                Cancel
              </Button>
              <Button
                type="button"
                onClick={handleSendEmail}
                disabled={isSending || isSavingDraft}
                className="bg-[#001f3f] hover:bg-[#003366] text-white"
              >
                {isSending ? (
                  <Loader2 className="h-4 w-4 animate-spin mr-1.5" />
                ) : (
                  <Send className="h-4 w-4 mr-1.5" />
                )}
                Send Email
              </Button>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
