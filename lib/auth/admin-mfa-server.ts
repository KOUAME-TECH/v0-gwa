import { getFeatureFlag } from "@/lib/feature-flags/server"
import { ADMIN_MFA_FLAG } from "@/lib/feature-flags/backoffice"
import { evaluateAdminMfa, graceDeadline, type AdminMfaDecision } from "@/lib/auth/admin-mfa"

/** Sous-ensemble de supabase.auth.mfa utilisé (session de l'admin, cookies). */
export type MfaSessionClient = {
  auth: {
    mfa: {
      getAuthenticatorAssuranceLevel(): Promise<{ data: { currentLevel: string | null } | null; error: unknown }>
      listFactors(): Promise<{ data: { totp: { status: string }[] } | null; error: unknown }>
    }
  }
}

/**
 * Client service role (admin_roles.mfa_grace_until, migration 110). Typé de façon lâche : le type
 * SupabaseClient complet provoque une instanciation de type trop profonde (TS2589).
 */
export type MfaAdminClient = { from(table: string): any }

/**
 * Décision MFA d'un admin actif. Drapeau éteint : aucune lecture supplémentaire, not_required.
 * Drapeau allumé : lit le niveau aal et les facteurs de la session ; sans facteur, pose la date de
 * fin de grâce au premier passage (UPDATE ... WHERE mfa_grace_until IS NULL). Échec fermé.
 */
export async function resolveAdminMfa(params: {
  supabase: MfaSessionClient
  admin: MfaAdminClient
  roleId: string
  now?: number
  flagOn?: boolean
}): Promise<AdminMfaDecision> {
  const flagOn = params.flagOn ?? (await getFeatureFlag(ADMIN_MFA_FLAG).catch(() => false))
  if (!flagOn) return evaluateAdminMfa({ flagOn: false, currentLevel: null, hasVerifiedFactor: false, graceUntil: null })
  const now = params.now ?? Date.now()
  try {
    const aal = await params.supabase.auth.mfa.getAuthenticatorAssuranceLevel()
    if (aal.error || !aal.data) {
      return evaluateAdminMfa({ flagOn, currentLevel: null, hasVerifiedFactor: false, graceUntil: null, readError: true })
    }
    if (aal.data.currentLevel === "aal2") {
      return evaluateAdminMfa({ flagOn, currentLevel: "aal2", hasVerifiedFactor: true, graceUntil: null })
    }
    const factors = await params.supabase.auth.mfa.listFactors()
    if (factors.error || !factors.data) {
      return evaluateAdminMfa({ flagOn, currentLevel: aal.data.currentLevel, hasVerifiedFactor: false, graceUntil: null, readError: true })
    }
    const hasVerifiedFactor = (factors.data.totp ?? []).some((f) => f.status === "verified")
    if (hasVerifiedFactor) {
      return evaluateAdminMfa({ flagOn, currentLevel: aal.data.currentLevel, hasVerifiedFactor, graceUntil: null })
    }

    const { data: row, error: readError } = await params.admin
      .from("admin_roles")
      .select("mfa_grace_until")
      .eq("id", params.roleId)
      .maybeSingle()
    if (readError || !row) {
      console.error("[admin-mfa] lecture mfa_grace_until impossible (110 appliquée ?)")
      return evaluateAdminMfa({ flagOn, currentLevel: aal.data.currentLevel, hasVerifiedFactor, graceUntil: null, readError: true })
    }
    let graceUntil = (row as { mfa_grace_until?: string | null }).mfa_grace_until ?? null
    if (!graceUntil) {
      graceUntil = graceDeadline(now)
      const { error: writeError } = await params.admin
        .from("admin_roles")
        .update({ mfa_grace_until: graceUntil })
        .eq("id", params.roleId)
        .is("mfa_grace_until", null)
      if (writeError) {
        console.error("[admin-mfa] écriture mfa_grace_until impossible")
        return evaluateAdminMfa({ flagOn, currentLevel: aal.data.currentLevel, hasVerifiedFactor, graceUntil: null, readError: true })
      }
    }
    return evaluateAdminMfa({ flagOn, currentLevel: aal.data.currentLevel, hasVerifiedFactor, graceUntil, now })
  } catch {
    return evaluateAdminMfa({ flagOn, currentLevel: null, hasVerifiedFactor: false, graceUntil: null, readError: true })
  }
}
