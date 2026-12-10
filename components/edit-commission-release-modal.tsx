"use client"

import React, { useEffect, useMemo, useState } from "react"
import { supabase } from "@/lib/supabase/client"
import { useAuth } from "@/contexts/auth-context"
import { logNotification } from "@/utils/logNotification"
import type { CommissionReleaseRecord } from "@/components/commission-releases-manager"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { AlertTriangle, Loader2, Pencil } from "lucide-react"
import {
  buildCombinedReleasePdf,
  releaseVoucherTotals,
  ReleaseVouchersEditor,
  type ReleaseVoucherSelection,
} from "@/components/release-vouchers-editor"
import { toast } from "sonner"

interface LrTeamLeader {
  name: string
  email: string
  photo?: string | null
}

interface LrTeam {
  id: string | number
  name: string
  logo?: string | null
  leaders: LrTeamLeader[]
}

interface EditCommissionReleaseModalProps {
  release: CommissionReleaseRecord | null
  areaOptions: string[]
  /** Voucher id → releases it is in, to flag vouchers that are already in another release. */
  otherReleasesByVoucher: Record<string, { id: string; title: string }[]>
  onClose: () => void
  onSaved: (updated: CommissionReleaseRecord) => void
}

type EditableField = "title" | "team_name" | "team_leader_name" | "team_leader_email" | "assigned_area" | "remarks"

const FIELD_LABELS: Record<EditableField, string> = {
  title: "Title",
  team_name: "Team",
  team_leader_name: "Team Leader",
  team_leader_email: "Team Leader Email",
  assigned_area: "Area",
  remarks: "Remarks",
}

const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/

/** "a@x.com; b@y.com ,c@z.com" -> ["a@x.com", "b@y.com", "c@z.com"] */
function splitEmails(value: string): string[] {
  return value
    .split(/[,;\s]+/)
    .map((e) => e.trim())
    .filter(Boolean)
}

export function EditCommissionReleaseModal({
  release,
  areaOptions,
  otherReleasesByVoucher,
  onClose,
  onSaved,
}: EditCommissionReleaseModalProps) {
  const { profile } = useAuth()
  const [title, setTitle] = useState("")
  const [teamName, setTeamName] = useState("")
  const [leaderName, setLeaderName] = useState("")
  const [leaderEmail, setLeaderEmail] = useState("")
  const [area, setArea] = useState("")
  const [remarks, setRemarks] = useState("")
  const [saving, setSaving] = useState(false)
  const [saveStep, setSaveStep] = useState<string | null>(null)
  const [voucherSel, setVoucherSel] = useState<ReleaseVoucherSelection | null>(null)

  const [lrTeams, setLrTeams] = useState<LrTeam[]>([])
  const [loadingTeams, setLoadingTeams] = useState(false)
  const [teamsLoaded, setTeamsLoaded] = useState(false)
  const [teamSearch, setTeamSearch] = useState("")

  const open = Boolean(release)

  // Fill the form from the release being edited
  useEffect(() => {
    if (!release) return
    setTitle(release.title || "")
    setTeamName(release.team_name || "")
    setLeaderName(release.team_leader_name || "")
    setLeaderEmail(release.team_leader_email || "")
    setArea(release.assigned_area || "")
    setRemarks(release.remarks || "")
    setTeamSearch("")
    setVoucherSel(null)
  }, [release])

  // Load LR App teams once (same source as "Merge into Release")
  useEffect(() => {
    if (!open || teamsLoaded) return
    let cancelled = false
    const load = async () => {
      setLoadingTeams(true)
      try {
        const emailParam = profile?.email ? `?userEmail=${encodeURIComponent(profile.email)}` : ""
        const res = await fetch(`/api/lrapp/teams${emailParam}`)
        const data = await res.json().catch(() => ({}))
        if (!cancelled && Array.isArray(data?.teams)) setLrTeams(data.teams)
      } catch (err) {
        console.error("Failed to fetch LR App teams:", err)
      } finally {
        if (!cancelled) {
          setLoadingTeams(false)
          setTeamsLoaded(true)
        }
      }
    }
    load()
    return () => {
      cancelled = true
    }
  }, [open, teamsLoaded, profile?.email])

  const filteredTeams = useMemo(() => {
    const q = teamSearch.trim().toLowerCase()
    const list = q
      ? lrTeams.filter(
          (t) =>
            t.name.toLowerCase().includes(q) ||
            t.leaders.some((l) => l.name.toLowerCase().includes(q) || l.email.toLowerCase().includes(q))
        )
      : lrTeams
    // Keep the release's current team selectable even if it is filtered out or no longer in LR App
    if (teamName && !list.some((t) => t.name === teamName)) {
      return [{ id: `current-${teamName}`, name: teamName, leaders: [] } as LrTeam, ...list]
    }
    return list
  }, [lrTeams, teamSearch, teamName])

  const teamLeaders = useMemo(() => lrTeams.find((t) => t.name === teamName)?.leaders || [], [lrTeams, teamName])

  const handleSelectTeam = (value: string) => {
    if (value === "__none__") {
      setTeamName("")
      return
    }
    setTeamName(value)
    const leaders = lrTeams.find((t) => t.name === value)?.leaders || []
    if (leaders.length > 0) {
      setLeaderName(leaders.map((l) => l.name).filter(Boolean).join(", "))
      setLeaderEmail(leaders.map((l) => l.email).filter(Boolean).join(", "))
    }
  }

  const handleSave = async () => {
    if (!release) return
    const nextTitle = title.trim()
    if (!nextTitle) {
      toast.error("Release title is required")
      return
    }
    const emails = splitEmails(leaderEmail)
    const invalid = emails.filter((e) => !EMAIL_RE.test(e))
    if (invalid.length > 0) {
      toast.error(`Invalid email: ${invalid.join(", ")}`)
      return
    }

    const next: Record<EditableField, string | null> = {
      title: nextTitle,
      team_name: teamName.trim() || null,
      team_leader_name: leaderName.trim() || null,
      team_leader_email: emails.length ? emails.join(", ") : null,
      assigned_area: area.trim() || null,
      remarks: remarks.trim() || null,
    }
    const changed = (Object.keys(next) as EditableField[]).filter(
      (k) => (next[k] || "") !== ((release as any)[k] || "")
    )
    const vouchersChanged = Boolean(voucherSel?.changed)
    if (vouchersChanged && voucherSel) {
      if (voucherSel.loading) {
        toast.error("The vouchers are still loading. Try again in a moment.")
        return
      }
      if (voucherSel.vouchers.length === 0) {
        toast.error("A release needs at least one voucher. To remove every voucher, delete the release instead.")
        return
      }
    }
    if (changed.length === 0 && !vouchersChanged) {
      toast.info("No changes to save")
      onClose()
      return
    }

    setSaving(true)
    try {
      const patch: Record<string, unknown> = {}
      changed.forEach((k) => (patch[k] = next[k]))

      // Added / removed vouchers: new totals and a rebuilt combined PDF, as "Merge into Release" does
      let voucherChange: {
        added: string[]
        removed: string[]
        before: { gross: number; net: number }
        after: { gross: number; net: number; tax: number }
      } | null = null
      if (vouchersChanged && voucherSel) {
        const vouchers = voucherSel.vouchers
        const totals = releaseVoucherTotals(vouchers)
        const userName = profile?.full_name || "Accounting"
        setSaveStep("Rebuilding the combined PDF…")
        const combinedPdfUrl = await buildCombinedReleasePdf(vouchers, {
          title: nextTitle,
          area: next.assigned_area || profile?.assigned_area || "Cebu",
          userName,
        })
        patch.voucher_ids = vouchers.map((v) => v.id)
        patch.voucher_numbers = vouchers.map((v) => v.voucher_number).filter(Boolean)
        patch.total_gross_comm = totals.gross
        patch.total_net_comm = totals.net
        patch.combined_pdf_url = combinedPdfUrl
        voucherChange = {
          added: voucherSel.added.map((v) => v.voucher_number || v.id),
          removed: voucherSel.removed.map((v) => v.voucher_number || v.id),
          before: { gross: Number(release.total_gross_comm) || 0, net: Number(release.total_net_comm) || 0 },
          after: totals,
        }
      }

      setSaveStep("Saving…")
      const { error } = await supabase
        .from("commission_releases")
        .update({ ...patch, updated_at: new Date().toISOString() })
        .eq("id", release.id)
      if (error) {
        if (/column .* does not exist|could not find the '.*' column/i.test(error.message || "")) {
          toast.error("Team columns are missing. Run scripts/38-add-team-fields-to-commission-releases.sql first.")
          return
        }
        throw error
      }

      if (profile?.id) {
        const actor = {
          user_agent: typeof window !== "undefined" ? window.navigator.userAgent : "server",
          user_email: profile.email || "",
          user_name: profile.full_name || profile.email || profile.id,
          user_uuid: profile.id,
        }
        if (changed.length > 0) {
          const summary = changed
            .map((k) => `${FIELD_LABELS[k]}: "${(release as any)[k] || "—"}" → "${next[k] || "—"}"`)
            .join("; ")
          logNotification(supabase, {
            action: "commission_release_updated",
            description: `Edited Commission Release "${release.title}": ${summary}`,
            meta: JSON.stringify({
              release_id: release.id,
              changes: Object.fromEntries(changed.map((k) => [k, { from: (release as any)[k] ?? null, to: next[k] }])),
            }),
            ...actor,
          })
        }
        if (voucherChange) {
          const parts = [
            voucherChange.added.length ? `added ${voucherChange.added.map((n) => `#${n}`).join(", ")}` : "",
            voucherChange.removed.length ? `removed ${voucherChange.removed.map((n) => `#${n}`).join(", ")}` : "",
          ].filter(Boolean)
          logNotification(supabase, {
            action: "commission_release_vouchers_updated",
            description: `Commission Release "${nextTitle}": ${parts.join("; ")}. Gross ₱${voucherChange.before.gross.toFixed(2)} → ₱${voucherChange.after.gross.toFixed(2)}, net ₱${voucherChange.before.net.toFixed(2)} → ₱${voucherChange.after.net.toFixed(2)}.`,
            meta: JSON.stringify({ release_id: release.id, ...voucherChange }),
            ...actor,
          })
        }
      }

      toast.success(voucherChange ? "Release updated and its combined PDF rebuilt" : "Release updated")
      onSaved({ ...release, ...patch } as CommissionReleaseRecord)
      onClose()
    } catch (err: any) {
      console.error("Failed to update release:", err)
      toast.error(err?.message || "Failed to update release")
    } finally {
      setSaving(false)
      setSaveStep(null)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && !saving && onClose()}>
      <DialogContent className="max-w-4xl grid-cols-1 bg-white text-[#0f172a] max-h-[92vh] overflow-y-auto overflow-x-hidden">
        <DialogHeader>
          <DialogTitle className="text-[#001f3f] flex items-center gap-2">
            <Pencil className="h-5 w-5" />
            Edit Release
          </DialogTitle>
          <DialogDescription>
            Update the release name, the team leader it is sent to, area, remarks and its vouchers. Adding or
            removing vouchers recalculates the totals and rebuilds the combined PDF.
          </DialogDescription>
        </DialogHeader>

        <div className="min-w-0 space-y-4">
          <div className="space-y-1.5">
            <Label className="text-xs font-semibold text-[#001f3f]">Release Title *</Label>
            <Input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="e.g. FHVIP RELEASE 11.7.24"
              maxLength={200}
              className="bg-white text-[#001f3f] border-slate-300"
            />
          </div>

          <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <Label className="text-xs font-semibold text-[#001f3f]">Team &amp; Team Leader</Label>
              {loadingTeams && (
                <span className="text-[11px] text-slate-500 inline-flex items-center gap-1">
                  <Loader2 className="w-3 h-3 animate-spin" />
                  Loading teams…
                </span>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <Input
                value={teamSearch}
                onChange={(e) => setTeamSearch(e.target.value)}
                placeholder="Filter teams or leaders…"
                className="h-8 text-xs bg-white border-slate-300"
              />
              <Select value={teamName || "__none__"} onValueChange={handleSelectTeam}>
                <SelectTrigger className="h-8 text-xs bg-white border-slate-300 text-[#001f3f]">
                  <SelectValue placeholder="Select a team" />
                </SelectTrigger>
                <SelectContent className="max-h-60 bg-white">
                  <SelectItem value="__none__">No team</SelectItem>
                  {filteredTeams.map((t) => (
                    <SelectItem key={String(t.id)} value={t.name}>
                      {t.name}
                      {t.leaders.length > 0 ? ` (${t.leaders[0].name})` : ""}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {teamLeaders.length > 0 && (
              <div className="space-y-1">
                <span className="text-[11px] text-slate-500">
                  {teamLeaders.length > 1 ? `Leaders of ${teamName} (click to send to one, or all):` : `Leader of ${teamName}:`}
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {teamLeaders.length > 1 && (
                    <button
                      type="button"
                      onClick={() => {
                        setLeaderName(teamLeaders.map((l) => l.name).filter(Boolean).join(", "))
                        setLeaderEmail(teamLeaders.map((l) => l.email).filter(Boolean).join(", "))
                      }}
                      className="text-[11px] px-2 py-0.5 rounded-full border border-sky-300 bg-sky-50 text-sky-800 hover:bg-sky-100"
                    >
                      All leaders
                    </button>
                  )}
                  {teamLeaders.map((leader, idx) => (
                    <button
                      key={`${leader.email}-${idx}`}
                      type="button"
                      onClick={() => {
                        setLeaderName(leader.name)
                        setLeaderEmail(leader.email)
                      }}
                      className={`text-[11px] px-2 py-0.5 rounded-full border transition ${
                        leaderName === leader.name
                          ? "bg-[#001f3f] text-white border-[#001f3f]"
                          : "bg-white text-slate-700 border-slate-300 hover:bg-slate-100"
                      }`}
                    >
                      {leader.name}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <div className="space-y-1">
                <Label className="text-[11px] text-slate-600">Team Leader (sent to)</Label>
                <Input
                  value={leaderName}
                  onChange={(e) => setLeaderName(e.target.value)}
                  placeholder="Team leader name"
                  className="h-8 text-xs bg-white text-[#001f3f] border-slate-300"
                />
              </div>
              <div className="space-y-1">
                <Label className="text-[11px] text-slate-600">Team Leader Email</Label>
                <Input
                  value={leaderEmail}
                  onChange={(e) => setLeaderEmail(e.target.value)}
                  placeholder="name@example.com (comma-separate several)"
                  className="h-8 text-xs bg-white text-[#001f3f] border-slate-300"
                />
              </div>
            </div>
            <p className="text-[11px] text-slate-500">
              &quot;Send to Team&quot; emails go to this address by default.
            </p>
          </div>

          <div className="space-y-1.5">
            <Label className="text-xs font-semibold text-[#001f3f]">Area</Label>
            <Input
              value={area}
              onChange={(e) => setArea(e.target.value)}
              placeholder="e.g. Cebu"
              list="edit-release-area-options"
              className="bg-white text-[#001f3f] border-slate-300"
            />
            <datalist id="edit-release-area-options">
              {areaOptions.map((a) => (
                <option key={a} value={a} />
              ))}
            </datalist>
          </div>

          {release && (
            <div className="space-y-2">
              {voucherSel?.changed &&
                ((release.status || "") === "approved" || (release.email_history?.length || 0) > 0) && (
                  <p className="flex items-start gap-1.5 rounded-md border border-amber-200 bg-amber-50 px-2.5 py-2 text-[11px] text-amber-800">
                    <AlertTriangle className="h-3.5 w-3.5 mt-px shrink-0" />
                    This release was already {(release.status || "") === "approved" ? "approved" : "emailed to the team"}.
                    After changing its vouchers, send the updated PDF again so everyone has the same totals.
                  </p>
                )}
              <ReleaseVouchersEditor
                releaseId={release.id}
                voucherIds={release.voucher_ids}
                voucherNumbers={release.voucher_numbers}
                otherReleasesByVoucher={otherReleasesByVoucher}
                disabled={saving}
                onChange={setVoucherSel}
              />
            </div>
          )}

          <div className="space-y-1.5">
            <Label className="text-xs font-semibold text-[#001f3f]">Remarks</Label>
            <Textarea
              value={remarks}
              onChange={(e) => setRemarks(e.target.value)}
              placeholder="Release notes or remarks…"
              rows={3}
              className="bg-white text-[#001f3f] border-slate-300"
            />
          </div>

          <div className="flex justify-end gap-2 pt-1">
            <Button type="button" variant="outline" onClick={onClose} disabled={saving} className="border-slate-300 bg-white">
              Cancel
            </Button>
            <Button
              type="button"
              onClick={handleSave}
              disabled={saving}
              className="bg-[#001f3f] hover:bg-[#003366] text-white"
            >
              {saving && <Loader2 className="h-4 w-4 mr-1.5 animate-spin" />}
              {saving && saveStep ? saveStep : voucherSel?.changed ? "Save & Rebuild PDF" : "Save Changes"}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
