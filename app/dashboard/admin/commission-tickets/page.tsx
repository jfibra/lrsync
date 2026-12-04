"use client"

import { ProtectedRoute } from "@/components/protected-route"
import { DashboardHeader } from "@/components/dashboard-header"
import { CommissionSupportTicketsManager } from "@/components/commission-support-tickets-manager"

export default function AdminCommissionTicketsPage() {
  return (
    <ProtectedRoute allowedRoles={["admin", "super_admin"]}>
      <div className="min-h-screen bg-slate-50">
        <DashboardHeader />
        <CommissionSupportTicketsManager />
      </div>
    </ProtectedRoute>
  )
}
