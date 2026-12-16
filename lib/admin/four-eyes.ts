import type { SupabaseClient } from "@supabase/supabase-js"
import { applyPlanPatch, applyPricingSettings, type ApplyResult, type PricingSettingsNext } from "@/lib/pricing/admin-pricing-apply"
import { clearFeatureFlagCache } from "@/lib/feature-flags/core"

/**
 * Quatre yeux génériques (099 lot A #104, 100 D4 #105) au-dessus de public.change_requests.
 * La base impose : initiateur ≠ approbateur, rôle approbateur super_admin|finance_admin,
 * transitions pending → approved|rejected|cancelled → applied|failed, journal chaîné.
 * Les versements passent par la RPC existante admin_update_manual_payout (065/079, non modifiée).
 */

export const FOUR_EYES_PRICING_FLAG = "four_eyes_pricing" as const
export const FOUR_EYES_PAYOUTS_FLAG = "four_eyes_payouts" as const

export const CHANGE_REQUEST_KINDS = [
  "config_parameter_value",
  "feature_flag_rule",
  "pricing_plan_update",
  "pricing_settings_update",
  "payout_mark_paid",
] as const
export type ChangeRequestKind = (typeof CHANGE_REQUEST_KINDS)[number]

/** Drapeau qui doit être allumé pour créer, approuver ou appliquer une demande de ce type. */
export function flagForKind(kind: string): string {
  if (kind === "pricing_plan_update" || kind === "pricing_settings_update") return FOUR_EYES_PRICING_FLAG
  if (kind === "payout_mark_paid") return FOUR_EYES_PAYOUTS_FLAG
  return "config_registry"
}

export type ChangeRequestRow = {
  id: string
  kind: ChangeRequestKind
  target_id: string
  payload: Record<string, unknown>
  reason: string
  status: string
  requested_by: string
  decided_by: string | null
}

/** Traduit les erreurs SQL des garde-fous en réponse HTTP (sans fuite de détail interne). */
export function mapChangeRequestError(message: string | undefined | null): { status: number; error: string } {
  const m = message || ""
  if (/change_requests_one_open|duplicate key/i.test(m)) return { status: 409, error: "Une demande est déjà en attente pour cette cible" }
  if (/four_eyes|rôle|initiateur non administrateur|seul l'initiateur/i.test(m)) return { status: 403, error: "Quatre yeux : " + m.replace(/^.*?(four_eyes: |change_request: )/, "") }
  if (/transition|immuable/i.test(m)) return { status: 409, error: "Transition non autorisée" }
  if (/relation .* does not exist|PGRST205|schema cache/i.test(m)) return { status: 503, error: "Migrations 099/100 requises" }
  return { status: 400, error: "Demande refusée" }
}

export async function createChangeRequest(
  admin: SupabaseClient,
  input: { kind: ChangeRequestKind; target_id: string; payload: Record<string, unknown>; reason: string; requested_by: string },
): Promise<{ ok: true; id: string } | { ok: false; status: number; error: string }> {
  const { data, error } = await admin.from("change_requests").insert(input).select("id").single()
  if (error || !data) return { ok: false, ...mapChangeRequestError(error?.message) }
  return { ok: true, id: (data as { id: string }).id }
}

async function markPayoutPaid(admin: SupabaseClient, req: ChangeRequestRow, actorId: string): Promise<ApplyResult> {
  const reference = String(req.payload.payout_reference || "").trim()
  const notes = typeof req.payload.notes === "string" ? req.payload.notes : ""
  const { data, error } = await admin.rpc("admin_update_manual_payout", {
    p_request_id: req.target_id,
    p_new_status: "paid",
    p_payout_reference: reference || null,
    p_notes: notes || null,
    p_actor: actorId,
  })
  if (error) {
    const m = error.message || ""
    if (/paid actor must differ/i.test(m)) return { ok: false, status: 403, error: "L'approbateur doit être différent de la personne qui a pris en charge le versement" }
    if (/transition/i.test(m)) return { ok: false, status: 409, error: "Transition de statut non autorisée" }
    if (/finance admin/i.test(m)) return { ok: false, status: 403, error: "Accès finance refusé" }
    return { ok: false, status: 400, error: "Mise à jour impossible" }
  }
  const { data: payout } = await admin.from("withdrawal_requests").select("user_id, amount_fcfa").eq("id", req.target_id).maybeSingle()
  if (payout) {
    const message = "Votre versement de " + Number((payout as { amount_fcfa: number }).amount_fcfa).toLocaleString("fr-FR") + " FCFA a été enregistré."
    const { error: nErr } = await admin.from("notifications").insert({
      user_id: (payout as { user_id: string }).user_id,
      type: "order",
      title: "Versement effectué",
      message,
      body: message,
      link: "/wallet",
      is_read: false,
      read: false,
    })
    if (nErr) console.warn("[four-eyes payout] notification", nErr.message)
  }
  return { ok: true, data }
}

/** Applique une demande APPROUVÉE ; l'approbateur est l'acteur de l'application. */
export async function applyChangeRequest(admin: SupabaseClient, req: ChangeRequestRow, approverId: string): Promise<ApplyResult> {
  const meta = { change_request_id: req.id, requested_by: req.requested_by, approved_by: approverId }
  switch (req.kind) {
    case "pricing_settings_update":
      return applyPricingSettings(admin, approverId, req.payload.next as PricingSettingsNext, meta)
    case "pricing_plan_update":
      return applyPlanPatch(admin, approverId, req.target_id, (req.payload.patch || {}) as Record<string, unknown>, meta)
    case "payout_mark_paid":
      return markPayoutPaid(admin, req, approverId)
    case "config_parameter_value": {
      const p = req.payload
      const { data, error } = await admin.rpc("gwa_config_set_value", {
        p_key: req.target_id,
        p_country: (p.country_code as string | null) ?? null,
        p_scope: (p.scope as Record<string, unknown>) ?? {},
        p_value: p.value,
        p_effective_from: p.effective_from,
        p_change_request: req.id,
        p_actor: approverId,
      })
      if (error) return { ok: false, status: 409, error: error.message.replace(/^.*?config: /, "") }
      return { ok: true, data }
    }
    case "feature_flag_rule": {
      const p = req.payload
      const { data, error } = await admin
        .from("feature_flag_rules")
        .insert({
          flag_key: req.target_id,
          priority: p.priority ?? 100,
          country_code: p.country_code ?? null,
          user_types: p.user_types ?? null,
          admin_roles: p.admin_roles ?? null,
          audience: p.audience ?? "all",
          allowlist: p.allowlist ?? null,
          rollout_percent: p.rollout_percent ?? 100,
          enabled: p.enabled === true,
          valid_from: p.valid_from ?? new Date().toISOString(),
          valid_to: p.valid_to ?? null,
          change_request_id: req.id,
          created_by: approverId,
        })
        .select("id")
        .single()
      if (error) return { ok: false, status: 409, error: mapChangeRequestError(error.message).error }
      clearFeatureFlagCache()
      return { ok: true, data }
    }
    default:
      return { ok: false, status: 400, error: "Type de demande inconnu" }
  }
}
