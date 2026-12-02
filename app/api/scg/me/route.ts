import { NextResponse } from "next/server"
import { createClient } from "@/lib/supabase/server"
import { GET as getScgProfile } from "@/app/api/scg/[profileId]/route"

/**
 * GET /api/scg/me — score du compte connecté (087 : profiles.scg_* n'est plus lisible en session).
 * Le contrôle de session est fait ici ; la lecture (service role) est celle de /api/scg/[profileId],
 * appelée avec l'identifiant du compte connecté : aucun paramètre fourni par le client.
 */
export async function GET(request: Request) {
  try {
    const session = await createClient()
    const {
      data: { user },
    } = await session.auth.getUser()
    if (!user) {
      return NextResponse.json({ error: "Non authentifié" }, { status: 401, headers: { "Cache-Control": "private, no-store" } })
    }
    const res = await getScgProfile(request, { params: Promise.resolve({ profileId: user.id }) })
    res.headers.set("Cache-Control", "private, no-store")
    return res
  } catch (err) {
    console.error("[scg/me]", err)
    return NextResponse.json({ error: "Erreur serveur" }, { status: 500, headers: { "Cache-Control": "private, no-store" } })
  }
}
