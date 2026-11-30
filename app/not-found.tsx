"use client"

import Link from "next/link"
import Image from "next/image"
import { useRouter } from "next/navigation"
import { ArrowLeft, Home, RefreshCw, Headset } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useAuth } from "@/contexts/auth-context"

export default function NotFound() {
  const router = useRouter()
  const { profile } = useAuth()

  const dashboardHref =
    profile?.role === "super_admin"
      ? "/dashboard/super-admin"
      : profile?.role === "admin"
        ? "/dashboard/admin"
        : profile?.role === "secretary"
          ? "/dashboard/secretary"
          : "/dashboard"

  return (
    <div className="min-h-[calc(100vh-4rem)] bg-gradient-to-b from-slate-50 via-white to-blue-50/40 flex items-center justify-center px-4 py-12">
      <div className="max-w-lg w-full bg-white rounded-2xl border border-slate-200/80 shadow-sm p-8 sm:p-10 text-center space-y-6">
        {/* Cute Accounting IT Avatar */}
        <div className="relative mx-auto w-56 h-56 sm:w-64 sm:h-64">
          <div className="absolute inset-4 rounded-full bg-blue-100/50 blur-2xl" />
          <Image
            src="/images/accounting-it-404.jpg"
            alt="Friendly Accounting IT support mascot"
            width={256}
            height={256}
            priority
            className="relative w-full h-full object-contain rounded-2xl select-none"
          />
        </div>

        {/* Badge & Heading */}
        <div className="space-y-2.5">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-blue-50 border border-blue-200/80 px-3 py-1 text-xs font-semibold tracking-wide text-[#3c8dbc]">
            ERROR 404 · PAGE NOT FOUND
          </span>

          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-[#001f3f]">
            Uh oh, something went wrong!
          </h1>

          <p className="text-sm sm:text-base text-slate-600 leading-relaxed">
            Our accounting &amp; IT buddy couldn&apos;t balance this route — the page you&apos;re
            looking for may have moved or doesn&apos;t exist. Please contact your system
            administrator if you think this is a mistake.
          </p>
        </div>

        {/* Action Buttons */}
        <div className="flex flex-wrap items-center justify-center gap-3 pt-1">
          <Button
            asChild
            className="bg-[#001f3f] hover:bg-[#003366] text-white shadow-sm"
          >
            <Link href={dashboardHref}>
              <Home className="h-4 w-4 mr-2" />
              Back to Dashboard
            </Link>
          </Button>

          <Button
            type="button"
            variant="outline"
            onClick={() => router.back()}
            className="border-slate-300 text-slate-700 hover:bg-slate-50"
          >
            <ArrowLeft className="h-4 w-4 mr-2" />
            Go Back
          </Button>

          <Button
            type="button"
            variant="ghost"
            onClick={() => window.location.reload()}
            className="text-[#3c8dbc] hover:text-[#001f3f] hover:bg-blue-50"
          >
            <RefreshCw className="h-4 w-4 mr-1.5" />
            Refresh
          </Button>
        </div>

        {/* Support Footer */}
        <div className="pt-4 border-t border-slate-100 flex items-center justify-center gap-2 text-xs text-slate-500">
          <Headset className="h-3.5 w-3.5 text-[#3c8dbc]" />
          <span>Need assistance? Please contact your System Administrator.</span>
        </div>
      </div>
    </div>
  )
}
