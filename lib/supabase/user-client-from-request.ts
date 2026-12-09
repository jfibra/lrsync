import type { NextRequest } from "next/server"
import { createClient, type SupabaseClient } from "@supabase/supabase-js"
import { createServerClient } from "@/lib/supabase/server"

/**
 * Returns a Supabase client acting as the signed-in user (so RLS applies), or null when
 * the request has no valid session. Accepts `Authorization: Bearer <access_token>` from the
 * browser client, falling back to the cookie session.
 */
export async function getUserClientFromRequest(request: NextRequest): Promise<SupabaseClient | null> {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  if (!supabaseUrl || !supabaseAnonKey) return null

  const authHeader = request.headers.get("authorization") || ""
  if (authHeader.toLowerCase().startsWith("bearer ")) {
    const token = authHeader.slice(7).trim()
    if (token) {
      const supabase = createClient(supabaseUrl, supabaseAnonKey, {
        auth: { autoRefreshToken: false, persistSession: false },
        global: { headers: { Authorization: `Bearer ${token}` } },
      })
      const { data, error } = await supabase.auth.getUser(token)
      if (!error && data?.user) return supabase
    }
  }

  try {
    const serverSupabase = await createServerClient()
    const { data, error } = await serverSupabase.auth.getUser()
    if (!error && data?.user) return serverSupabase
  } catch {
    // ignore cookie fallback error
  }
  return null
}
