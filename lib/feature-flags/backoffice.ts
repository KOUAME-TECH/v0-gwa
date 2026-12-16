/**
 * Drapeaux du back-office lot B + D2 (issues #106 à #110). Tous ÉTEINTS par défaut :
 * lignes créées à false par la migration 110 ; ligne absente = false (lecture fail-closed, core.ts).
 * Drapeau éteint = comportement actuel inchangé.
 */
export const ADMIN_MFA_FLAG = "admin_mfa_required" as const
export const ADMIN_PII_MASKING_FLAG = "admin_pii_masking" as const
export const ADMIN_SLA_FLAG = "admin_sla" as const
export const ADMIN_NAV_V2_FLAG = "admin_nav_v2" as const
export const ADMIN_ORDER_TRANSITIONS_FLAG = "admin_order_transitions" as const
export const SCG_RECALC_FLAG = "scg_recalc" as const

export const BACKOFFICE_FLAGS = [
  ADMIN_MFA_FLAG,
  ADMIN_PII_MASKING_FLAG,
  ADMIN_SLA_FLAG,
  ADMIN_NAV_V2_FLAG,
  ADMIN_ORDER_TRANSITIONS_FLAG,
  SCG_RECALC_FLAG,
] as const

export type BackofficeFlagKey = (typeof BACKOFFICE_FLAGS)[number]
export type BackofficeFlags = Record<BackofficeFlagKey, boolean>

/** Bascule réservée au super_admin : MFA (risque de verrouillage) et recalcul SCG en masse (D2). */
export const BACKOFFICE_SUPER_ADMIN_ONLY_FLAGS: readonly string[] = [ADMIN_MFA_FLAG, SCG_RECALC_FLAG]

export function allBackofficeFlagsOff(): BackofficeFlags {
  return Object.fromEntries(BACKOFFICE_FLAGS.map((k) => [k, false])) as BackofficeFlags
}

/** Normalise une réponse (API admin-status) : toute valeur autre que true vaut false. */
export function parseBackofficeFlags(raw: unknown): BackofficeFlags {
  const out = allBackofficeFlagsOff()
  if (!raw || typeof raw !== "object") return out
  for (const k of BACKOFFICE_FLAGS) out[k] = (raw as Record<string, unknown>)[k] === true
  return out
}
