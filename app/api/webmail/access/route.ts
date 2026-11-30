import { NextRequest, NextResponse } from "next/server"
import { getAuthenticatedRequestUser, getUserSmtpConfig } from "@/lib/smtp-mailer"
import { deriveImapConfig } from "@/lib/hostinger-webmail"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(request: NextRequest) {
  try {
    const user = await getAuthenticatedRequestUser(request)
    if (!user) {
      return NextResponse.json({ allowed: false }, { status: 401 })
    }

    const { config, isCustom } = await getUserSmtpConfig(user.id)
    const allowed = Boolean(isCustom && config.mail_username && config.mail_password)

    if (!allowed) {
      return NextResponse.json({ allowed: false })
    }

    const { host: imapHost } = deriveImapConfig(config)
    return NextResponse.json({
      allowed: true,
      email: config.mail_from || config.mail_username,
      username: config.mail_username,
      displayName: config.mail_from_name || config.mail_username,
      imapHost,
    })
  } catch (error: any) {
    console.error("GET /api/webmail/access error:", error)
    return NextResponse.json({ allowed: false }, { status: 500 })
  }
}
