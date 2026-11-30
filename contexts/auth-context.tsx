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
  const profileRef = useRef<UserProfile | null>(null)

  const updateProfileState = (nextProfile: UserProfile | null) => {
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
        setUser(authUser)
        const userProfile = await fetchProfile(authUser.id)
        if (userProfile) {
          updateProfileState(userProfile)
        }
      } else {
        setUser(null)
        updateProfileState(null)
      }
    } catch (error) {
      console.error("Error refreshing profile:", error)
    }
  }

  useEffect(() => {
    let mounted = true

    // Safety fallback so UI never hangs indefinitely if network is completely down
    const initTimeout = setTimeout(() => {
      if (mounted && !initializedRef.current) {
        initializedRef.current = true
        setLoading(false)
      }
    }, 10000)

    const getInitialSession = async () => {
      try {
        const {
          data: { session },
        } = await supabase.auth.getSession()

        if (!mounted) return

        if (session?.user) {
          setUser(session.user)

          // Immediately hydrate from sessionStorage so page refresh renders without flicker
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

          // No cache yet — wait for profile BEFORE setting loading = false
          const userProfile = await fetchProfile(session.user.id)
          if (mounted) {
            updateProfileState(userProfile)
          }
        } else {
          setUser(null)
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

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange(async (event, session) => {
      if (!mounted) return

      // INITIAL_SESSION is already handled deterministically by getInitialSession above
      if (event === "INITIAL_SESSION") {
        return
      }

      if (event === "SIGNED_OUT" || !session?.user) {
        setUser(null)
        updateProfileState(null)
        if (!initializedRef.current) {
          initializedRef.current = true
          setLoading(false)
        }
        return
      }

      // SIGNED_IN, TOKEN_REFRESHED, USER_UPDATED
      setUser(session.user)

      // Keep existing profile visible while refreshing in background if same user
      const sameUserCached =
        profileRef.current?.auth_user_id === session.user.id
          ? profileRef.current
          : readCachedProfile(session.user.id)

      if (sameUserCached) {
        profileRef.current = sameUserCached
        setProfile(sameUserCached)
      }

      const freshProfile = await fetchProfile(session.user.id)
      if (mounted && freshProfile) {
        updateProfileState(freshProfile)
      }

      if (mounted && !initializedRef.current) {
        initializedRef.current = true
        setLoading(false)
      }
    })

    return () => {
      mounted = false
      clearTimeout(initTimeout)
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
        setUser(data.user)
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
    setUser(null)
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
