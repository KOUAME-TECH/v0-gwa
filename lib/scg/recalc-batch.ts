import type { SCGResult } from "@/lib/scg/engine"
import { scgNextAllowedAt } from "@/lib/scg/cooldown"

/**
 * D2 (#110) — recalcul SCG en masse, logique pure (drapeau scg_recalc, super_admin).
 * Exclusions (identiques à scripts/scg/recalc-5c.mjs) : cooldown 24 h (scgNextAllowedAt), compte suspendu,
 * acheteur sans vente (user_type = acheteur ET aucune ligne orders.seller_id). Profil exclu : moteur non
 * appelé, score actuel conservé.
 *
 * Critère « producteur actif écarté » (bloque toute l'application) : profil non exclu (donc non suspendu,
 * vendeur ou ayant vendu) dont le recalcul
 *   - le fait passer de bancable à non bancable (score sous SCG_BANCABLE_MIN), ou
 *   - le fait tomber au palier « insuffisant » depuis un palier supérieur.
 * Sortie sans donnée personnelle : identifiant tronqué (8 caractères), type, scores, paliers.
 */
export const SCG_RECALC_AUDIT_ACTION = "scg_batch_recalculate"
export const SCG_RECALC_CONFIRM = "RECALCULER"
export const SCG_RECALC_REASON_MIN = 10
export const SCG_RECALC_MAX_PROFILES = 1000

export interface RecalcProfile {
  id: string
  user_type: string | null
  is_suspended: boolean | null
  seller_orders: number
  scg_score: number | null
  scg_badge: string | null
  scg_bancable: boolean | null
  latest: { model_version?: string | null; created_at?: string | null } | null
}

export type ExclusionReason = "cooldown" | "suspended" | "buyer_without_sale"

export function exclusionReasons(p: RecalcProfile, now: number = Date.now()): ExclusionReason[] {
  const out: ExclusionReason[] = []
  if (scgNextAllowedAt(p.latest, now) !== null) out.push("cooldown")
  if (p.is_suspended) out.push("suspended")
  if (p.user_type === "acheteur" && Number(p.seller_orders || 0) === 0) out.push("buyer_without_sale")
  return out
}

export function wouldExcludeActive(
  before: { bancable: boolean | null; badge: string | null },
  after: { bancable: boolean; badge: string },
): boolean {
  if (before.bancable === true && !after.bancable) return true
  if (before.badge && before.badge !== "insuffisant" && before.badge !== "debut" && after.badge === "insuffisant") return true
  return false
}

export interface RecalcDiffRow {
  ref: string
  user_type: string | null
  excluded: ExclusionReason[]
  before: { score: number | null; badge: string | null; bancable: boolean | null }
  after: { score: number; badge: string; bancable: boolean } | null
  delta: number | null
  blocking: boolean
}

export interface RecalcPlan {
  rows: RecalcDiffRow[]
  summary: { total: number; computed: number; excluded: number; changed: number; blocking: number }
  canApply: boolean
}

export function buildRecalcPlan(entries: { profile: RecalcProfile; result: SCGResult | null }[], now: number = Date.now()): RecalcPlan {
  const rows: RecalcDiffRow[] = entries.map(({ profile: p, result }) => {
    const excluded = exclusionReasons(p, now)
    const before = { score: p.scg_score, badge: p.scg_badge, bancable: p.scg_bancable }
    if (excluded.length || !result) {
      return { ref: p.id.slice(0, 8), user_type: p.user_type, excluded, before, after: null, delta: null, blocking: false }
    }
    const after = { score: result.score_total, badge: result.badge, bancable: result.bancable }
    return {
      ref: p.id.slice(0, 8),
      user_type: p.user_type,
      excluded,
      before,
      after,
      delta: before.score == null ? null : after.score - before.score,
      blocking: wouldExcludeActive(before, after),
    }
  })
  const computed = rows.filter((r) => r.after)
  const blocking = rows.filter((r) => r.blocking).length
  return {
    rows,
    summary: {
      total: rows.length,
      computed: computed.length,
      excluded: rows.length - computed.length,
      changed: computed.filter((r) => r.after!.score !== r.before.score || r.after!.badge !== r.before.badge || r.after!.bancable !== r.before.bancable).length,
      blocking,
    },
    canApply: blocking === 0,
  }
}
