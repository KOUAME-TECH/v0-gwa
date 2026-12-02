/**
 * Recalcul SCG forcé (contourne le cooldown de 24 h) — règles B0.
 *  - réservé au rôle super_admin ;
 *  - motif obligatoire, au moins SCG_FORCE_REASON_MIN caractères utiles ;
 *  - une ligne dans public.audit_logs (qui, quand, profil cible, motif) AVANT le calcul :
 *    si la trace ne peut pas être écrite, aucun recalcul (échec fermé).
 */
export const SCG_FORCE_REASON_MIN = 10
export const SCG_FORCE_REASON_MAX = 500
export const SCG_FORCE_AUDIT_ACTION = "scg_force_recalculate"

export function normalizeForceReason(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  const reason = raw.replace(/\s+/g, " ").trim()
  if (reason.length < SCG_FORCE_REASON_MIN) return null
  return reason.slice(0, SCG_FORCE_REASON_MAX)
}

export function canForceScgRecalc(role: string | null | undefined): boolean {
  return role === "super_admin"
}
