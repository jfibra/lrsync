import { ImapFlow } from "imapflow"
import nodemailer from "nodemailer"
import MailComposer from "nodemailer/lib/mail-composer"
import type { NextRequest } from "next/server"
import {
  getAuthenticatedRequestUser,
  getUserSmtpConfig,
  type SmtpConfig,
} from "@/lib/smtp-mailer"

export interface WebmailAccountContext {
  userId: string
  userEmail: string
  config: SmtpConfig
  imapHost: string
  imapPort: number
}

export type SpecialFolderRole = "inbox" | "sent" | "drafts" | "trash" | "junk"

/**
 * Derives Hostinger (or generic) IMAP host/port from the user's saved SMTP settings.
 * e.g. smtp.hostinger.com -> imap.hostinger.com:993
 */
export function deriveImapConfig(config: SmtpConfig): { host: string; port: number } {
  const rawHost = (config.mail_host || "smtp.hostinger.com").trim()
  const host = /^smtp\./i.test(rawHost)
    ? rawHost.replace(/^smtp\./i, "imap.")
    : rawHost.includes("hostinger")
      ? "imap.hostinger.com"
      : rawHost
  return { host, port: 993 }
}

/**
 * Enforces that the request is from a logged-in LRSync user who has a personal
 * configured Hostinger/SMTP account in `public.user_smtp_settings`.
 */
export async function requireWebmailAccount(
  request: NextRequest
): Promise<
  | { ok: true; account: WebmailAccountContext }
  | { ok: false; status: number; error: string }
> {
  const user = await getAuthenticatedRequestUser(request)
  if (!user) {
    return { ok: false, status: 401, error: "Unauthorized. Please sign in." }
  }

  const { config, isCustom } = await getUserSmtpConfig(user.id)
  if (!isCustom || !config.mail_username || !config.mail_password) {
    return {
      ok: false,
      status: 403,
      error: "Hostinger Webmail is only available to accounts with configured email credentials.",
    }
  }

  const { host, port } = deriveImapConfig(config)
  return {
    ok: true,
    account: {
      userId: user.id,
      userEmail: user.email || config.mail_username,
      config,
      imapHost: host,
      imapPort: port,
    },
  }
}

/**
 * Runs an IMAP operation with an authenticated ImapFlow connection and
 * guarantees clean logout afterwards.
 */
export async function withImapClient<T>(
  account: WebmailAccountContext,
  fn: (client: ImapFlow) => Promise<T>
): Promise<T> {
  const client = new ImapFlow({
    host: account.imapHost,
    port: account.imapPort,
    secure: true,
    auth: {
      user: account.config.mail_username,
      pass: account.config.mail_password,
    },
    logger: false,
    connectionTimeout: 15000,
    greetingTimeout: 10000,
    socketTimeout: 30000,
  })

  await client.connect()
  try {
    return await fn(client)
  } finally {
    try {
      await client.logout()
    } catch {
      try {
        client.close()
      } catch {
        // ignore close errors
      }
    }
  }
}

/**
 * Resolves a standard mailbox path on Hostinger IMAP using specialUse flags
 * first, then common name fallbacks (INBOX.Sent, Sent, etc.).
 */
export async function findSpecialFolder(
  client: ImapFlow,
  role: SpecialFolderRole
): Promise<string | null> {
  if (role === "inbox") return "INBOX"

  const mailboxes = await client.list()

  const specialUseMap: Record<Exclude<SpecialFolderRole, "inbox">, string> = {
    sent: "\\Sent",
    drafts: "\\Drafts",
    trash: "\\Trash",
    junk: "\\Junk",
  }

  const targetSpecialUse = specialUseMap[role]
  const bySpecialUse = mailboxes.find(
    (m) => (m.specialUse || "").toLowerCase() === targetSpecialUse.toLowerCase()
  )
  if (bySpecialUse) return bySpecialUse.path

  const namePatterns: Record<Exclude<SpecialFolderRole, "inbox">, RegExp> = {
    sent: /^(inbox\.)?(sent|sent items|sent messages|sent mail)$/i,
    drafts: /^(inbox\.)?(drafts|draft)$/i,
    trash: /^(inbox\.)?(trash|deleted|deleted items|bin)$/i,
    junk: /^(inbox\.)?(junk|spam|junk e-mail|bulk)$/i,
  }

  const byName = mailboxes.find(
    (m) => namePatterns[role].test(m.path) || namePatterns[role].test(m.name)
  )
  return byName ? byName.path : null
}

export interface ComposeEmailPayload {
  to?: string
  cc?: string
  bcc?: string
  subject?: string
  html?: string
  text?: string
  inReplyTo?: string
  references?: string
  attachments?: Array<{
    filename: string
    content: string // base64
    contentType?: string
  }>
}

/**
 * Builds a raw RFC822 MIME buffer using Nodemailer's MailComposer so we can
 * APPEND drafts to Drafts or sent messages to Sent on Hostinger IMAP.
 */
export async function buildRawMimeMessage(
  config: SmtpConfig,
  payload: ComposeEmailPayload
): Promise<Buffer> {
  const fromName = (config.mail_from_name || config.mail_username).replace(/^"|"$/g, "").trim()
  const fromAddress = config.mail_from || config.mail_username

  const mailOptions: any = {
    from: fromName ? `"${fromName}" <${fromAddress}>` : fromAddress,
    to: payload.to || undefined,
    cc: payload.cc || undefined,
    bcc: payload.bcc || undefined,
    subject: payload.subject || "",
    text: payload.text || undefined,
    html: payload.html || undefined,
    inReplyTo: payload.inReplyTo || undefined,
    references: payload.references || undefined,
    date: new Date(),
  }

  if (payload.attachments && payload.attachments.length > 0) {
    mailOptions.attachments = payload.attachments.map((att) => ({
      filename: att.filename,
      content: Buffer.from(att.content, "base64"),
      contentType: att.contentType || undefined,
    }))
  }

  const composer = new MailComposer(mailOptions)
  return await new Promise<Buffer>((resolve, reject) => {
    composer.compile().build((err: any, message: Buffer) => {
      if (err) reject(err)
      else resolve(message)
    })
  })
}

/**
 * Sends an email via the user's Hostinger SMTP server.
 */
export async function sendWebmailSmtp(
  config: SmtpConfig,
  payload: ComposeEmailPayload
) {
  const port = Number(config.mail_port) || 465
  const enc = (config.mail_encryption || "ssl").toLowerCase()
  const secure = enc === "ssl" || port === 465

  const transporter = nodemailer.createTransport({
    host: config.mail_host,
    port,
    secure,
    ...(enc === "tls" && !secure ? { requireTLS: true } : {}),
    auth: {
      user: config.mail_username,
      pass: config.mail_password,
    },
  })

  const fromName = (config.mail_from_name || config.mail_username).replace(/^"|"$/g, "").trim()
  const fromAddress = config.mail_from || config.mail_username

  const attachments = (payload.attachments || []).map((att) => ({
    filename: att.filename,
    content: Buffer.from(att.content, "base64"),
    contentType: att.contentType || undefined,
  }))

  return await transporter.sendMail({
    from: fromName ? `"${fromName}" <${fromAddress}>` : fromAddress,
    to: payload.to,
    cc: payload.cc || undefined,
    bcc: payload.bcc || undefined,
    subject: payload.subject || "(No subject)",
    text: payload.text || undefined,
    html: payload.html || undefined,
    inReplyTo: payload.inReplyTo || undefined,
    references: payload.references || undefined,
    attachments: attachments.length > 0 ? attachments : undefined,
  })
}

/**
 * Formats an ImapFlow envelope address list into a clean array.
 */
export function formatEnvelopeAddresses(
  list?: Array<{ name?: string; address?: string }>
): Array<{ name: string; address: string }> {
  if (!Array.isArray(list)) return []
  return list
    .filter((a) => a && (a.address || a.name))
    .map((a) => ({
      name: (a.name || "").trim(),
      address: (a.address || "").trim(),
    }))
}

/**
 * Recursively inspects IMAP BODYSTRUCTURE to detect if a message has attachments.
 */
export function hasAttachmentsInStructure(structure: any): boolean {
  if (!structure) return false
  if (
    structure.disposition &&
    String(structure.disposition).toLowerCase() === "attachment"
  ) {
    return true
  }
  if (structure.dispositionParameters?.filename || structure.parameters?.name) {
    const type = String(structure.type || "").toLowerCase()
    if (!type.startsWith("text/")) return true
  }
  if (Array.isArray(structure.childNodes)) {
    return structure.childNodes.some((child: any) => hasAttachmentsInStructure(child))
  }
  return false
}
