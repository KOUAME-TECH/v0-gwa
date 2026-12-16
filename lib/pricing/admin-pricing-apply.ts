import type { SupabaseClient } from "@supabase/supabase-js"

/**
 * Validation et application des modifications de grille (PATCH /api/admin/pricing).
 * Extrait de la route sans changement de comportement (D4 #105) : la route applique
 * directement quand four_eyes_pricing est éteint ; sinon l'application a lieu à
 * l'approbation d'une demande change_requests par une 2e personne.
 */

export const PLAN_FIELDS = [
  "monthly_fee",
  "commission_rate",
  "buyer_service_fee_fixed",
  "buyer_service_fee_rate",
  "franchise_threshold",
  "franchise_cap",
  "switch_threshold",
  "is_active",
] as const

export type FieldError = { error: string }

export function isFieldError(value: unknown): value is FieldError {
  return Boolean(value) && typeof value === "object" && "error" in (value as object)
}

export function intField(value: unknown, allowNull: boolean): number | null | FieldError {
  if (value === null || value === "") return allowNull ? null : { error: "nombre requis" }
  const n = Number(value)
  if (!Number.isInteger(n) || n < 0) return { error: "entier positif requis" }
  return n
}

export function rateField(value: unknown): number | FieldError {
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0 || n > 1) return { error: "taux entre 0 et 1" }
  return n
}

export type PricingSettingsNext = { aggregator_rate: number; aggregator_fixed: number; margin_alert_fcfa: number }

export function parsePricingSettings(raw: Record<string, unknown> | null | undefined): PricingSettingsNext | FieldError {
  const aggregatorRate = rateField(raw?.aggregator_rate)
  const aggregatorFixed = intField(raw?.aggregator_fixed, false)
  const alert = intField(raw?.margin_alert_fcfa, false)
  if (isFieldError(aggregatorRate) || isFieldError(aggregatorFixed) || isFieldError(alert)) {
    return { error: "Paramètres simulateur invalides" }
  }
  return { aggregator_rate: aggregatorRate, aggregator_fixed: aggregatorFixed as number, margin_alert_fcfa: alert as number }
}

/** Champs validés du plan (sans updated_at). Message d'erreur identique à l'historique. */
export function parsePlanPatch(raw: Record<string, unknown> | null | undefined): Record<string, unknown> | FieldError {
  const patch: Record<string, unknown> = {}
  for (const key of PLAN_FIELDS) {
    if (!(key in (raw || {}))) continue
    const value = (raw as Record<string, unknown>)[key]
    if (key === "is_active") {
      patch[key] = Boolean(value)
      continue
    }
    if (key === "commission_rate" || key === "buyer_service_fee_rate") {
      const parsed = rateField(value)
      if (isFieldError(parsed)) return { error: key + ": " + parsed.error }
      patch[key] = parsed
      continue
    }
    const parsed = intField(value, key === "switch_threshold")
    if (isFieldError(parsed)) return { error: key + ": " + parsed.error }
    patch[key] = parsed
  }
  return patch
}

export type ApplyResult = { ok: true; data?: unknown } | { ok: false; status: number; error: string }

export async function applyPricingSettings(
  admin: SupabaseClient,
  actorId: string,
  next: PricingSettingsNext,
  meta: Record<string, unknown> = {},
): Promise<ApplyResult> {
  const { data: before } = await admin.from("pricing_settings").select("*").eq("id", 1).maybeSingle()
  const row = { ...next, updated_at: new Date().toISOString() }
  const { error } = await admin.from("pricing_settings").update(row).eq("id", 1)
  if (error) return { ok: false, status: 400, error: error.message }
  await admin.from("pricing_plan_audit").insert({
    actor_id: actorId,
    action: "settings_update",
    before_state: before,
    after_state: Object.keys(meta).length ? { ...row, four_eyes: meta } : row,
  })
  return { ok: true }
}

export async function applyPlanPatch(
  admin: SupabaseClient,
  actorId: string,
  planId: string,
  fields: Record<string, unknown>,
  meta: Record<string, unknown> = {},
): Promise<ApplyResult> {
  const { data: before, error: findError } = await admin.from("pricing_plans").select("*").eq("id", planId).maybeSingle()
  if (findError || !before) return { ok: false, status: 404, error: "Offre introuvable" }
  const patch = { updated_at: new Date().toISOString(), ...fields }
  const { data: after, error } = await admin.from("pricing_plans").update(patch).eq("id", planId).select("*").single()
  if (error) return { ok: false, status: 400, error: error.message }
  await admin.from("pricing_plan_audit").insert({
    plan_id: planId,
    actor_id: actorId,
    action: "plan_update",
    before_state: before,
    after_state: after,
  })
  await admin.from("audit_logs").insert({
    action: "pricing_plan_update",
    user_id: actorId,
    target_id: planId,
    target_type: "pricing_plans",
    metadata: Object.keys(meta).length ? { before, after, four_eyes: meta } : { before, after },
    severity: "warning",
  })
  return { ok: true, data: after }
}
