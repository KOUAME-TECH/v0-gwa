import { NextResponse } from "next/server"
import { requireAdminSection } from "@/lib/auth/require-admin"

/**
 * GET /api/admin/disputes — liste des litiges pour le back-office.
 * Lecture par la service role APRÈS contrôle admin : l'email de l'ouvreur (profiles.email)
 * n'est pas lisible par la session `authenticated` (liste blanche de colonnes, 087).
 */
export async function GET() {
  try {
    const gate = await requireAdminSection("disputes")
    if (!gate.isAdmin || !gate.admin) {
      return NextResponse.json({ error: gate.error || "Accès refusé" }, { status: gate.user ? 403 : 401 })
    }

    const { data, error } = await gate.admin
      .from("disputes")
      .select(
        `
        *,
        orders:order_id (order_number, total_amount, status, buyer_id, seller_id),
        opener:opened_by (full_name, email, avatar_url),
        assignee:assigned_to (full_name)
      `,
      )
      .order("created_at", { ascending: false })

    if (error) {
      console.error("[api/admin/disputes GET]", error.message)
      return NextResponse.json({ error: "Lecture des litiges impossible" }, { status: 500 })
    }
    return NextResponse.json({ disputes: data ?? [] }, { headers: { "Cache-Control": "no-store" } })
  } catch (err) {
    console.error("[api/admin/disputes GET]", err)
    return NextResponse.json({ error: "Erreur serveur" }, { status: 500 })
  }
}
