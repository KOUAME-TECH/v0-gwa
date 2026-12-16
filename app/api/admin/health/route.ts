import { NextResponse } from "next/server"
import { requireAdminSection } from "@/lib/auth/require-admin"
import { getFeatureFlag } from "@/lib/feature-flags/server"
import { ADMIN_SLA_FLAG } from "@/lib/feature-flags/backoffice"
import { runProbe } from "@/lib/admin/probes"

const NO_STORE = { "Cache-Control": "private, no-store" }

/**
 * GET /api/admin/health — B3 (#108) : sondes réelles (drapeau admin_sla, sinon 404).
 *  - database : SELECT d'une ligne de feature_flags en service role ;
 *  - auth : GET /auth/v1/health de Supabase (clé publique).
 * Aucun appel de paiement ni de SMS, aucune valeur de variable d'environnement renvoyée.
 */
export async function GET() {
  try {
    const gate = await requireAdminSection("dashboard")
    if (!gate.isAdmin || !gate.admin) {
      return NextResponse.json({ error: gate.error || "Accès refusé" }, { status: gate.user ? 403 : 401, headers: NO_STORE })
    }
    if (!(await getFeatureFlag(ADMIN_SLA_FLAG))) {
      return NextResponse.json({ error: "Fonctionnalité indisponible", code: "FEATURE_DISABLED" }, { status: 404, headers: NO_STORE })
    }
    const admin = gate.admin
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL
    const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY

    const probes = await Promise.all([
      runProbe("database", async (signal) => {
        const { error } = await admin.from("feature_flags").select("name").limit(1).abortSignal(signal)
        return !error
      }),
      runProbe("auth", async (signal) => {
        if (!url || !anon) return false
        const res = await fetch(`${url.replace(/\/$/, "")}/auth/v1/health`, {
          headers: { apikey: anon },
          cache: "no-store",
          signal,
        })
        return res.ok
      }),
    ])
    return NextResponse.json({ probes, checked_at: new Date().toISOString() }, { headers: NO_STORE })
  } catch (err) {
    console.error("[api/admin/health]", err instanceof Error ? err.message : "erreur")
    return NextResponse.json({ error: "Erreur serveur" }, { status: 500, headers: NO_STORE })
  }
}
