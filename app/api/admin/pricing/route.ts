import { NextResponse, type NextRequest } from "next/server"
import { requireAdminSection } from "@/lib/auth/require-admin"
import { canEditCommercialSettings, isSuperAdmin } from "@/lib/auth/admin-permissions"
import { assertSameOrigin } from "@/lib/security/csrf"
import { checkRateLimit } from "@/lib/security/rate-limiter"
import { platformPricingFromRows } from "@/lib/pricing/margin-simulator"
import { loadGridParams } from "@/lib/pricing/grid-server"
import {
  applyPlanPatch,
  applyPricingSettings,
  isFieldError,
  parsePlanPatch,
  parsePricingSettings,
} from "@/lib/pricing/admin-pricing-apply"
import { fetchFeatureFlag } from "@/lib/feature-flags/core"
import { FOUR_EYES_PRICING_FLAG, createChangeRequest } from "@/lib/admin/four-eyes"

/** Réglages plateforme lus par gwa_quote_pricing (lecture seule ici). */
const PLATFORM_PRICING_KEYS = [
  "buyer_service_fee_fixed",
  "franchise_surplus_rate",
  "franchise_surplus_mode",
  "payout_fee_cost",
] as const

export async function GET() {
  try {
    const gate = await requireAdminSection("pricing")
    if (!gate.isAdmin || !gate.admin) {
      return NextResponse.json(
        { error: gate.error || "Accès refusé" },
        { status: gate.user ? 403 : 401 },
      )
    }
    const [plans, settings, audit, platformRows, grid, paramAudit] = await Promise.all([
      gate.admin.from("pricing_plans").select("*").order("target").order("monthly_fee"),
      gate.admin.from("pricing_settings").select("*").eq("id", 1).maybeSingle(),
      gate.admin
        .from("pricing_plan_audit")
        .select("id, plan_id, actor_id, action, before_state, after_state, created_at")
        .order("created_at", { ascending: false })
        .limit(30),
      gate.admin.from("platform_settings").select("key, value").in("key", [...PLATFORM_PRICING_KEYS]),
      // 089 : paramètres par pays (null si la migration n'est pas appliquée).
      loadGridParams(gate.admin).catch(() => null),
      gate.admin
        .from("pricing_param_audit")
        .select("id, table_name, row_key, action, old_value, new_value, actor_id, db_role, changed_at")
        .order("changed_at", { ascending: false })
        .limit(30),
    ])
    if (plans.error) {
      return NextResponse.json(
        { error: "Migration 067 requise", code: "MIGRATION_REQUIRED" },
        { status: 503 },
      )
    }
    return NextResponse.json({
      plans: plans.data ?? [],
      settings: settings.data,
      audit: audit.data ?? [],
      platform: { ...platformPricingFromRows(platformRows.data), ...(grid ? { grid } : {}) },
      // Simulation zéro perte réservée au super_admin (UX ; le calcul reste côté navigateur, aucun effet sur les prix).
      can_simulate_zero_loss: gate.role ? isSuperAdmin(gate.role.role) : false,
      param_audit: paramAudit?.error ? [] : (paramAudit?.data ?? []),
    })
  } catch (err) {
    console.error("[api/admin/pricing GET]", err)
    return NextResponse.json({ error: "Erreur serveur" }, { status: 500 })
  }
}

/**
 * PATCH /api/admin/pricing — super_admin | finance_admin.
 * four_eyes_pricing éteint (défaut) : application immédiate, comportement historique.
 * four_eyes_pricing allumé (D4 #105) : création d'une demande (202) que seule une AUTRE personne
 * super_admin | finance_admin peut approuver (POST /api/admin/change-requests/[id]). Motif obligatoire.
 */
export async function PATCH(request: NextRequest) {
  try {
    const csrf = assertSameOrigin(request)
    if (csrf) return csrf
    const rate = await checkRateLimit("API_CREATE")
    if (!rate.success) {
      return NextResponse.json({ error: "Trop de requêtes" }, { status: 429 })
    }
    const gate = await requireAdminSection("pricing")
    if (!gate.isAdmin || !gate.admin || !gate.user || !gate.role) {
      return NextResponse.json(
        { error: gate.error || "Accès refusé" },
        { status: gate.user ? 403 : 401 },
      )
    }
    if (!canEditCommercialSettings(gate.role.role)) {
      return NextResponse.json(
        { error: "Seul un responsable financier peut modifier ces montants." },
        { status: 403 },
      )
    }

    const body = await request.json().catch(() => null)
    const fourEyes = await fetchFeatureFlag(FOUR_EYES_PRICING_FLAG)
    const reason = typeof body?.reason === "string" ? body.reason.trim() : ""
    if (fourEyes && reason.length < 3) {
      return NextResponse.json({ error: "Motif obligatoire (double validation active)" }, { status: 400 })
    }

    if (body?.settings) {
      const next = parsePricingSettings(body.settings)
      if (isFieldError(next)) {
        return NextResponse.json({ error: next.error }, { status: 400 })
      }
      if (fourEyes) {
        const created = await createChangeRequest(gate.admin, {
          kind: "pricing_settings_update",
          target_id: "pricing_settings:1",
          payload: { next },
          reason: reason.slice(0, 500),
          requested_by: gate.user.id,
        })
        if (!created.ok) return NextResponse.json({ error: created.error }, { status: created.status })
        return NextResponse.json({ success: true, pending: true, change_request_id: created.id }, { status: 202 })
      }
      const applied = await applyPricingSettings(gate.admin, gate.user.id, next)
      if (!applied.ok) return NextResponse.json({ error: applied.error }, { status: applied.status })
      return NextResponse.json({ success: true })
    }

    const planId = String(body?.plan_id || "")
    if (!planId) return NextResponse.json({ error: "plan_id requis" }, { status: 400 })

    const { data: existing, error: findError } = await gate.admin
      .from("pricing_plans")
      .select("id")
      .eq("id", planId)
      .maybeSingle()
    if (findError || !existing) {
      return NextResponse.json({ error: "Offre introuvable" }, { status: 404 })
    }

    const fields = parsePlanPatch(body?.patch)
    if (isFieldError(fields)) {
      return NextResponse.json({ error: fields.error }, { status: 400 })
    }

    if (fourEyes) {
      const created = await createChangeRequest(gate.admin, {
        kind: "pricing_plan_update",
        target_id: planId,
        payload: { patch: fields },
        reason: reason.slice(0, 500),
        requested_by: gate.user.id,
      })
      if (!created.ok) return NextResponse.json({ error: created.error }, { status: created.status })
      return NextResponse.json({ success: true, pending: true, change_request_id: created.id }, { status: 202 })
    }

    const applied = await applyPlanPatch(gate.admin, gate.user.id, planId, fields)
    if (!applied.ok) return NextResponse.json({ error: applied.error }, { status: applied.status })
    return NextResponse.json({ success: true, plan: applied.data })
  } catch (err) {
    console.error("[api/admin/pricing PATCH]", err)
    return NextResponse.json({ error: "Erreur serveur" }, { status: 500 })
  }
}
