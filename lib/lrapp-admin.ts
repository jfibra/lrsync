/**
 * Server-only client for LR App's Admin endpoints (https://leuteriorealty.com/api/lrapp/admin/...).
 * Signs in with the LR App service account (LRAPP_LOGIN_EMAIL / LRAPP_LOGIN_PASSWORD, which must
 * have the Admin portal role) or uses LRAPP_API_TOKEN, caches the Sanctum token, and signs in again
 * once when LR App answers 401.
 */

export const LRAPP_BASE_URL = "https://leuteriorealty.com/api/lrapp"

let cachedToken: string | null = null

async function login(): Promise<string | null> {
  const email = (process.env.LRAPP_LOGIN_EMAIL || "").trim()
  const password = (process.env.LRAPP_LOGIN_PASSWORD || "").trim()
  if (!email || !password) return null
  const res = await fetch(`${LRAPP_BASE_URL}/login`, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ email, password }).toString(),
    cache: "no-store",
  })
  if (!res.ok) return null
  const data = await res.json().catch(() => ({}))
  return typeof data?.token === "string" ? data.token : null
}

async function getToken(forceRefresh: boolean): Promise<string | null> {
  if (!forceRefresh && cachedToken) return cachedToken
  cachedToken = await login()
  if (!cachedToken) cachedToken = (process.env.LRAPP_API_TOKEN || "").trim() || null
  return cachedToken
}

export interface LrappResult {
  status: number
  body: any
}

/** GET an LR App admin path (e.g. "/admin/split-commissions") with query params. */
export async function lrappAdminGet(path: string, params?: URLSearchParams): Promise<LrappResult> {
  const url = `${LRAPP_BASE_URL}${path}${params && params.toString() ? `?${params.toString()}` : ""}`
  for (const forceRefresh of [false, true]) {
    const token = await getToken(forceRefresh)
    if (!token) {
      return { status: 503, body: { success: false, message: "LR App sign-in is not configured on the server." } }
    }
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      cache: "no-store",
    })
    if (res.status === 401 && !forceRefresh) continue
    const text = await res.text()
    let body: any
    try {
      body = text ? JSON.parse(text) : null
    } catch {
      body = { success: false, message: `LR App returned an unexpected response (${res.status}).` }
    }
    return { status: res.status, body }
  }
  return { status: 401, body: { success: false, message: "LR App refused the sign-in." } }
}
