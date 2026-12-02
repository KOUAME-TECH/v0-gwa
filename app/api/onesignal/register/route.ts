import { NextResponse } from "next/server"
import { assertSameOrigin } from "@/lib/security/csrf"
import { createClient } from "@/lib/supabase/server"
import { createAdminClient } from "@/lib/supabase/admin"

export async function POST(request: Request) {
  const csrf = assertSameOrigin(request)
  if (csrf) return csrf

  try {
    const supabase = await createClient()
    const {
      data: { user },
    } = await supabase.auth.getUser()

    if (!user) {
      return NextResponse.json({ error: "Non authentifié" }, { status: 401 })
    }

    const body = await request.json()
    const playerId = body?.onesignal_player_id ?? body?.player_id

    if (!playerId || typeof playerId !== "string" || playerId.length < 8) {
      return NextResponse.json(
        { error: "Identifiant OneSignal invalide" },
        { status: 400 },
      )
    }

    // onesignal_player_id n'est plus lisible/retournable avec la session membre (087, liste blanche de colonnes) :
    // écriture par service_role APRÈS contrôle de session. L'id de la ligne vient de la session, jamais du body.
    const admin = createAdminClient()
    const { data: profile, error } = await admin
      .from("profiles")
      .update({
        onesignal_player_id: playerId,
        updated_at: new Date().toISOString(),
      })
      .eq("id", user.id)
      .select("id")
      .maybeSingle()

    if (error) {
      console.error("[onesignal/register]", error.message)
      return NextResponse.json(
        { error: "Impossible d'enregistrer le token push" },
        { status: 400 },
      )
    }

    return NextResponse.json({
      success: true,
      profile_id: profile?.id,
      onesignal_player_id: profile ? playerId : undefined,
    })
  } catch (err) {
    console.error("[onesignal/register]", err)
    return NextResponse.json({ error: "Erreur serveur" }, { status: 500 })
  }
}
