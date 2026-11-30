"use client"

import type React from "react"
import { useAuth } from "@/contexts/auth-context"
import { usePathname, useRouter } from "next/navigation"
import { useEffect, useState } from "react"
import type { UserRole } from "@/types/auth"

interface ProtectedRouteProps {
  children: React.ReactNode
  allowedRoles?: UserRole[]
  redirectTo?: string
}

export function ProtectedRoute({ children, allowedRoles, redirectTo = "/login" }: ProtectedRouteProps) {
  const { user, profile, loading, refreshProfile } = useAuth()
  const router = useRouter()
  const pathname = usePathname()
  const [timeoutReached, setTimeoutReached] = useState(false)

  useEffect(() => {
    const timeout = setTimeout(() => {
      setTimeoutReached(true)
    }, 10000)

    return () => clearTimeout(timeout)
  }, [])

  useEffect(() => {
    if (timeoutReached || !loading) {
      if (!user) {
        const search = typeof window !== "undefined" ? window.location.search : ""
        const currentUrl = `${pathname || ""}${search}`
        const isSafeNext =
          currentUrl.startsWith("/") &&
          !currentUrl.startsWith("//") &&
          !currentUrl.startsWith("/login")
        const target =
          redirectTo === "/login" && isSafeNext
            ? `/login?next=${encodeURIComponent(currentUrl)}`
            : redirectTo
        router.replace(target)
        return
      }

      if (!profile) {
        // User is authenticated; don't bounce to /login (prevents refresh redirect loops)
        return
      }

      if (allowedRoles && !allowedRoles.includes(profile.role)) {
        switch (profile.role) {
          case "super_admin":
            router.replace("/dashboard/super-admin")
            break
          case "admin":
            router.replace("/dashboard/admin")
            break
          case "secretary":
            router.replace("/dashboard/secretary")
            break
          default:
            router.replace("/login")
        }
      }
    }
  }, [user, profile, loading, allowedRoles, router, redirectTo, timeoutReached, pathname])

  if (timeoutReached && !user) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-50">
        <div className="text-center">
          <h2 className="text-2xl font-bold text-gray-900 mb-4">Session Timeout</h2>
          <p className="text-gray-600 mb-4">Please sign in to continue.</p>
          <button
            onClick={() => router.replace("/login")}
            className="bg-blue-600 text-white px-4 py-2 rounded hover:bg-blue-700"
          >
            Go to Login
          </button>
        </div>
      </div>
    )
  }

  if (loading && !timeoutReached) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <div className="text-center">
          <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-[#001f3f] mx-auto mb-3"></div>
          <p className="text-sm text-gray-600">Loading...</p>
        </div>
      </div>
    )
  }

  if (!user) {
    return null
  }

  if (!profile) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-50">
        <div className="text-center space-y-3">
          <h2 className="text-xl font-bold text-gray-900">Unable to load user profile</h2>
          <p className="text-sm text-gray-600">Please retry or sign in again.</p>
          <div className="flex items-center justify-center gap-3">
            <button
              onClick={() => refreshProfile()}
              className="bg-[#001f3f] text-white px-4 py-2 rounded hover:bg-[#003366] text-sm"
            >
              Retry
            </button>
            <button
              onClick={() => router.replace("/login")}
              className="border border-gray-300 text-gray-700 px-4 py-2 rounded hover:bg-gray-100 text-sm"
            >
              Back to Login
            </button>
          </div>
        </div>
      </div>
    )
  }

  if (allowedRoles && !allowedRoles.includes(profile.role)) {
    return null
  }

  return <>{children}</>
}
