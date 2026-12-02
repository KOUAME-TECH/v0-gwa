import { NextResponse } from "next/server"
import { createClient } from "@/lib/supabase/server"

const ME_FIELDS = [
  "id", "email", "linked_email", "full_name", "phone", "phone_verified", "user_type", "sub_type", "country", "city",
  "address", "avatar_url", "bio", "is_verified", "rating", "total_reviews", "auth_method", "preferred_language",
  "profile_completion_pct", "onboarding_completed_at", "scg_score", "scg_badge", "scg_bancable", "scg_calculated_at",
  "created_at", "updated_at",
] as const

function pickMeFields(row: Record<string, unknown>) {
  const out: Record<string, unknown> = {}
  for (const f of ME_FIELDS) out[f] = row[f] ?? null
  return out as Record<(typeof ME_FIELDS)[number], any>
}

export async function GET() {
  try {
    const supabase = await createClient()
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser()

    if (authError || !user) {
      return NextResponse.json({ error: "Non authentifié" }, { status: 401 })
    }

    // Lecture du compte courant par profile_self() (SECURITY DEFINER) : les colonnes scg_* ne sont plus lisibles
    // par la session du membre (migration 087). Colonnes explicites : jamais de select('*').
    const { data: selfRows, error: profileError } = await supabase.rpc("profile_self")
    const selfRow = (Array.isArray(selfRows) ? selfRows[0] : selfRows) as Record<string, unknown> | null | undefined
    const profile = selfRow ? pickMeFields(selfRow) : null

    if (profileError) {
      console.error("[auth/me]", profileError.message)
      return NextResponse.json({ error: "Profil introuvable" }, { status: 404 })
    }

    return NextResponse.json({
      profile: profile
        ? {
            ...profile,
            email: profile.linked_email || profile.email || user.email || null,
            phone: profile.phone || user.phone || null,
          }
        : null,
      scg_score: profile?.scg_score ?? 0,
      identity: {
        auth_phone: user.phone || null,
        auth_email: user.email || null,
        linked: !!(profile?.phone && (profile?.linked_email || profile?.email || user.email)),
      },
    })
  } catch (err) {
    console.error("[auth/me]", err)
    return NextResponse.json({ error: "Erreur serveur" }, { status: 500 })
  }
}
