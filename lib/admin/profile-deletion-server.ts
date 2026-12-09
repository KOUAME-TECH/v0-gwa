import "server-only"
import { NextResponse } from "next/server"
import { getFeatureFlag } from "@/lib/feature-flags/server"
import {
  HARD_DELETE_BLOCKED_MESSAGE,
  PROFILE_DELETION_DISABLED_MESSAGE,
  PROFILE_DELETION_FLAG,
  PURGE_BLOCKER_MESSAGES,
} from "@/lib/admin/profile-deletion"

/* eslint-disable @typescript-eslint/no-explicit-any -- client Supabase service_role, chaînes PostgREST dynamiques */
type Admin = any

export const NO_STORE = { "Cache-Control": "private, no-store" } as const

type PgError = { code?: string | null; message?: string | null } | null | undefined

/** Colonne, table ou fonction absente (093 non appliquée) côté Postgres ou PostgREST. */
export function isMissingSchemaError(err: PgError): boolean {
  if (!err) return false
  const code = String(err.code || "")
  if (["42703", "42P01", "42883", "PGRST200", "PGRST202", "PGRST204", "PGRST205"].includes(code)) return true
  const msg = String(err.message || "").toLowerCase()
  return (
    (msg.includes("does not exist") && (msg.includes("column") || msg.includes("relation") || msg.includes("function"))) ||
    msg.includes("could not find the") ||
    msg.includes("schema cache")
  )
}

const BASE_PROFILE_COLUMNS =
  "id, full_name, email, user_type, country, city, is_verified, is_suspended, suspended_reason, created_at, avatar_url"
/** Colonnes ajoutées par 093 : lues seulement si elles existent. */
const DELETION_PROFILE_COLUMNS = "deleted_at, moderation_flag, deletion_reason"

/** Colonnes de la liste /api/admin/users selon le schéma (093 appliquée ou non). */
export function profileListColumns(withDeletion: boolean): string {
  return withDeletion ? `${BASE_PROFILE_COLUMNS}, ${DELETION_PROFILE_COLUMNS}` : BASE_PROFILE_COLUMNS
}

let columnsCache: { ok: boolean; at: number } | null = null
const COLUMNS_CACHE_MS = 60_000

/** Réservé aux tests. */
export function resetProfileDeletionSchemaCache() {
  columnsCache = null
}

/**
 * Les colonnes 093 (deleted_at, moderation_flag, deletion_reason) existent-elles ?
 * Seul un résultat positif est mis en cache (60 s) : après application de 093,
 * la détection bascule sans redéploiement. Toute erreur ≠ « absente » → false (prudence).
 */
export async function hasProfileDeletionColumns(admin: Admin): Promise<boolean> {
  if (columnsCache?.ok && Date.now() - columnsCache.at < COLUMNS_CACHE_MS) return true
  try {
    const { error } = await admin.from("profiles").select("deleted_at, moderation_flag, deletion_reason").limit(1)
    const ok = !error
    if (error && !isMissingSchemaError(error)) {
      console.warn("[profile-deletion] probe colonnes", String(error.code || "").slice(0, 20))
    }
    columnsCache = { ok, at: Date.now() }
    return ok
  } catch {
    return false
  }
}

export async function hasProfileDeletionTable(admin: Admin): Promise<boolean> {
  try {
    const { error } = await admin.from("profile_deletion_requests").select("id").limit(1)
    return !error
  } catch {
    return false
  }
}

export type ProfileDeletionAvailability =
  | { ok: true }
  | { ok: false; code: "PROFILE_DELETION_DISABLED" | "PROFILE_DELETION_SCHEMA_MISSING" }

/** Drapeau (fail-closed) puis schéma 093. */
export async function profileDeletionAvailability(admin: Admin): Promise<ProfileDeletionAvailability> {
  if (!(await getFeatureFlag(PROFILE_DELETION_FLAG))) return { ok: false, code: "PROFILE_DELETION_DISABLED" }
  const [columns, table] = await Promise.all([hasProfileDeletionColumns(admin), hasProfileDeletionTable(admin)])
  if (!columns || !table) return { ok: false, code: "PROFILE_DELETION_SCHEMA_MISSING" }
  return { ok: true }
}

export function profileDeletionUnavailableResponse(code: string) {
  return NextResponse.json(
    {
      error:
        code === "PROFILE_DELETION_SCHEMA_MISSING"
          ? "La suppression des profils n'est pas encore disponible (migration 093 non appliquée)."
          : PROFILE_DELETION_DISABLED_MESSAGE,
      code,
    },
    { status: 503, headers: NO_STORE },
  )
}

/** Journal fail-closed : renvoie false si l'écriture d'audit échoue. */
export async function writeDeletionAudit(
  admin: Admin,
  input: { action: string; actor: string; target: string; reason_code?: string; metadata?: Record<string, unknown> },
): Promise<boolean> {
  try {
    const { error } = await admin.from("audit_logs").insert({
      action: input.action,
      user_id: input.actor,
      target_id: input.target,
      target_type: "profile",
      // Journal minimal : codes et identifiants techniques seulement (ni PII, ni KYC, ni texte libre).
      metadata: { ...(input.reason_code ? { reason_code: input.reason_code } : {}), ...(input.metadata || {}) },
      severity: "high",
    })
    if (error) {
      console.error("[profile-deletion audit]", String(error.code || error.message || "").slice(0, 60))
      return false
    }
    return true
  } catch {
    return false
  }
}

export type DeletionRequestRow = {
  id: string
  pseudo_id?: string | null
  reason_code?: string | null
  grace_until?: string | null
  target_user_id: string
  kind: "soft" | "hard"
  status: "pending" | "approved" | "rejected" | "executed" | "cancelled"
  initiated_by: string
  approved_by: string | null
  attempt_count: number | null
}

export type AuthAdmin = {
  /** Blocage de connexion (ban) : posé à la suppression logique. */
  updateUserById?: (id: string, attrs: { ban_duration: string }) => Promise<{ error: { message?: string } | null }>
  deleteUser: (id: string) => Promise<{ error: { message?: string; status?: number; code?: string } | null }>
}

export type HardDeleteResult =
  | { ok: true; status: 200; message: string }
  | { ok: false; status: number; code: string; error: string; retryable: boolean }

function isAuthUserMissing(err: { message?: string; status?: number; code?: string }): boolean {
  return err.status === 404 || err.code === "user_not_found" || /user not found/i.test(err.message || "")
}

async function recordFailure(admin: Admin, req: DeletionRequestRow, code: string) {
  const { error } = await admin
    .from("profile_deletion_requests")
    .update({
      attempt_count: (req.attempt_count || 0) + 1,
      last_attempt_at: new Date().toISOString(),
      last_error: code,
    })
    .eq("id", req.id)
  if (error) console.error("[profile-deletion] recordFailure", String(error.code || "").slice(0, 20))
}

/** Ban de connexion quasi définitif (≈ 100 ans) posé à la suppression logique. */
export const LOGIN_BAN_DURATION = "876000h"

/**
 * Exécute une purge APPROUVÉE (revue humaine tracée), dans un ordre sûr et réessayable.
 * Ne réécrit JAMAIS de ligne comptable et n'anonymise rien : un profil sans transaction est supprimé
 * en entier ; un profil avec écritures est refusé.
 *   1. délai de grâce écoulé (30 j GWA / 14 j utilisateur), sinon 409 GRACE_PERIOD_ACTIVE ;
 *   2. aucun blocage (litige, commande en cours, séquestre/retrait, gel manuel) ; ne supprime jamais un solde ;
 *   3. aucune écriture comptable (conservation 10 ans) : sinon 409 refus, la demande reste réessayable
 *      tant que la table de correspondance (pseudonymisation) n'existe pas ;
 *   4. auth.admin.deleteUser (service_role) : le profil part en cascade dans la même transaction ;
 *      une FK bloquante fait échouer le tout sans rien supprimer ;
 *   5. profil résiduel supprimé (si aucune cascade) ;
 *   6. clôture atomique (gwa_mark_deletion_executed) : cible effacée du journal, conservation 5 ans.
 * Jamais de profil supprimé avant le compte auth → aucun compte auth orphelin. Chaque échec ou refus est
 * journalisé (attempt_count, last_error = code, audit_logs) ; la demande reste « approved ».
 */
export async function executeHardDelete(
  admin: Admin,
  authAdmin: AuthAdmin,
  req: DeletionRequestRow,
  actor: string,
): Promise<HardDeleteResult> {
  const target = req.target_user_id
  const fail = async (status: number, code: string, error: string, retryable = true): Promise<HardDeleteResult> => {
    await recordFailure(admin, req, code)
    await writeDeletionAudit(admin, {
      action: "hard_delete_failed",
      actor,
      target,
      metadata: { request_id: req.id, pseudo_id: req.pseudo_id ?? null, code, attempt: (req.attempt_count || 0) + 1 },
    })
    return { ok: false, status, code, error, retryable }
  }

  // 1. Délai de grâce (fail-closed : date absente = non écoulé)
  const grace = req.grace_until ? Date.parse(req.grace_until) : Number.NaN
  if (!Number.isFinite(grace) || grace > Date.now()) {
    const until = Number.isFinite(grace) ? new Date(grace).toISOString().slice(0, 10) : "inconnue"
    return fail(409, "GRACE_PERIOD_ACTIVE", `Délai de grâce en cours : purge possible à partir du ${until}.`)
  }

  // 2. Gels et blocages (fail-closed si la vérification échoue)
  const { data: blockers, error: blockError } = await admin.rpc("gwa_profile_deletion_blockers", { p_user_id: target })
  if (blockError || !Array.isArray(blockers)) return fail(503, "BLOCKERS_CHECK_FAILED", "Vérification des blocages impossible. Réessayez.")
  if (blockers.length > 0) {
    const msg = (blockers as string[]).map((b) => PURGE_BLOCKER_MESSAGES[b] || b).join(" ")
    return fail(409, "PURGE_BLOCKED", `Purge bloquée. ${msg} La demande reste réessayable.`)
  }

  // 3. Écritures comptables : refus (jamais de réécriture), demande réessayable
  const { data: hasAccounting, error: accError } = await admin.rpc("gwa_profile_has_accounting", { p_user_id: target })
  if (accError) return fail(503, "ACCOUNTING_CHECK_FAILED", "Vérification comptable impossible. Réessayez.")
  if (hasAccounting === true) {
    const { data: until } = await admin.rpc("gwa_profile_accounting_retention_until", { p_user_id: target })
    const suffix = typeof until === "string" ? ` Écritures conservées jusqu'au ${until}.` : ""
    return fail(409, "ACCOUNTING_PRESENT_NO_PSEUDONYMIZATION", `${HARD_DELETE_BLOCKED_MESSAGE}${suffix}`)
  }

  // 4. Compte auth (cascade profil)
  const { error: authError } = await authAdmin.deleteUser(target)
  if (authError && !isAuthUserMissing(authError)) {
    return fail(
      502,
      "AUTH_DELETE_FAILED",
      "Suppression du compte impossible (données liées ou erreur Auth). Le profil reste supprimé logiquement ; la purge est réessayable.",
    )
  }

  // 5. Profil résiduel (si aucune cascade)
  const { data: still, error: stillError } = await admin.from("profiles").select("id").eq("id", target).maybeSingle()
  if (stillError) return fail(502, "PROFILE_CHECK_FAILED", "Vérification du profil impossible. Réessayez.")
  if (still) {
    const { error: delError } = await admin.from("profiles").delete().eq("id", target)
    if (delError) return fail(502, "PROFILE_DELETE_FAILED", "Suppression du profil impossible. Réessayez.")
  }

  // 6. Clôture atomique
  const { error: doneError } = await admin.rpc("gwa_mark_deletion_executed", { p_request: req.id })
  if (doneError) {
    // Le compte est purgé ; seule la clôture a échoué : un nouvel appel la refera (deleteUser « introuvable » = déjà fait).
    console.error("[profile-deletion] clôture", String(doneError.code || "").slice(0, 20))
    return { ok: false, status: 502, code: "CLOSE_FAILED", error: "Purge faite, clôture de la demande à refaire.", retryable: true }
  }
  await writeDeletionAudit(admin, {
    action: "hard_delete_executed",
    actor,
    target: req.pseudo_id || req.id,
    metadata: { request_id: req.id, pseudo_id: req.pseudo_id ?? null },
  })
  return { ok: true, status: 200, message: "Profil purgé (compte et profil supprimés)." }
}
