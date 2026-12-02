import { NextResponse, type NextRequest } from "next/server"
import { requireAdminSection } from "@/lib/auth/require-admin"
import { checkRateLimit } from "@/lib/security/rate-limiter"
import { evaluateOrderMargins, platformPricingFromRows, type OrderMarginRow } from "@/lib/pricing/margin-simulator"

const ALLOWED_PERIODS = new Set([7, 30, 90, 365])
const MAX_ORDERS = 2000
const MAX_ALERTS_RETURNED = 10

/**
 * GET /api/admin/margin-alerts?period=30
 * Commandes sous le seuil de marge. Lecture seule, section « finances » (admin actif),
 * lecture en service role APRÈS le contrôle de rôle. Ne lit aucune colonne de profiles.
 * Aucun nom, e-mail ni téléphone dans la réponse : numéro de commande, offre, montants.
 */
/** Données financières admin : jamais en cache partagé, quel que soit le statut. */
const NO_STORE = "private, no-store"

export async function GET(request: NextRequest) {
  const res = await handleGet(request)
  res.headers.set("Cache-Control", NO_STORE)
  return res
}

async function handleGet(request: NextRequest) {
  try {
    const rate = await checkRateLimit("API_CREATE")
    if (!rate.success) {
      return NextResponse.json({ error: "Trop de requêtes" }, { status: 429 })
    }
    const gate = await requireAdminSection("finances")
    if (!gate.isAdmin || !gate.admin) {
      return NextResponse.json(
        { error: gate.error || "Accès refusé" },
        { status: gate.user ? 403 : 401 },
      )
    }

    const periodRaw = Number(request.nextUrl.searchParams.get("period") || 30)
    const periodDays = ALLOWED_PERIODS.has(periodRaw) ? periodRaw : 30
    const since = new Date()
    since.setDate(since.getDate() - periodDays)

    const admin = gate.admin
    const [settings, plans, orders, platformRows] = await Promise.all([
      admin.from("pricing_settings").select("aggregator_rate, aggregator_fixed, margin_alert_fcfa").eq("id", 1).maybeSingle(),
      admin.from("pricing_plans").select("id, name, franchise_threshold"),
      admin
        .from("orders")
        .select(
          "id, order_number, total_amount, product_price, seller_commission, commission_fcfa, buyer_service_fee, service_fee, pricing_plan_id, payment_status, status, created_at",
        )
        .gte("created_at", since.toISOString())
        .order("created_at", { ascending: false })
        .limit(MAX_ORDERS),
      admin.from("platform_settings").select("key, value").eq("key", "franchise_surplus_mode"),
    ])

    if (settings.error || !settings.data) {
      return NextResponse.json({ error: "Réglages de marge indisponibles" }, { status: 503 })
    }
    if (orders.error) {
      return NextResponse.json({ error: "Commandes indisponibles" }, { status: 400 })
    }

    const aggregator = {
      rate: Number(settings.data.aggregator_rate) || 0,
      fixed: Number(settings.data.aggregator_fixed) || 0,
      alertBelow: Number(settings.data.margin_alert_fcfa) || 0,
    }
    const rows = ((orders.data ?? []) as (OrderMarginRow & { payment_status?: string | null; status?: string | null })[]).filter(
      (o) => o.payment_status !== "failed" && o.status !== "cancelled",
    )
    const result = evaluateOrderMargins(
      rows,
      aggregator,
      (plans.data ?? []).map((p) => ({
        id: String(p.id),
        name: String(p.name),
        franchise_threshold: Number(p.franchise_threshold) || 0,
      })),
    )

    return NextResponse.json({
      period: periodDays,
      threshold_fcfa: aggregator.alertBelow,
      surplus_mode: platformPricingFromRows(platformRows.data).surplusMode,
      evaluated: result.evaluated,
      skipped: result.skipped,
      truncated: (orders.data ?? []).length >= MAX_ORDERS,
      losses: result.losses,
      low: result.low,
      alerts: result.alerts.slice(0, MAX_ALERTS_RETURNED),
    })
  } catch (err) {
    console.error("[api/admin/margin-alerts]", err)
    return NextResponse.json({ error: "Erreur serveur" }, { status: 500 })
  }
}
