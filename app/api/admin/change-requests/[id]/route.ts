import { NextResponse, type NextRequest } from "next/server"
import { z } from "zod"
import { requireAdminSection } from "@/lib/auth/require-admin"
import { denyAdminAccess } from "@/lib/auth/admin-response"
import { canApproveChangeRequest } from "@/lib/auth/admin-permissions"
import { checkRateLimit } from "@/lib/security/rate-limiter"
import { fetchFeatureFlag } from "@/lib/feature-flags/core"
import { applyChangeRequest, flagForKind, mapChangeRequestError, type ChangeRequestRow } from "@/lib/admin/four-eyes"

/**
 * POST /api/admin/change-requests/[id] — décision sur une demande à quatre yeux.
 * approve | reject : super_admin | finance_admin (règles de drapeaux : super_admin), jamais l'initiateur.
 * cancel : l'initiateur seulement. Une demande approuvée est appliquée aussitôt, l'approbateur étant l'acteur.
 */
type Context = { params: Promise<{ id: string }> }

export const decisionSchema = z
  .object({ decision: z.enum(["approve", "reject", "cancel"]), reason: z.string().trim().min(3).max(500).optional() })
  .strict()
  .refine((v) => v.decision !== "reject" || Boolean(v.reason), { message: "Motif obligatoire pour un refus" })

export async function POST(request: NextRequest, context: Context) {
  try {
    const rate = await checkRateLimit("API_CREATE")
    if (!rate.success) return NextResponse.json({ error: "Trop de requêtes" }, { status: 429, headers: { "Cache-Control": "private, no-store" } })
    const { id } = await context.params
    const parsed = decisionSchema.safeParse(await request.json().catch(() => null))
    if (!parsed.success) {
      return NextResponse.json({ error: "Requête invalide", issues: parsed.error.issues.map((i) => i.message) }, { status: 400, headers: { "Cache-Control": "private, no-store" } })
    }
    const { decision, reason } = parsed.data

    const base = await requireAdminSection("dashboard")
    if (!base.isAdmin || !base.admin) {
      return denyAdminAccess(base)
    }
    const { data: row, error: readError } = await base.admin
      .from("change_requests")
      .select("id, kind, target_id, payload, reason, status, requested_by, decided_by")
      .eq("id", id)
      .maybeSingle()
    if (readError) return NextResponse.json({ error: mapChangeRequestError(readError.message).error }, { status: 500, headers: { "Cache-Control": "private, no-store" } })
    if (!row) return NextResponse.json({ error: "Demande introuvable" }, { status: 404, headers: { "Cache-Control": "private, no-store" } })
    const req = row as ChangeRequestRow

    const section = req.kind === "payout_mark_paid" ? "finances" : req.kind.startsWith("pricing_") ? "pricing" : "settings"
    const gate = await requireAdminSection(section)
    if (!gate.isAdmin || !gate.admin) {
      return denyAdminAccess(gate)
    }

    if (decision === "cancel") {
      if (req.requested_by !== gate.user.id) {
        return NextResponse.json({ error: "Seul l'initiateur peut annuler" }, { status: 403, headers: { "Cache-Control": "private, no-store" } })
      }
      const { error } = await gate.admin
        .from("change_requests")
        .update({ status: "cancelled", decided_by: gate.user.id, decision_reason: reason ?? null })
        .eq("id", id)
        .eq("status", "pending")
      if (error) {
        const m = mapChangeRequestError(error.message)
        return NextResponse.json({ error: m.error }, { status: m.status, headers: { "Cache-Control": "private, no-store" } })
      }
      return NextResponse.json({ success: true, status: "cancelled" }, { headers: { "Cache-Control": "private, no-store" } })
    }

    if (!canApproveChangeRequest(gate.role.role, req.kind)) {
      return NextResponse.json({ error: "Rôle approbateur requis" }, { status: 403, headers: { "Cache-Control": "private, no-store" } })
    }
    if (req.requested_by === gate.user.id) {
      return NextResponse.json({ error: "Quatre yeux : vous ne pouvez pas valider votre propre demande" }, { status: 403, headers: { "Cache-Control": "private, no-store" } })
    }
    if (req.status !== "pending") {
      return NextResponse.json({ error: "Demande déjà traitée" }, { status: 409, headers: { "Cache-Control": "private, no-store" } })
    }
    if (decision === "approve" && !(await fetchFeatureFlag(flagForKind(req.kind)))) {
      return NextResponse.json({ error: "Double validation désactivée : demande non applicable", code: "FEATURE_DISABLED" }, { status: 409, headers: { "Cache-Control": "private, no-store" } })
    }

    const { data: decided, error: decideError } = await gate.admin
      .from("change_requests")
      .update({ status: decision === "approve" ? "approved" : "rejected", decided_by: gate.user.id, decision_reason: reason ?? null })
      .eq("id", id)
      .eq("status", "pending")
      .select("id")
      .maybeSingle()
    if (decideError) {
      const m = mapChangeRequestError(decideError.message)
      return NextResponse.json({ error: m.error }, { status: m.status, headers: { "Cache-Control": "private, no-store" } })
    }
    if (!decided) return NextResponse.json({ error: "Demande déjà traitée" }, { status: 409, headers: { "Cache-Control": "private, no-store" } })
    if (decision === "reject") return NextResponse.json({ success: true, status: "rejected" }, { headers: { "Cache-Control": "private, no-store" } })

    const applied = await applyChangeRequest(gate.admin, req, gate.user.id)
    await gate.admin
      .from("change_requests")
      .update({ status: applied.ok ? "applied" : "failed", apply_result: applied.ok ? { ok: true } : { ok: false, error: applied.error } })
      .eq("id", id)
      .eq("status", "approved")
    if (!applied.ok) {
      return NextResponse.json({ error: applied.error, status: "failed" }, { status: applied.status, headers: { "Cache-Control": "private, no-store" } })
    }
    return NextResponse.json({ success: true, status: "applied" }, { headers: { "Cache-Control": "private, no-store" } })
  } catch (err) {
    console.error("[api/admin/change-requests/[id] POST]", err)
    return NextResponse.json({ error: "Erreur serveur" }, { status: 500, headers: { "Cache-Control": "private, no-store" } })
  }
}
