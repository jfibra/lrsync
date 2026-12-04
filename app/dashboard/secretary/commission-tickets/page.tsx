"use client"

import { ProtectedRoute } from "@/components/protected-route"
import { CommissionSupportTicketsManager } from "@/components/commission-support-tickets-manager"

export default function SecretaryCommissionTicketsPage() {
  return (
    <ProtectedRoute allowedRoles={["secretary", "super_admin"]}>
      <div className="min-h-screen bg-slate-50">
        <CommissionSupportTicketsManager />
      </div>
    </ProtectedRoute>
  )
}
