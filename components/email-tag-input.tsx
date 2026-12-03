"use client"

import React, { useEffect, useMemo, useRef, useState } from "react"
import { X, Loader2, Users, Mail, Plus, UserCheck } from "lucide-react"
import { cn } from "@/lib/utils"

export interface EmailContactSuggestion {
  id: string
  name: string
  email: string
  memberid?: number | string | null
  team?: string | null
  teamRole?: string | null
  subteam?: string | null
  status?: string | null
  photoUrl?: string | null
  source: "lrapp" | "staff"
  role?: string | null
}

const EMAIL_REGEX = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]{2,}$/i

export function extractEmailAddress(raw: string): string {
  const trimmed = String(raw || "").trim()
  if (!trimmed) return ""
  const angleMatch = trimmed.match(/<([^<>@\s]+@[^<>@\s]+\.[^<>@\s]+)>/)
  if (angleMatch) return angleMatch[1].trim()
  return trimmed
}

export function isValidEmail(raw: string): boolean {
  const email = extractEmailAddress(raw)
  return EMAIL_REGEX.test(email)
}

export function parseEmailTags(value: string): string[] {
  if (!value) return []
  const parts = value
    .split(/[\n,;]+/)
    .map((p) => extractEmailAddress(p))
    .filter(Boolean)
  const seen = new Set<string>()
  const unique: string[] = []
  for (const email of parts) {
    const key = email.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      unique.push(email)
    }
  }
  return unique
}

interface EmailTagInputProps {
  value: string
  onChange: (nextCommaSeparated: string) => void
  onSelectContact?: (contact: EmailContactSuggestion) => void
  placeholder?: string
  disabled?: boolean
  userEmail?: string
  className?: string
}

export function EmailTagInput({
  value,
  onChange,
  onSelectContact,
  placeholder = "Type name, team, or email...",
  disabled = false,
  userEmail,
  className,
}: EmailTagInputProps) {
  const [inputValue, setInputValue] = useState("")
  const [suggestions, setSuggestions] = useState<EmailContactSuggestion[]>([])
  const [loading, setLoading] = useState(false)
  const [dropdownOpen, setDropdownOpen] = useState(false)
  const [highlightedIdx, setHighlightedIdx] = useState(0)

  const containerRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const abortRef = useRef<AbortController | null>(null)

  const tags = useMemo(() => parseEmailTags(value), [value])
  const tagSetLower = useMemo(() => new Set(tags.map((t) => t.toLowerCase())), [tags])

  const emitTags = (nextTags: string[]) => {
    onChange(nextTags.join(", "))
  }

  const addEmails = (candidates: string[]) => {
    const next = [...tags]
    const seen = new Set(tagSetLower)
    let changed = false
    for (const raw of candidates) {
      const email = extractEmailAddress(raw)
      if (!email || !EMAIL_REGEX.test(email)) continue
      const key = email.toLowerCase()
      if (!seen.has(key)) {
        seen.add(key)
        next.push(email)
        changed = true
      }
    }
    if (changed) {
      emitTags(next)
    }
    return changed
  }

  const removeTag = (emailToRemove: string) => {
    const lower = emailToRemove.toLowerCase()
    emitTags(tags.filter((t) => t.toLowerCase() !== lower))
  }

  const selectSuggestion = (contact: EmailContactSuggestion) => {
    addEmails([contact.email])
    onSelectContact?.(contact)
    setInputValue("")
    setSuggestions([])
    setDropdownOpen(false)
    setHighlightedIdx(0)
    inputRef.current?.focus()
  }

  // Close dropdown on outside click
  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setDropdownOpen(false)
      }
    }
    document.addEventListener("mousedown", onDocClick)
    return () => document.removeEventListener("mousedown", onDocClick)
  }, [])

  // Debounced live search against /api/lrapp/agents/search
  useEffect(() => {
    const q = inputValue.trim()
    if (disabled || q.length < 2) {
      setSuggestions([])
      setLoading(false)
      if (abortRef.current) abortRef.current.abort()
      return
    }

    const timer = setTimeout(async () => {
      if (abortRef.current) abortRef.current.abort()
      const controller = new AbortController()
      abortRef.current = controller
      setLoading(true)

      try {
        const params = new URLSearchParams({ q, per_page: "20" })
        if (userEmail) params.set("userEmail", userEmail)
        const res = await fetch(`/api/lrapp/agents/search?${params.toString()}`, {
          signal: controller.signal,
        })
        if (!res.ok) {
          setSuggestions([])
          return
        }
        const data = await res.json().catch(() => ({}))
        const list: EmailContactSuggestion[] = Array.isArray(data?.contacts) ? data.contacts : []
        const filtered = list.filter((c) => !tagSetLower.has(c.email.toLowerCase()))
        setSuggestions(filtered)
        setHighlightedIdx(0)
        setDropdownOpen(true)
      } catch (err: any) {
        if (err?.name !== "AbortError") {
          setSuggestions([])
        }
      } finally {
        setLoading(false)
      }
    }, 280)

    return () => clearTimeout(timer)
  }, [inputValue, disabled, userEmail, tagSetLower])

  const typedEmailValid = isValidEmail(inputValue)
  const typedEmailClean = extractEmailAddress(inputValue)
  const typedAlreadyAdded = typedEmailValid && tagSetLower.has(typedEmailClean.toLowerCase())

  const showQuickAdd =
    typedEmailValid &&
    !typedAlreadyAdded &&
    !suggestions.some((s) => s.email.toLowerCase() === typedEmailClean.toLowerCase())

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (disabled) return

    if (e.key === "ArrowDown") {
      if (suggestions.length > 0) {
        e.preventDefault()
        setDropdownOpen(true)
        setHighlightedIdx((prev) => (prev + 1) % suggestions.length)
      }
      return
    }

    if (e.key === "ArrowUp") {
      if (suggestions.length > 0) {
        e.preventDefault()
        setDropdownOpen(true)
        setHighlightedIdx((prev) => (prev - 1 + suggestions.length) % suggestions.length)
      }
      return
    }

    if (e.key === "Escape") {
      setDropdownOpen(false)
      return
    }

    if (e.key === "Backspace" && inputValue === "" && tags.length > 0) {
      e.preventDefault()
      removeTag(tags[tags.length - 1])
      return
    }

    if (e.key === "Enter" || e.key === "Tab" || e.key === "," || e.key === ";" || e.key === " ") {
      // If user pressed Enter while dropdown has a highlighted suggestion and text isn't a complete new email
      if (e.key === "Enter" && dropdownOpen && suggestions.length > 0 && !showQuickAdd) {
        e.preventDefault()
        const picked = suggestions[highlightedIdx] || suggestions[0]
        if (picked) selectSuggestion(picked)
        return
      }

      // If text is a valid email, auto-tag it on Enter / Tab / Comma / Semicolon / Space
      if (typedEmailValid) {
        e.preventDefault()
        addEmails([typedEmailClean])
        setInputValue("")
        setSuggestions([])
        setDropdownOpen(false)
        return
      }

      // On Enter with suggestions open even if showQuickAdd is true
      if (e.key === "Enter" && dropdownOpen && suggestions.length > 0) {
        e.preventDefault()
        const picked = suggestions[highlightedIdx] || suggestions[0]
        if (picked) selectSuggestion(picked)
        return
      }

      // Prevent stray commas/semicolons
      if (e.key === "," || e.key === ";") {
        e.preventDefault()
      }
    }
  }

  const handlePaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const text = e.clipboardData.getData("text")
    if (!text) return
    const tokens = text.split(/[\s,;]+/).filter(Boolean)
    const validTokens = tokens.filter((t) => isValidEmail(t))
    if (validTokens.length > 0) {
      e.preventDefault()
      addEmails(validTokens)
      setInputValue("")
      setDropdownOpen(false)
    }
  }

  const handleBlur = () => {
    // Auto-convert valid email to a tag on blur so users never lose an uncommitted address
    if (typedEmailValid) {
      addEmails([typedEmailClean])
      setInputValue("")
      setSuggestions([])
    }
  }

  return (
    <div ref={containerRef} className={cn("relative w-full", className)}>
      <div
        onClick={() => !disabled && inputRef.current?.focus()}
        className={cn(
          "min-h-[38px] w-full rounded-md border border-slate-300 bg-white px-2 py-1 flex flex-wrap items-center gap-1.5 cursor-text transition-colors focus-within:border-[#3c8dbc] focus-within:ring-1 focus-within:ring-[#3c8dbc]",
          disabled && "opacity-60 cursor-not-allowed bg-slate-50"
        )}
      >
        {tags.map((email) => (
          <span
            key={email}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-blue-50 text-[#001f3f] border border-blue-200 max-w-full"
          >
            <Mail className="w-3 h-3 text-[#3c8dbc] shrink-0" />
            <span className="truncate max-w-[220px]" title={email}>
              {email}
            </span>
            {!disabled && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  removeTag(email)
                }}
                className="text-slate-400 hover:text-red-600 rounded-full p-0.5 transition-colors"
                title={`Remove ${email}`}
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </span>
        ))}

        <div className="flex-1 min-w-[140px] flex items-center gap-1">
          <input
            ref={inputRef}
            type="text"
            value={inputValue}
            disabled={disabled}
            onFocus={() => {
              if (inputValue.trim().length >= 2 && (suggestions.length > 0 || showQuickAdd)) {
                setDropdownOpen(true)
              }
            }}
            onChange={(e) => {
              const val = e.target.value
              // If user typed a comma or semicolon right after an email, commit immediately
              if (/[;,]$/.test(val)) {
                const candidate = val.slice(0, -1).trim()
                if (isValidEmail(candidate)) {
                  addEmails([candidate])
                  setInputValue("")
                  setSuggestions([])
                  setDropdownOpen(false)
                  return
                }
              }
              setInputValue(val)
              if (val.trim().length >= 2) {
                setDropdownOpen(true)
              } else {
                setDropdownOpen(false)
              }
            }}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            onBlur={handleBlur}
            placeholder={tags.length === 0 ? placeholder : "Add another..."}
            className="w-full bg-transparent text-sm text-[#001f3f] placeholder:text-slate-400 outline-none py-0.5"
          />
          {loading && <Loader2 className="w-3.5 h-3.5 animate-spin text-[#3c8dbc] shrink-0" />}
        </div>
      </div>

      {/* Autofill Dropdown */}
      {dropdownOpen && !disabled && (showQuickAdd || suggestions.length > 0 || loading) && (
        <div
          className="absolute left-0 right-0 mt-1 z-50 bg-white border border-slate-200 rounded-lg shadow-xl max-h-64 overflow-y-auto divide-y divide-slate-100"
          onMouseDown={(e) => e.preventDefault()}
        >
          {showQuickAdd && (
            <button
              type="button"
              onClick={() => {
                addEmails([typedEmailClean])
                setInputValue("")
                setSuggestions([])
                setDropdownOpen(false)
                inputRef.current?.focus()
              }}
              className="w-full px-3 py-2 text-left text-xs flex items-center gap-2 bg-emerald-50/70 hover:bg-emerald-100/80 text-emerald-900 font-medium"
            >
              <Plus className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
              <span>
                Add email tag: <strong>{typedEmailClean}</strong>
              </span>
            </button>
          )}

          {loading && suggestions.length === 0 && (
            <div className="px-3 py-3 text-xs text-slate-500 flex items-center gap-2">
              <Loader2 className="w-3.5 h-3.5 animate-spin text-[#3c8dbc]" />
              Searching agents, teams &amp; staff...
            </div>
          )}

          {suggestions.map((contact, idx) => {
            const isHighlighted = idx === highlightedIdx
            return (
              <button
                key={contact.id}
                type="button"
                onMouseEnter={() => setHighlightedIdx(idx)}
                onClick={() => selectSuggestion(contact)}
                className={cn(
                  "w-full px-3 py-2 text-left flex items-center gap-2.5 transition-colors",
                  isHighlighted ? "bg-blue-50" : "hover:bg-slate-50"
                )}
              >
                {contact.photoUrl ? (
                  <img
                    src={contact.photoUrl}
                    alt={contact.name}
                    className="w-7 h-7 rounded-full object-cover border border-slate-200 shrink-0 bg-slate-100"
                  />
                ) : (
                  <div
                    className={cn(
                      "w-7 h-7 rounded-full flex items-center justify-center text-[11px] font-bold shrink-0",
                      contact.source === "staff"
                        ? "bg-emerald-100 text-emerald-800"
                        : "bg-blue-100 text-[#001f3f]"
                    )}
                  >
                    {contact.name.slice(0, 2).toUpperCase()}
                  </div>
                )}

                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-xs font-semibold text-[#001f3f] truncate">
                      {contact.name}
                    </span>
                    {contact.source === "staff" ? (
                      <span className="inline-flex items-center gap-0.5 px-1.5 py-0 rounded text-[10px] font-medium bg-emerald-100 text-emerald-800">
                        <UserCheck className="w-2.5 h-2.5" />
                        {contact.role ? contact.role.replace("_", " ") : "Staff"}
                      </span>
                    ) : contact.team ? (
                      <span className="inline-flex items-center gap-0.5 px-1.5 py-0 rounded text-[10px] font-medium bg-indigo-50 text-indigo-700 border border-indigo-200 truncate max-w-[180px]">
                        <Users className="w-2.5 h-2.5 shrink-0" />
                        <span className="truncate">{contact.team}</span>
                      </span>
                    ) : null}
                  </div>
                  <div className="text-[11px] text-slate-500 truncate flex items-center gap-1.5">
                    <span className="truncate">{contact.email}</span>
                    {contact.subteam && (
                      <span className="text-slate-400 truncate">• {contact.subteam}</span>
                    )}
                  </div>
                </div>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
