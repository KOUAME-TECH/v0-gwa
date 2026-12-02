import { type NextRequest, NextResponse } from "next/server"
import { requireAdminSection } from "@/lib/auth/require-admin"
import { AdminAnalyticsError, loadAdminAnalytics, parseAnalyticsPeriod } from "@/lib/admin/analytics"

const NO_STORE = { "Cache-Control": "private, no-store" }

/**
 * GET /api/admin/analytics?period=week|month|year|all
 * KPI back-office : contrôle de la section « analytics », puis lecture service role.
 * Ne renvoie que des agrégats.
 */
export async function GET(request: NextRequest) {
  try {
    const gate = await requireAdminSection("analytics")
    if (!gate.isAdmin || !gate.admin) {
      return NextResponse.json(
        { error: gate.error || "Accès refusé" },
        { status: gate.user ? 403 : 401, headers: NO_STORE },
      )
    }
    const period = parseAnalyticsPeriod(request.nextUrl.searchParams.get("period"))
    const data = await loadAdminAnalytics(gate.admin, period)
    return NextResponse.json({ period, data }, { headers: NO_STORE })
  } catch (err) {
    console.error("[api/admin/analytics GET]", err instanceof AdminAnalyticsError ? err.message : err)
    return NextResponse.json({ error: "Statistiques indisponibles" }, { status: 500, headers: NO_STORE })
  }
}
