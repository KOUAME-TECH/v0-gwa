import { NextResponse } from "next/server"
import { createAdminClient } from "@/lib/supabase/admin"

/**
 * Garde central des écritures membres (PR #90, QA P1) : un profil supprimé logiquement (093,
 * deleted_at) ou suspendu (is_suspended) ne peut plus écrire, même avec un access token encore
 * valide (ban + sessions révoquées ne coupent pas un JWT déjà émis, valable 1 h).
 *
 * Double barrière :
 *  - base : policies RESTRICTIVE sur products (gwa_current_member_blocked, migration 093) pour les
 *    écritures directes PostgREST depuis le navigateur ;
 *  - application : cette fonction, appelée par les routes membres qui écrivent (annonces, photos,
 *    retraits). Lecture par service_role (les colonnes 093 ne sont pas lisibles par authenticated).
 *
 * Pas de « server-only » ici : createAdminClient, importé, le porte déjà.
 *
 * Avant 093 : seule is_suspended est lue (colonne prod existante). Toute autre erreur → refus
 * (fail-closed, 503), jamais d'écriture sur un statut inconnu.
 */
export type MemberWriteStatus =
  | { blocked: false }
  | { blocked: true; code: "ACCOUNT_DELETED" | "ACCOUNT_SUSPENDED" | "ACCOUNT_STATUS_UNAVAILABLE" }

type PgError = { code?: string | null; message?: string | null } | null | undefined

function isMissingColumn(err: PgError): boolean {
  if (!err) return false
  const code = String(err.code || "")
  if (code === "42703" || code === "PGRST204") return true
  const msg = String(err.message || "").toLowerCase()
  return msg.includes("does not exist") && msg.includes("column")
}

type ProfileStatusRow = { is_suspended?: boolean | null; deleted_at?: string | null } | null

// Client service_role : chaîne PostgREST.
type Admin = any

export async function memberWriteStatus(userId: string, adminClient?: Admin): Promise<MemberWriteStatus> {
  let admin: Admin
  try {
    admin = adminClient ?? createAdminClient()
  } catch {
    return { blocked: true, code: "ACCOUNT_STATUS_UNAVAILABLE" }
  }
  try {
    let { data, error } = (await admin
      .from("profiles")
      .select("is_suspended, deleted_at")
      .eq("id", userId)
      .maybeSingle()) as { data: ProfileStatusRow; error: PgError }
    if (error && isMissingColumn(error)) {
      ;({ data, error } = (await admin
        .from("profiles")
        .select("is_suspended")
        .eq("id", userId)
        .maybeSingle()) as { data: ProfileStatusRow; error: PgError })
    }
    if (error) return { blocked: true, code: "ACCOUNT_STATUS_UNAVAILABLE" }
    if (!data) return { blocked: false }
    if (data.deleted_at) return { blocked: true, code: "ACCOUNT_DELETED" }
    if (data.is_suspended === true) return { blocked: true, code: "ACCOUNT_SUSPENDED" }
    return { blocked: false }
  } catch {
    return { blocked: true, code: "ACCOUNT_STATUS_UNAVAILABLE" }
  }
}

export function memberBlockedResponse(status: Extract<MemberWriteStatus, { blocked: true }>) {
  const unavailable = status.code === "ACCOUNT_STATUS_UNAVAILABLE"
  return NextResponse.json(
    {
      error: unavailable
        ? "Vérification du compte impossible. Réessayez."
        : "Ce compte est suspendu ou supprimé : action impossible.",
      code: status.code,
    },
    { status: unavailable ? 503 : 403, headers: { "Cache-Control": "private, no-store" } },
  )
}

/** Raccourci pour les routes : null si l'écriture est permise, sinon la réponse de refus. */
export async function assertMemberCanWrite(userId: string, adminClient?: Admin): Promise<NextResponse | null> {
  const status = await memberWriteStatus(userId, adminClient)
  return status.blocked ? memberBlockedResponse(status) : null
}
