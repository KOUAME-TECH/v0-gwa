import { type NextRequest, NextResponse } from "next/server"
import { requireAdminSection } from "@/lib/auth/require-admin"
import { canPerformAdminAction } from "@/lib/auth/admin-permissions"
import { checkRateLimit } from "@/lib/security/rate-limiter"
import {
  RESTORE_MESSAGE,
  SOFT_DELETE_MESSAGE,
  canInitiateProfileDeletion,
  initiateDeletionBodySchema,
  originForAdminRequest,
} from "@/lib/admin/profile-deletion"
import {
  NO_STORE,
  blockLoginAndRevokeSessions,
  liftLoginBan,
  profileDeletionAvailability,
  profileDeletionUnavailableResponse,
  writeDeletionAudit,
  type AuthAdmin,
} from "@/lib/admin/profile-deletion-server"

type Ctx = { params: Promise<{ id: string }> }

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function json(body: Record<string, unknown>, status = 200) {
  return NextResponse.json(body, { status, headers: NO_STORE })
}

/**
 * POST /api/admin/users/[id]/deletion — section Utilisateurs (super_admin | support).
 * Actions : mark_fake_profile, soft_delete (suppression logique immédiate, sans anonymisation), request_hard_delete,
 * restore_profile (réactivation : suppression logique, suspension et ban levés), place_hold / release_hold (super_admin)
 * (demande de purge soumise à un second administrateur, voir /api/admin/profile-deletion-requests).
 * Toute action est journalisée AVANT d'être faite (fail-closed : audit impossible → 503, rien n'est fait).
 * Inerte tant que le drapeau profile_deletion est éteint ou que 093 n'est pas appliquée (503).
 */
export async function POST(request: NextRequest, context: Ctx) {
  try {
    const rate = await checkRateLimit("API_CREATE")
    if (!rate.success) return json({ error: "Trop de requêtes" }, 429)

    const gate = await requireAdminSection("users")
    if (!gate.isAdmin || !gate.admin || !gate.user) {
      return json({ error: gate.error || "Accès refusé" }, gate.user ? 403 : 401)
    }
    const role = gate.role.role
    const actor = gate.user.id
    if (!canInitiateProfileDeletion(role)) return json({ error: "Accès refusé" }, 403)

    const availability = await profileDeletionAvailability(gate.admin)
    if (!availability.ok) return profileDeletionUnavailableResponse(availability.code)

    const { id: targetId } = await context.params
    if (!UUID_RE.test(targetId)) return json({ error: "Identifiant invalide" }, 400)
    const parsed = initiateDeletionBodySchema.safeParse(await request.json().catch(() => ({})))
    if (!parsed.success) return json({ error: parsed.error.issues[0]?.message || "Requête invalide" }, 400)
    const body = parsed.data

    if (targetId === actor) return json({ error: "Vous ne pouvez pas supprimer votre propre compte ici." }, 400)

    // Un compte back-office actif ne se supprime pas par ce chemin (révoquer le rôle d'abord).
    const { data: targetRole } = await gate.admin
      .from("admin_roles")
      .select("id")
      .eq("user_id", targetId)
      .eq("is_active", true)
      .maybeSingle()
    if (targetRole) return json({ error: "Révoquez d'abord le rôle administrateur de ce compte." }, 409)

    if (body.action === "place_hold" || body.action === "release_hold") {
      // Gel manuel (plainte, réquisition, ARTCI, contrôle fiscal) : bloque la purge. Super_admin seulement.
      if (!canPerformAdminAction(role, "manage_deletion_hold")) return json({ error: "Accès refusé" }, 403)
      if (!(await writeDeletionAudit(gate.admin, { action: body.action, actor, target: targetId, metadata: { hold_type: body.hold_type } }))) {
        return json({ error: "Journalisation impossible : action annulée." }, 503)
      }
      if (body.action === "place_hold") {
        const { error } = await gate.admin
          .from("profile_deletion_holds")
          .insert({ target_user_id: targetId, hold_type: body.hold_type, placed_by: actor })
        if (error && String(error.code) !== "23505") return json({ error: "Gel impossible" }, 500)
        return json({ ok: true, message: "Gel posé : la purge est bloquée." })
      }
      const { error } = await gate.admin
        .from("profile_deletion_holds")
        .update({ released_by: actor, released_at: new Date().toISOString() })
        .eq("target_user_id", targetId)
        .eq("hold_type", body.hold_type)
        .is("released_at", null)
      if (error) return json({ error: "Levée du gel impossible" }, 500)
      return json({ ok: true, message: "Gel levé." })
    }

    const authAdmin = gate.admin.auth.admin as AuthAdmin

    if (body.action === "restore_profile") {
      if (!canPerformAdminAction(role, "restore_profile")) return json({ error: "Accès refusé" }, 403)
      if (!(await writeDeletionAudit(gate.admin, { action: "restore_profile", actor, target: targetId }))) {
        return json({ error: "Journalisation impossible : action annulée." }, 503)
      }
      // 1. Base (idempotent) : suppression logique et suspension levées, purge ouverte annulée.
      const { error: restoreError } = await gate.admin.rpc("gwa_restore_profile", { p_target: targetId })
      if (restoreError) {
        if (/PROFILE_NOT_FOUND/.test(String(restoreError.message || ""))) return json({ error: "Profil introuvable (déjà purgé ?)" }, 404)
        return json({ error: "Réactivation impossible" }, 500)
      }
      // 2. PUIS levée du ban : en cas d'échec le compte reste bloqué (sûr) et l'appel est rejouable.
      const unban = await liftLoginBan(authAdmin, targetId)
      if (!unban.ok) {
        console.error("[admin/users deletion] unban")
        return json({ error: "Profil réactivé, mais la connexion n'est pas encore rétablie : réessayez.", code: unban.code, retryable: true }, 502)
      }
      return json({ ok: true, message: RESTORE_MESSAGE })
    }

    if (body.action === "mark_fake_profile") {
      if (!canPerformAdminAction(role, "mark_fake_profile")) return json({ error: "Accès refusé" }, 403)
      // Journal AVANT l'action (fail-closed, QA P2).
      if (!(await writeDeletionAudit(gate.admin, { action: "mark_fake_profile", actor, target: targetId, reason_code: body.reason_code }))) {
        return json({ error: "Journalisation impossible : action annulée." }, 503)
      }
      const { data, error } = await gate.admin
        .from("profiles")
        .update({ moderation_flag: "fake_profile", updated_at: new Date().toISOString() })
        .eq("id", targetId)
        .is("deleted_at", null)
        .select("id")
      if (error) return json({ error: "Mise à jour impossible" }, 500)
      if (!data?.length) return json({ error: "Profil introuvable ou déjà supprimé" }, 404)
      return json({ ok: true })
    }

    const required = body.action === "soft_delete" ? "soft_delete_profile" : "request_hard_delete"
    if (!canPerformAdminAction(role, required)) return json({ error: "Accès refusé" }, 403)
    // Toujours « gwa » (30 j) depuis le back-office, même pour le motif user_request (QA P2).
    const origin = originForAdminRequest()
    // QA P2.9 / avis Juridique 1 : motif user_request seulement avec une demande traçable
    // (canal, date de réception, référence de la vérification d'identité).
    const trace =
      body.action === "soft_delete" || body.action === "request_hard_delete"
        ? {
            request_channel: body.request_channel ?? null,
            request_received_at: body.request_received_at ?? null,
            identity_check_ref: body.identity_check_ref ?? null,
          }
        : { request_channel: null, request_received_at: null, identity_check_ref: null }
    if (
      body.reason_code === "user_request" &&
      (!trace.request_channel || !trace.request_received_at || !trace.identity_check_ref)
    ) {
      return json(
        { error: "Motif « demande de l'utilisateur » : indiquez le canal, la date de réception et la référence de vérification d'identité.", code: "USER_REQUEST_TRACE_REQUIRED" },
        400,
      )
    }

    // Journal avant l'action (fail-closed).
    if (!(await writeDeletionAudit(gate.admin, { action: body.action, actor, target: targetId, reason_code: body.reason_code, metadata: { origin } }))) {
      return json({ error: "Journalisation impossible : action annulée." }, 503)
    }
    // Suppression logique IMMÉDIATE (idempotente) : profil suspendu et retiré, annonces en pause, aucune anonymisation.
    const { data: graceUntil, error: softError } = await gate.admin.rpc("gwa_soft_delete_profile", {
      p_target: targetId,
      p_actor: actor,
      p_reason_code: body.reason_code,
      p_origin: origin,
    })
    if (softError) {
      if (/PROFILE_NOT_FOUND/.test(String(softError.message || ""))) return json({ error: "Profil introuvable" }, 404)
      return json({ error: "Suppression logique impossible" }, 500)
    }
    // Connexion coupée : ban auth PUIS révocation des sessions et refresh tokens (QA P1).
    // Échec = 502 réessayable : l'étape SQL est idempotente.
    const blocked = await blockLoginAndRevokeSessions(gate.admin, authAdmin, targetId)
    if (!blocked.ok) {
      console.error("[admin/users deletion]", blocked.code)
      return json({ error: "Profil retiré, mais la coupure de connexion a échoué : réessayez.", code: blocked.code, retryable: true }, 502)
    }

    if (body.action === "soft_delete") {
      const { error: logError } = await gate.admin.from("profile_deletion_requests").insert({
        target_user_id: targetId,
        kind: "soft",
        status: "executed",
        origin,
        reason_code: body.reason_code,
        ...trace,
        initiated_by: actor,
        executed_at: new Date().toISOString(),
        grace_until: graceUntil ?? null,
        attempt_count: 1,
      })
      if (logError) console.error("[admin/users deletion] journal soft", String(logError.code || "").slice(0, 20))
      return json({ ok: true, message: SOFT_DELETE_MESSAGE, grace_until: graceUntil ?? null })
    }

    // request_hard_delete : la purge exige un second administrateur ET la fin de la grâce ; un profil avec
    // écritures sera refusé à la purge (la demande reste réessayable).
    const { data: hasAccounting } = await gate.admin.rpc("gwa_profile_has_accounting", { p_user_id: targetId })
    const { data, error } = await gate.admin
      .from("profile_deletion_requests")
      .insert({
        target_user_id: targetId,
        kind: "hard",
        status: "pending",
        origin,
        reason_code: body.reason_code,
        ...trace,
        initiated_by: actor,
        grace_until: graceUntil ?? null,
      })
      .select("id")
      .single()
    if (error) {
      if (String(error.code) === "23505") return json({ error: "Une demande de purge est déjà en cours pour ce profil." }, 409)
      return json({ error: "Demande impossible" }, 500)
    }
    return json({
      ok: true,
      requestId: data?.id,
      grace_until: graceUntil ?? null,
      accounting_present: hasAccounting === true,
      message: "Profil retiré. Demande de purge envoyée pour validation par un second administrateur ; purge possible après le délai de grâce.",
    })
  } catch (err) {
    console.error("[api/admin/users deletion]", err instanceof Error ? err.message.slice(0, 80) : "error")
    return json({ error: "Erreur serveur" }, 500)
  }
}
