import { NextResponse } from "next/server"
import { requireAdminSection } from "@/lib/auth/require-admin"

const NO_STORE = { "Cache-Control": "private, no-store" }

/**
 * GET /api/admin/cooperatives — liste back-office (section « cooperatives »),
 * lecture service role après contrôle du rôle (B0 : plus de lecture directe en session).
 */
export async function GET() {
  try {
    const gate = await requireAdminSection("cooperatives")
    if (!gate.isAdmin || !gate.admin) {
      return NextResponse.json(
        { error: gate.error || "Accès refusé" },
        { status: gate.user ? 403 : 401, headers: NO_STORE },
      )
    }
    const { data, error } = await gate.admin
      .from("cooperatives")
      .select("id, name, sector, city, country, is_verified, phone, email, created_at, validation_status")
      .order("created_at", { ascending: false })
      .limit(200)
    if (error) {
      console.error("[api/admin/cooperatives GET]", error.message)
      return NextResponse.json({ error: "Lecture des coopératives impossible" }, { status: 500, headers: NO_STORE })
    }
    return NextResponse.json({ cooperatives: data ?? [] }, { headers: NO_STORE })
  } catch (err) {
    console.error("[api/admin/cooperatives GET]", err)
    return NextResponse.json({ error: "Erreur serveur" }, { status: 500, headers: NO_STORE })
  }
}
