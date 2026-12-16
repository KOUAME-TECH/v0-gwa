/**
 * B1 (#106) — MFA TOTP des comptes admin, décision pure (testable sans réseau).
 *
 * Drapeau `admin_mfa_required` éteint : not_required, rien n'est bloqué (comportement actuel).
 * Drapeau allumé :
 *  - session aal2 → ok ;
 *  - facteur TOTP vérifié mais session aal1 → verify_required (bloqué, redirection /admin/mfa) ;
 *  - aucun facteur : 30 jours de grâce à partir du premier passage (admin_roles.mfa_grace_until, 110),
 *    puis enroll_required (bloqué) ;
 *  - toute anomalie de lecture → error (bloqué, échec fermé).
 * Aucun secret TOTP n'est lu, stocké ni journalisé ici.
 */
export const ADMIN_MFA_GRACE_DAYS = 30
export const ADMIN_MFA_PATH = "/admin/mfa"

export type AdminMfaStatus = "not_required" | "ok" | "grace" | "enroll_required" | "verify_required" | "error"

export interface AdminMfaDecision {
  status: AdminMfaStatus
  blocked: boolean
  graceUntil: string | null
}

export interface AdminMfaInput {
  flagOn: boolean
  currentLevel: string | null | undefined
  hasVerifiedFactor: boolean
  graceUntil: string | null | undefined
  now?: number
  readError?: boolean
}

export function graceDeadline(now: number = Date.now(), days: number = ADMIN_MFA_GRACE_DAYS): string {
  return new Date(now + days * 24 * 60 * 60 * 1000).toISOString()
}

export function evaluateAdminMfa(input: AdminMfaInput): AdminMfaDecision {
  const grace = input.graceUntil ?? null
  if (!input.flagOn) return { status: "not_required", blocked: false, graceUntil: null }
  if (input.currentLevel === "aal2") return { status: "ok", blocked: false, graceUntil: grace }
  if (input.readError) return { status: "error", blocked: true, graceUntil: grace }
  if (input.hasVerifiedFactor) return { status: "verify_required", blocked: true, graceUntil: grace }
  const now = input.now ?? Date.now()
  const until = grace ? Date.parse(grace) : NaN
  if (Number.isFinite(until) && now < until) return { status: "grace", blocked: false, graceUntil: grace }
  return { status: "enroll_required", blocked: true, graceUntil: grace }
}

/** Jours de grâce restants (arrondi supérieur), 0 si expirée ou absente. */
export function graceDaysLeft(graceUntil: string | null | undefined, now: number = Date.now()): number {
  const until = graceUntil ? Date.parse(graceUntil) : NaN
  if (!Number.isFinite(until) || until <= now) return 0
  return Math.ceil((until - now) / (24 * 60 * 60 * 1000))
}
