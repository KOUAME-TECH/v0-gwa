import "server-only"
import { NextResponse } from "next/server"
import { getFeatureFlag } from "@/lib/feature-flags/server"
import {
  APPROVAL_EXPIRED_MESSAGE,
  HARD_DELETE_BLOCKED_MESSAGE,
  LINKED_DATA_PRESENT_MESSAGE,
  MAX_ATTEMPTS_MESSAGE,
  MAX_PURGE_ATTEMPTS,
  PROFILE_DELETION_DISABLED_MESSAGE,
  PROFILE_DELETION_FLAG,
  PURGE_BLOCKER_MESSAGES,
  PURGE_STATE_CHANGED_MESSAGE,
  deletionAuditSeverity,
  isApprovalExpired,
} from "@/lib/admin/profile-deletion"

// Client Supabase service_role : chaînes PostgREST dynamiques.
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
      // audit_logs_severity_check (prod) : info | warning | critical uniquement.
      severity: deletionAuditSeverity(input.action),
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
  approved_at?: string | null
  approval_valid_until?: string | null
  attempt_count: number | null
}

export type AuthAdmin = {
  /** Blocage de connexion (ban) : posé à la suppression logique, levé (« none ») à la réactivation. */
  updateUserById?: (id: string, attrs: { ban_duration: string }) => Promise<{ error: unknown }>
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

/** Refus sur précondition (grâce, gel, écritures, données liées) : pas une tentative, attempt_count inchangé. */
async function recordRefusal(admin: Admin, req: DeletionRequestRow, code: string) {
  const { error } = await admin
    .from("profile_deletion_requests")
    .update({ last_attempt_at: new Date().toISOString(), last_error: code })
    .eq("id", req.id)
  if (error) console.error("[profile-deletion] recordRefusal", String(error.code || "").slice(0, 20))
}

/** Ban de connexion quasi définitif (≈ 100 ans) posé à la suppression logique. */
export const LOGIN_BAN_DURATION = "876000h"
/** Levée du ban (GoTrue) à la réactivation. */
export const LOGIN_BAN_LIFTED = "none"

type BanResult = { ok: true } | { ok: false; code: "LOGIN_BAN_FAILED" | "SESSION_REVOKE_FAILED" | "LOGIN_UNBAN_FAILED" }

/**
 * Coupe réellement l'accès (QA P1) : 1. ban GoTrue (refresh et reconnexion refusés),
 * 2. PUIS suppression des sessions et refresh tokens (gwa_revoke_user_sessions, SECURITY DEFINER).
 * Ordre choisi pour qu'aucune nouvelle session ne puisse naître entre les deux. Idempotent : un
 * échec renvoie un code réessayable, l'étape SQL précédente étant elle-même idempotente.
 */
export async function blockLoginAndRevokeSessions(admin: Admin, authAdmin: AuthAdmin, userId: string): Promise<BanResult> {
  if (!authAdmin.updateUserById) return { ok: false, code: "LOGIN_BAN_FAILED" }
  try {
    const ban = await authAdmin.updateUserById(userId, { ban_duration: LOGIN_BAN_DURATION })
    if (ban.error) return { ok: false, code: "LOGIN_BAN_FAILED" }
  } catch {
    return { ok: false, code: "LOGIN_BAN_FAILED" }
  }
  const { error } = await admin.rpc("gwa_revoke_user_sessions", { p_user: userId })
  if (error) return { ok: false, code: "SESSION_REVOKE_FAILED" }
  return { ok: true }
}

/** Levée du ban GoTrue (réactivation). Sans effet si aucun ban n'était posé. */
export async function liftLoginBan(authAdmin: AuthAdmin, userId: string): Promise<BanResult> {
  if (!authAdmin.updateUserById) return { ok: false, code: "LOGIN_UNBAN_FAILED" }
  try {
    const res = await authAdmin.updateUserById(userId, { ban_duration: LOGIN_BAN_LIFTED })
    return res.error ? { ok: false, code: "LOGIN_UNBAN_FAILED" } : { ok: true }
  } catch {
    return { ok: false, code: "LOGIN_UNBAN_FAILED" }
  }
}

/**
 * Approbation périmée (avis Juridique B) : journalisée, puis NOUVELLE tâche d'approbation immédiate
 * (retour « pending »), alerte ; grâce et date de demande inchangées ; escalade super_admin à 30 j.
 * Fait en SQL (gwa_process_approval_expirations).
 */
export async function expireApproval(admin: Admin, _req: DeletionRequestRow): Promise<void> {
  const { error } = await admin.rpc("gwa_process_approval_expirations")
  if (error) console.error("[profile-deletion] expire", String(error.code || "").slice(0, 20))
}

/** Profondeur maximale parcourue sous le préfixe d'un membre (ex. chat-media/{uid}/{conversation}/fichier). */
const STORAGE_ERASE_MAX_DEPTH = 4
const STORAGE_LIST_LIMIT = 1000

/** Liste récursive (bornée) des objets sous un préfixe, avec le client Storage service_role. */
async function listStoragePaths(bucket: { list: (p: string, o: { limit: number }) => Promise<{ data: { name: string; id: string | null }[] | null; error: unknown }> }, prefix: string, depth = 0): Promise<string[] | null> {
  const folder = prefix.replace(/\/$/, "")
  const { data, error } = await bucket.list(folder, { limit: STORAGE_LIST_LIMIT })
  if (error || !Array.isArray(data)) return null
  const out: string[] = []
  for (const item of data) {
    const path = `${folder}/${item.name}`
    if (item.id === null) {
      // Dossier (Storage ne renvoie pas d'id pour un préfixe).
      if (depth + 1 >= STORAGE_ERASE_MAX_DEPTH) continue
      const sub = await listStoragePaths(bucket, path, depth + 1)
      if (sub === null) return null
      out.push(...sub)
    } else {
      out.push(path)
    }
  }
  return out
}

/**
 * QA P1.3 (16/12) : suppression des fichiers marqués par le repli (KYC, avatar, produits, posts,
 * médias de discussion…). SQL ne fait que marquer (profile_storage_erasure_queue) ; la suppression
 * est faite ici avec le client Storage service_role, puis la ligne passe à done (ou failed, réessayable).
 * Renvoie le nombre de préfixes traités sans erreur.
 */
export async function eraseQueuedStorage(admin: Admin, target: string): Promise<{ done: number; failed: number }> {
  const { data: rows, error } = await admin
    .from("profile_storage_erasure_queue")
    .select("id, bucket_id, prefix")
    .eq("user_id", target)
    .in("status", ["pending", "failed"])
  if (error || !Array.isArray(rows)) return { done: 0, failed: 0 }
  let done = 0
  let failed = 0
  for (const row of rows as { id: string; bucket_id: string; prefix: string }[]) {
    // Préfixe = « uuid/ » : jamais la racine d'un bucket.
    const safe = /^[0-9a-f-]{36}\/$/i.test(row.prefix)
    const bucket = admin.storage?.from(row.bucket_id)
    let ok = false
    if (safe && bucket) {
      const paths = await listStoragePaths(bucket, row.prefix)
      if (paths !== null) {
        ok = true
        for (let i = 0; i < paths.length; i += 100) {
          const { error: rmError } = await bucket.remove(paths.slice(i, i + 100))
          if (rmError) {
            ok = false
            break
          }
        }
      }
    }
    await admin
      .from("profile_storage_erasure_queue")
      .update(ok ? { status: "done", done_at: new Date().toISOString(), last_error: null } : { status: "failed", last_error: safe ? "STORAGE_ERASE_FAILED" : "STORAGE_PREFIX_INVALID" })
      .eq("id", row.id)
    if (ok) done++
    else failed++
  }
  return { done, failed }
}

/**
 * Repli (avis Juridique 2 et 3) : anonymisation irréversible / limitation de traitement.
 * SQL : profil, messages, KYC, contact, audits, identité auth (e-mail non réversible, téléphone, mot de
 * passe invalidé, ban permanent, sessions), fichiers marqués. Puis suppression des fichiers Storage.
 */
export async function anonymizeFallback(admin: Admin, target: string, requestId: string): Promise<boolean> {
  const { error } = await admin.rpc("gwa_anonymize_profile_fallback", { p_target: target, p_request: requestId })
  if (error) {
    console.error("[profile-deletion] repli anonymisation", String(error.code || "").slice(0, 20))
    return false
  }
  const storage = await eraseQueuedStorage(admin, target)
  if (storage.failed > 0) console.error("[profile-deletion] repli : fichiers à réessayer", storage.failed)
  return true
}

/**
 * Exécute une purge APPROUVÉE (revue humaine tracée), dans un ordre sûr et réessayable.
 * Ne réécrit JAMAIS de ligne comptable et n'anonymise rien : un profil sans transaction est supprimé
 * en entier ; un profil avec écritures est refusé.
 *   1. délai de grâce écoulé (30 j GWA / 14 j utilisateur), sinon 409 GRACE_PERIOD_ACTIVE ;
 *   2. aucun blocage (litige, commande en cours, séquestre/retrait, gel manuel) ; ne supprime jamais un solde ;
 *   3. aucune écriture comptable (conservation 10 ans) : sinon 409 refus, la demande reste réessayable
 *      tant que la table de correspondance (pseudonymisation) n'existe pas ;
 *   3 bis. aucune donnée liée par une FK NO ACTION (sinon 409 LINKED_DATA_PRESENT, non réessayable) ;
 *   4. auth.admin.deleteUser (service_role) : le profil part en cascade dans la même transaction ;
 *      une FK bloquante fait échouer le tout sans rien supprimer ;
 *   5. profil résiduel supprimé (si aucune cascade) ;
 *   6. clôture atomique (gwa_mark_deletion_executed) : cible effacée du journal, conservation 5 ans.
 * Jamais de profil supprimé avant le compte auth → aucun compte auth orphelin. Chaque refus est journalisé
 * (last_error = code, audit_logs) sans compter de tentative ; chaque échec technique incrémente
 * attempt_count (plafond MAX_PURGE_ATTEMPTS). L'approbation expire après 7 jours (« expired »).
 */
export async function executeHardDelete(
  admin: Admin,
  authAdmin: AuthAdmin,
  req: DeletionRequestRow,
  actor: string,
): Promise<HardDeleteResult> {
  const target = req.target_user_id
  // Échec technique : compte comme une tentative (plafonnée à MAX_PURGE_ATTEMPTS).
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
  // Refus sur précondition : code motif clair, journalisé, SANS incrémenter attempt_count.
  const refuse = async (
    status: number,
    code: string,
    error: string,
    retryable: boolean,
    extra: Record<string, unknown> = {},
  ): Promise<HardDeleteResult> => {
    await recordRefusal(admin, req, code)
    await writeDeletionAudit(admin, {
      action: "hard_delete_refused",
      actor,
      target,
      metadata: { request_id: req.id, pseudo_id: req.pseudo_id ?? null, code, ...extra },
    })
    return { ok: false, status, code, error, retryable }
  }

  // 0. Approbation valable 7 jours ; tentatives techniques plafonnées.
  if (req.status === "approved" && isApprovalExpired(req.approved_at, Date.now(), req.grace_until, req.approval_valid_until)) {
    await expireApproval(admin, req)
    return refuse(409, "APPROVAL_EXPIRED", APPROVAL_EXPIRED_MESSAGE, false)
  }
  if ((req.attempt_count || 0) >= MAX_PURGE_ATTEMPTS) {
    return refuse(409, "MAX_ATTEMPTS_REACHED", MAX_ATTEMPTS_MESSAGE, false)
  }

  // 1. Délai de grâce (fail-closed : date absente = non écoulé)
  const grace = req.grace_until ? Date.parse(req.grace_until) : Number.NaN
  if (!Number.isFinite(grace) || grace > Date.now()) {
    const until = Number.isFinite(grace) ? new Date(grace).toISOString().slice(0, 10) : "inconnue"
    return refuse(409, "GRACE_PERIOD_ACTIVE", `Délai de grâce en cours : purge possible à partir du ${until}.`, true)
  }

  // 2. Gels et blocages (fail-closed si la vérification échoue)
  const { data: blockers, error: blockError } = await admin.rpc("gwa_profile_deletion_blockers", { p_user_id: target })
  if (blockError || !Array.isArray(blockers)) return fail(503, "BLOCKERS_CHECK_FAILED", "Vérification des blocages impossible. Réessayez.")
  if (blockers.length > 0) {
    const msg = (blockers as string[]).map((b) => PURGE_BLOCKER_MESSAGES[b] || b).join(" ")
    return refuse(409, "PURGE_BLOCKED", `Purge bloquée. ${msg} La demande reste réessayable.`, true, { blockers })
  }

  // 3. Écritures comptables : refus (jamais de réécriture), demande réessayable
  const { data: hasAccounting, error: accError } = await admin.rpc("gwa_profile_has_accounting", { p_user_id: target })
  if (accError) return fail(503, "ACCOUNTING_CHECK_FAILED", "Vérification comptable impossible. Réessayez.")
  if (hasAccounting === true) {
    const { data: until } = await admin.rpc("gwa_profile_accounting_retention_until", { p_user_id: target })
    const suffix = typeof until === "string" ? ` Écritures conservées jusqu'au ${until}.` : ""
    // QA P1.7 : limitation de traitement (effacement de ce qui n'est pas une pièce), profil déjà retiré des pages publiques.
    const limited = await anonymizeFallback(admin, target, req.id)
    return refuse(409, "ACCOUNTING_PRESENT_NO_PSEUDONYMIZATION", `${HARD_DELETE_BLOCKED_MESSAGE}${suffix}${limited ? " Limitation de traitement appliquée." : ""}`, true)
  }

  // 3 bis. Données liées par une FK NO ACTION / RESTRICT (messages, conversations, avis, commandes
  //        sur mesure, litiges…) : deleteUser échouerait. Refus clair, non réessayable en l'état
  //        (stratégie future : anonymisation / tombstone, note de conception).
  const { data: fkBlockers, error: fkError } = await admin.rpc("gwa_profile_purge_fk_blockers", { p_user_id: target })
  if (fkError || !Array.isArray(fkBlockers)) return fail(503, "LINKED_DATA_CHECK_FAILED", "Vérification des données liées impossible. Réessayez.")
  if (fkBlockers.length > 0) {
    const tables = (fkBlockers as string[]).map((t) => String(t).slice(0, 80))
    // QA P1.6 : repli = anonymisation irréversible des champs identifiants (avis Juridique 3).
    const anonymized = await anonymizeFallback(admin, target, req.id)
    return refuse(409, "LINKED_DATA_PRESENT", `${LINKED_DATA_PRESENT_MESSAGE} (${tables.join(", ")})${anonymized ? " Anonymisation irréversible appliquée." : ""}`, false, { linked: tables, anonymized })
  }

  // 3 ter. QA P1.1 (16/12) : réclamation sous verrou juste avant deleteUser (demande toujours approved,
  //        non annulée, approbation valide, profil toujours supprimé et suspendu, aucun gel ni litige).
  //        Le trigger trg_00_purge_recheck refait ce contrôle dans la transaction de deleteUser.
  const { data: claim, error: claimError } = await admin.rpc("gwa_claim_purge", { p_request: req.id })
  if (claimError) return fail(503, "PURGE_CLAIM_FAILED", "Vérification finale impossible. Réessayez.")
  if (claim !== "OK" && claim !== "PROFILE_MISSING") {
    return refuse(409, "PURGE_STATE_CHANGED", PURGE_STATE_CHANGED_MESSAGE, false, { state: String(claim).slice(0, 40) })
  }

  // 4. Compte auth (cascade profil), exécuté EN SQL par gwa_execute_claimed_purge (QA @2102a9b) :
  //    verrous + revérification (demande toujours approved, réclamée, profil supprimé, aucun gel ni
  //    litige) et suppression dans la même transaction. Une restauration intercalée après la
  //    réclamation annule donc la purge, même si elle a effacé la réclamation.
  const { data: purged, error: purgeError } = await admin.rpc("gwa_execute_claimed_purge", { p_request: req.id })
  if (purgeError) {
    const { error: releaseError } = await admin.rpc("gwa_release_purge_claim", { p_request: req.id })
    if (releaseError) console.error("[profile-deletion] libération de la réclamation", String(releaseError.code || "").slice(0, 20))
    return fail(
      502,
      "AUTH_DELETE_FAILED",
      "Suppression du compte impossible (données liées ou erreur SQL). Le profil reste supprimé logiquement ; la purge est réessayable.",
    )
  }
  if (purged !== "DELETED" && purged !== "ALREADY_DELETED") {
    return refuse(409, "PURGE_STATE_CHANGED", PURGE_STATE_CHANGED_MESSAGE, false, { state: String(purged).slice(0, 40) })
  }

  // 4 bis. QA @763432a P2 : gwa_execute_claimed_purge a mis les fichiers Storage du compte en file
  //        d'effacement (profile_storage_erasure_queue), comme le repli. Suppression ici avec le même
  //        mécanisme (eraseQueuedStorage). Aussi sur ALREADY_DELETED : reprend une file restée pending
  //        ou failed après un essai précédent. Un échec Storage ne bloque pas la purge (ligne failed,
  //        réessayable).
  const storage = await eraseQueuedStorage(admin, target)
  if (storage.failed > 0) console.error("[profile-deletion] purge : fichiers à réessayer", storage.failed)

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
