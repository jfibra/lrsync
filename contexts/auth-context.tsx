"use client"

import type React from "react"
import { createContext, useContext, useEffect, useRef, useState } from "react"
import type { User } from "@supabase/supabase-js"
import { supabase } from "@/lib/supabase/client"
import type { UserProfile } from "@/types/auth"

interface AuthContextType {
  user: User | null
  profile: UserProfile | null
  loading: boolean
  signIn: (email: string, password: string) => Promise<{ error?: string }>
  signOut: () => Promise<void>
  refreshProfile: () => Promise<void>
}

const AuthContext = createContext<AuthContextType | undefined>(undefined)

const PROFILE_CACHE_KEY = "lrsync_cached_profile_v1"

function readCachedProfile(authUserId: string): UserProfile | null {
  if (typeof window === "undefined") return null
  try {
    const raw = window.sessionStorage.getItem(PROFILE_CACHE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (parsed && parsed.auth_user_id === authUserId) {
      return parsed as UserProfile
    }
  } catch {
    // ignore storage errors
  }
  return null
}

function sameJson(a: unknown, b: unknown): boolean {
  try {
    return JSON.stringify(a) === JSON.stringify(b)
  } catch {
    return false
  }
}

/** Identity fields of the auth user; timestamps that change on a token refresh are ignored. */
function userIdentity(u: User) {
  return {
    id: u.id,
    email: u.email,
    phone: u.phone,
    role: u.role,
    aud: u.aud,
    email_confirmed_at: u.email_confirmed_at,
    app_metadata: u.app_metadata,
    user_metadata: u.user_metadata,
  }
}

function writeCachedProfile(profile: UserProfile | null) {
  if (typeof window === "undefined") return
  try {
    if (profile) {
      window.sessionStorage.setItem(PROFILE_CACHE_KEY, JSON.stringify(profile))
    } else {
      window.sessionStorage.removeItem(PROFILE_CACHE_KEY)
    }
  } catch {
    // ignore storage errors
  }
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null)
  const [profile, setProfile] = useState<UserProfile | null>(null)
  const [loading, setLoading] = useState(true)
  const initializedRef = useRef(false)
  const userRef = useRef<User | null>(null)
  const profileRef = useRef<UserProfile | null>(null)

  // Supabase re-emits SIGNED_IN / TOKEN_REFRESHED when a browser tab regains focus. Keep the
  // same user/profile object when nothing changed, so pages keyed on them don't reload.
  const updateUserState = (nextUser: User | null) => {
    const prev = userRef.current
    if (prev === nextUser) return
    if (prev && nextUser && sameJson(userIdentity(prev), userIdentity(nextUser))) return
    userRef.current = nextUser
    setUser(nextUser)
  }

  const updateProfileState = (nextProfile: UserProfile | null) => {
    const prev = profileRef.current
    if (prev === nextProfile) return
    if (prev && nextProfile && sameJson(prev, nextProfile)) return
    profileRef.current = nextProfile
    setProfile(nextProfile)
    writeCachedProfile(nextProfile)
  }

  const fetchProfile = async (authUserId: string): Promise<UserProfile | null> => {
    try {
      const { data, error } = await supabase
        .from("user_profiles")
        .select("*")
        .eq("auth_user_id", authUserId)
        .single()

      if (error) {
        if (error.code === "PGRST116") {
          return null
        }
        console.error("Error fetching profile:", error)
        return null
      }

      return data as UserProfile
    } catch (error) {
      console.error("Error fetching profile:", error)
      return null
    }
  }

  const refreshProfile = async () => {
    try {
      const {
        data: { user: authUser },
      } = await supabase.auth.getUser()

      if (authUser) {
        updateUserState(authUser)
        const userProfile = await fetchProfile(authUser.id)
        if (userProfile) {
          updateProfileState(userProfile)
        }
      } else {
        updateUserState(null)
        updateProfileState(null)
      }
    } catch (error) {
      console.error("Error refreshing profile:", error)
    }
  }

  useEffect(() => {
    let mounted = true
    let deferredTimer: ReturnType<typeof setTimeout> | null = null

    // Safety fallback so UI never hangs indefinitely
    const initTimeout = setTimeout(() => {
      if (mounted && !initializedRef.current) {
        initializedRef.current = true
        setLoading(false)
      }
    }, 8000)

    const getInitialSession = async () => {
      try {
        const {
          data: { session },
        } = await supabase.auth.getSession()

        if (!mounted) return

        if (session?.user) {
          updateUserState(session.user)

          // Hydrate cached profile immediately for zero-flicker refresh
          const cached = readCachedProfile(session.user.id)
          if (cached) {
            profileRef.current = cached
            setProfile(cached)
            initializedRef.current = true
            setLoading(false)
            clearTimeout(initTimeout)

            // Refresh profile silently in background
            fetchProfile(session.user.id).then((fresh) => {
              if (mounted && fresh) {
                updateProfileState(fresh)
              }
            })
            return
          }

          // No cache yet — fetch profile before ending loading state
          const userProfile = await fetchProfile(session.user.id)
          if (mounted) {
            updateProfileState(userProfile)
          }
        } else {
          updateUserState(null)
          updateProfileState(null)
        }
      } catch (error) {
        console.error("Error getting initial session:", error)
      } finally {
        if (mounted) {
          initializedRef.current = true
          setLoading(false)
          clearTimeout(initTimeout)
        }
      }
    }

    getInitialSession()

    // IMPORTANT: Never await supabase.from(...) synchronously inside onAuthStateChange!
    // Supabase JS v2 holds an internal auth lock during onAuthStateChange callbacks;
    // awaiting a DB query inside it deadlocks all subsequent Supabase queries on the page.
    // Defer DB profile fetches with setTimeout(..., 0) so the auth lock is released first.
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event, session) => {
      if (!mounted) return

      if (event === "INITIAL_SESSION") {
        return
      }

      if (deferredTimer) {
        clearTimeout(deferredTimer)
        deferredTimer = null
      }

      if (event === "SIGNED_OUT" || !session?.user) {
        updateUserState(null)
        updateProfileState(null)
        if (!initializedRef.current) {
          initializedRef.current = true
          setLoading(false)
        }
        return
      }

      // SIGNED_IN, TOKEN_REFRESHED, USER_UPDATED
      const authedUser = session.user
      updateUserState(authedUser)

      // A different user (or none yet): show their cached profile while the fresh one loads
      if (profileRef.current?.auth_user_id !== authedUser.id) {
        const cached = readCachedProfile(authedUser.id)
        if (cached) {
          profileRef.current = cached
          setProfile(cached)
        }
      }

      deferredTimer = setTimeout(async () => {
        const freshProfile = await fetchProfile(authedUser.id)
        if (!mounted) return
        if (freshProfile) {
          updateProfileState(freshProfile)
        }
        if (!initializedRef.current) {
          initializedRef.current = true
          setLoading(false)
        }
      }, 0)
    })

    return () => {
      mounted = false
      clearTimeout(initTimeout)
      if (deferredTimer) clearTimeout(deferredTimer)
      subscription.unsubscribe()
    }
  }, [])

  const signIn = async (email: string, password: string) => {
    try {
      setLoading(true)

      const { data, error } = await supabase.auth.signInWithPassword({
        email,
        password,
      })

      if (error) {
        console.error("Sign in error:", error)
        return { error: error.message }
      }

      if (data.user) {
        updateUserState(data.user)
        const userProfile = await fetchProfile(data.user.id)
        if (userProfile) {
          updateProfileState(userProfile)
          await supabase
            .from("user_profiles")
            .update({ last_login_at: new Date().toISOString() })
            .eq("auth_user_id", data.user.id)
        }
      }

      return {}
    } catch (error) {
      console.error("Sign in error:", error)
      return { error: "An unexpected error occurred" }
    } finally {
      setLoading(false)
    }
  }

  const signOut = async () => {
    await supabase.auth.signOut()
    updateUserState(null)
    updateProfileState(null)
  }

  return (
    <AuthContext.Provider
      value={{
        user,
        profile,
        loading,
        signIn,
        signOut,
        refreshProfile,
      }}
    >
      {children}
    </AuthContext.Provider>
  )
}

export function useAuth() {
  const context = useContext(AuthContext)
  if (context === undefined) {
    throw new Error("useAuth must be used within an AuthProvider")
  }
  return context
}
