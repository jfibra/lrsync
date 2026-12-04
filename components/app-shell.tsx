"use client"

import type React from "react"
import { usePathname } from "next/navigation"
import { AuthProvider } from "@/contexts/auth-context"
import DashboardHeader from "@/components/dashboard-header"
import { GlobalPasteUploadListener } from "@/components/global-paste-upload-listener"

const STANDALONE_PREFIXES = ["/commission-assistant"]

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname()
  const isStandalone = STANDALONE_PREFIXES.some(
    (prefix) => pathname === prefix || pathname?.startsWith(`${prefix}/`)
  )

  // Standalone public/agent portals (e.g. Penny LR Commission Assistant) run completely
  // outside LRSync's accounting AuthProvider and DashboardHeader so staff login never interferes.
  if (isStandalone) {
    return <>{children}</>
  }

  return (
    <AuthProvider>
      <GlobalPasteUploadListener />
      <DashboardHeader />
      <main className="flex min-h-screen flex-col pt-16">
        {children}
      </main>
    </AuthProvider>
  )
}
