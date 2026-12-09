"use client"

import React from "react"
import { ProtectedRoute } from "@/components/protected-route"
import { DashboardHeader } from "@/components/dashboard-header"
import { AttachmentsReaderManager } from "@/components/attachments-reader-manager"

export default function SecretaryAttachmentsReaderPage() {
  return (
    <ProtectedRoute allowedRoles={["secretary"]}>
      <div className="min-h-screen bg-slate-50 pb-16 lg:pb-10">
        <DashboardHeader />
        <div className="pt-20 px-4 sm:px-6 lg:px-8 pb-12 max-w-[1600px] mx-auto">
          <AttachmentsReaderManager role="secretary" />
        </div>
      </div>
    </ProtectedRoute>
  )
}
