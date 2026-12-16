import { type NextRequest, NextResponse } from "next/server"
import { requireAdmin } from "@/lib/auth/require-admin"
import { canPerformAdminAction } from "@/lib/auth/admin-permissions"
import { checkRateLimit } from "@/lib/security/rate-limiter"
import {
  APPROVAL_VALID_DAYS,
  PROFILE_DELETION_RETENTION,
  assertDistinctApprover,
  canApproveProfileDeletion,
  decideDeletionBodySchema,
  isApprovalExpired,
} from "@/lib/admin/profile-deletion"
import {
  NO_STORE,
  executeHardDelete,
  expireApproval,
  profileDeletionAvailability,
  profileDeletionUnavailableResponse,
  writeDeletionAudit,
  type DeletionRequestRow,
} from "@/lib/admin/profile-deletion-server"

function json(body: Record<string, unknown>, status = 200) {
  return NextResponse.json(body, { status, headers: NO_STORE })
}

const REQUEST_COLUMNS =
  "id, target_user_id, kind, status, initiated_by, initiated_at, approved_by, approved_at, approval_valid_until, approval_round, escalated_at, alert_code, pseudo_id, origin, reason_code, grace_until, attempt_count, last_error, last_attempt_at"

/** Fin de grâce non atteinte (fail-closed : date absente ou illisible = non atteinte). */
function graceActive(graceUntil: string | null | undefined): boolean {
  const t = graceUntil ? Date.parse(graceUntil) : Number.NaN
  return !Number.isFinite(t) || t > Date.now()
}

async function approverGate() {
  const gate = await requireAdmin()
  if (!gate.isAdmin || !gate.admin || !gate.user) {
    return { res: json({ error: gate.error || "Accès refusé" }, gate.user ? 403 : 401) } as const
  }
  if (!canApproveProfileDeletion(gate.role.role)) return { res: json({ error: "Accès refusé" }, 403) } as const
  const availability = await profileDeletionAvailability(gate.admin)
  if (!availability.ok) return { res: profileDeletionUnavailableResponse(availability.code) } as const
  return { gate } as const
}

/**
 * GET /api/admin/profile-deletion-requests — purges en attente (super_admin | finance_admin).
 * Hors section Utilisateurs : finance_admin approuve sans administrer les comptes.
 * Aucune donnée de contact (e-mail, téléphone) n'est renvoyée.
 */
export async function GET() {
  try {
    const rate = await checkRateLimit("API_GENERAL")
    if (!rate.success) return json({ error: "Trop de requêtes" }, 429)
    const g = await approverGate()
    if ("res" in g) return g.res
    const admin = g.gate.admin
    // Expirations : réouverture immédiate, alerte, escalade à 30 j (avis Juridique B).
    await admin.rpc("gwa_process_approval_expirations")
    const { data, error } = await admin
      .from("profile_deletion_requests")
      .select(REQUEST_COLUMNS)
      .eq("kind", "hard")
      .in("status", ["pending", "approved"])
      .order("initiated_at", { ascending: true })
      .limit(100)
    if (error) return json({ error: "Lecture impossible" }, 500)
    const rows = (data || []) as Array<DeletionRequestRow & Record<string, unknown>>
    const ids = rows.map((r) => r.target_user_id).filter(Boolean)
    const names = new Map<string, { full_name: string | null; user_type: string | null }>()
    if (ids.length) {
      const { data: profiles } = await admin.from("profiles").select("id, full_name, user_type").in("id", ids)
      for (const p of profiles || []) names.set(p.id, { full_name: p.full_name, user_type: p.user_type })
    }
    return json({
      requests: rows.map((r) => ({
        ...r,
        target: names.get(r.target_user_id) ?? null,
        purge_possible_from: r.grace_until ?? null,
        can_decide: r.initiated_by !== g.gate.user.id,
      })),
      retention: PROFILE_DELETION_RETENTION,
      approval_valid_days: APPROVAL_VALID_DAYS,
    })
  } catch (err) {
    console.error("[api/admin/profile-deletion-requests GET]", err instanceof Error ? err.message.slice(0, 80) : "error")
    return json({ error: "Erreur serveur" }, 500)
  }
}

/**
 * POST /api/admin/profile-deletion-requests
 * { action: "approve_hard_delete", requestId } → purge (compte auth + profil), réessayable ;
 * { action: "reject_hard_delete", requestId, reason_code } → refus.
 * Approbateur ≠ initiateur (contrôle API + contrainte SQL 093).
 * Approbation possible seulement après la fin de la grâce ; elle vaut 7 jours (puis « expired »).
 * Journal écrit AVANT chaque décision (fail-closed).
 */
export async function POST(request: NextRequest) {
  try {
    const rate = await checkRateLimit("API_CREATE")
    if (!rate.success) return json({ error: "Trop de requêtes" }, 429)
    const g = await approverGate()
    if ("res" in g) return g.res
    const { admin, user, role } = g.gate
    const actor = user.id

    const parsed = decideDeletionBodySchema.safeParse(await request.json().catch(() => ({})))
    if (!parsed.success) return json({ error: parsed.error.issues[0]?.message || "Requête invalide" }, 400)
    const body = parsed.data
    if (!canPerformAdminAction(role.role, body.action)) return json({ error: "Accès refusé" }, 403)

    const { data: reqRow, error: reqError } = await admin
      .from("profile_deletion_requests")
      .select(REQUEST_COLUMNS)
      .eq("id", body.requestId)
      .maybeSingle()
    if (reqError || !reqRow || reqRow.kind !== "hard") return json({ error: "Demande introuvable" }, 404)
    let req = reqRow as DeletionRequestRow
    const distinct = assertDistinctApprover(req.initiated_by, actor)
    if (distinct) return json({ error: distinct }, 403)

    if (body.action === "reject_hard_delete") {
      if (req.status !== "pending" && req.status !== "approved") {
        return json({ error: "Cette demande n'est plus en cours." }, 409)
      }
      // Journal AVANT la décision (fail-closed, QA P2).
      if (
        !(await writeDeletionAudit(admin, {
          action: "reject_hard_delete",
          actor,
          target: req.target_user_id,
          reason_code: body.reason_code,
          metadata: { request_id: req.id, pseudo_id: req.pseudo_id ?? null },
        }))
      ) {
        return json({ error: "Journalisation impossible : action annulée." }, 503)
      }
      const { data: upd, error: upError } = await admin
        .from("profile_deletion_requests")
        .update({
          status: req.status === "pending" ? "rejected" : "cancelled",
          rejected_by: actor,
          rejected_at: new Date().toISOString(),
          rejection_reason_code: body.reason_code,
        })
        .eq("id", req.id)
        .eq("status", req.status)
        .select("id")
      if (upError) return json({ error: "Mise à jour impossible" }, 500)
      if (!upd?.length) return json({ error: "Cette demande a changé entre-temps." }, 409)
      return json({ ok: true, message: "Demande de purge refusée." })
    }

    // Approbation expirée : réouverture avant décision (nouvelle tâche d'approbation).
    if (req.status === "approved" && isApprovalExpired(req.approved_at, Date.now(), req.grace_until, req.approval_valid_until)) {
      await expireApproval(admin, req)
      const { data: again } = await admin.from("profile_deletion_requests").select(REQUEST_COLUMNS).eq("id", req.id).maybeSingle()
      if (again) req = again as DeletionRequestRow
    }

    // approve_hard_delete : pending → approved (prise atomique), ou reprise d'un approved non exécuté.
    if (req.status === "pending") {
      // Pas d'approbation pendant la grâce : rien n'est pris, aucune tentative comptée.
      if (graceActive(req.grace_until)) {
        const until = req.grace_until ? String(req.grace_until).slice(0, 10) : "inconnue"
        return json(
          { error: `Délai de grâce en cours : approbation possible à partir du ${until}.`, code: "GRACE_PERIOD_ACTIVE", retryable: true, requestId: req.id },
          409,
        )
      }
      if (!(await writeDeletionAudit(admin, { action: "approve_hard_delete", actor, target: req.target_user_id, metadata: { request_id: req.id, pseudo_id: req.pseudo_id ?? null } }))) {
        return json({ error: "Journalisation impossible : action annulée." }, 503)
      }
      const { data: claimed, error: claimError } = await admin
        .from("profile_deletion_requests")
        .update({ status: "approved", approved_by: actor, approved_at: new Date().toISOString(), last_error: null })
        .eq("id", req.id)
        .eq("status", "pending")
        .select("id")
      if (claimError) return json({ error: "Validation impossible" }, 500)
      if (!claimed?.length) return json({ error: "Cette demande a changé entre-temps." }, 409)
      req.status = "approved"
      req.approved_by = actor
      req.approved_at = new Date().toISOString()
    } else if (req.status !== "approved") {
      return json({ error: "Cette demande n'est plus en cours." }, 409)
    }

    const result = await executeHardDelete(admin, admin.auth.admin, req, actor)
    if (!result.ok) {
      return json({ error: result.error, code: result.code, retryable: result.retryable, requestId: req.id }, result.status)
    }
    return json({ ok: true, message: result.message, requestId: req.id })
  } catch (err) {
    console.error("[api/admin/profile-deletion-requests POST]", err instanceof Error ? err.message.slice(0, 80) : "error")
    return json({ error: "Erreur serveur" }, 500)
  }
}
