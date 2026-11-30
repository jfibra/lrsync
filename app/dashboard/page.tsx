"use client"

import { useEffect } from "react"
import { useRouter } from "next/navigation"
import { useAuth } from "@/contexts/auth-context"

export default function DashboardRedirectPage() {
  const { user, profile, loading } = useAuth()
  const router = useRouter()

  useEffect(() => {
    if (loading) return

    if (!user) {
      router.replace("/login")
      return
    }

    if (profile?.role === "super_admin") {
      router.replace("/dashboard/super-admin")
    } else if (profile?.role === "admin") {
      router.replace("/dashboard/admin")
    } else if (profile?.role === "secretary") {
      router.replace("/dashboard/secretary")
    } else {
      router.replace("/login")
    }
  }, [user, profile, loading, router])

  return (
    <div className="min-h-[60vh] flex items-center justify-center bg-white">
      <div className="text-center space-y-3">
        <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-[#001f3f] mx-auto" />
        <p className="text-sm text-gray-500">Opening your dashboard...</p>
      </div>
    </div>
  )
}
