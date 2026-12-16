import { NextResponse } from "next/server"
import { requireAdminSection } from "@/lib/auth/require-admin"
import { denyAdminAccess } from "@/lib/auth/admin-response"
import { getFeatureFlag } from "@/lib/feature-flags/server"
import { ADMIN_PII_MASKING_FLAG } from "@/lib/feature-flags/backoffice"
import { maskPiiFields } from "@/lib/admin/pii"

const NO_STORE = { "Cache-Control": "private, no-store" }

/**
 * GET /api/admin/cooperatives — liste back-office (section « cooperatives »),
 * lecture service role après contrôle du rôle (B0 : plus de lecture directe en session).
 */
export async function GET() {
  try {
    const gate = await requireAdminSection("cooperatives")
    if (!gate.isAdmin || !gate.admin) {
      return denyAdminAccess(gate)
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
    // B2 (#107) : drapeau éteint → réponse inchangée ; allumé → téléphone et e-mail masqués.
    if (await getFeatureFlag(ADMIN_PII_MASKING_FLAG)) {
      return NextResponse.json(
        { cooperatives: (data ?? []).map((c) => maskPiiFields(c as Record<string, unknown>)), piiMasked: true },
        { headers: NO_STORE },
      )
    }
    return NextResponse.json({ cooperatives: data ?? [] }, { headers: NO_STORE })
  } catch (err) {
    console.error("[api/admin/cooperatives GET]", err)
    return NextResponse.json({ error: "Erreur serveur" }, { status: 500, headers: NO_STORE })
  }
}
