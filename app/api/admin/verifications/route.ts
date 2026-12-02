import { NextResponse } from "next/server"
import { requireAdminSection } from "@/lib/auth/require-admin"

/**
 * GET /api/admin/verifications — demandes de vérification pour le back-office.
 * Lecture par la service role APRÈS contrôle admin : l'email du demandeur (profiles.email)
 * n'est pas lisible par la session `authenticated` (liste blanche de colonnes, 087).
 */
export async function GET() {
  try {
    const gate = await requireAdminSection("verifications")
    if (!gate.isAdmin || !gate.admin) {
      return NextResponse.json({ error: gate.error || "Accès refusé" }, { status: gate.user ? 403 : 401 })
    }

    const { data, error } = await gate.admin
      .from("verification_requests")
      .select(
        `
        *,
        profiles:user_id (full_name, email, user_type, avatar_url, city, country),
        cooperatives:cooperative_id (name, registration_number)
      `,
      )
      .order("created_at", { ascending: false })

    if (error) {
      console.error("[api/admin/verifications GET]", error.message)
      return NextResponse.json({ error: "Lecture des vérifications impossible" }, { status: 500 })
    }
    return NextResponse.json({ requests: data ?? [] }, { headers: { "Cache-Control": "no-store" } })
  } catch (err) {
    console.error("[api/admin/verifications GET]", err)
    return NextResponse.json({ error: "Erreur serveur" }, { status: 500 })
  }
}
