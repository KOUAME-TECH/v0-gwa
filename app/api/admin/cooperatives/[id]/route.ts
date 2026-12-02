import { type NextRequest, NextResponse } from "next/server"
import { requireAdminSection } from "@/lib/auth/require-admin"
import { assertSameOrigin } from "@/lib/security/csrf"
import { checkRateLimit } from "@/lib/security/rate-limiter"
import { resolveClientIpOrNull } from "@/lib/security/client-ip"

type Ctx = { params: Promise<{ id: string }> }

const NO_STORE = { "Cache-Control": "private, no-store" }
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * PATCH /api/admin/cooperatives/[id]  Body: { action: "qualify" }
 * Validation admin d'une coopérative (is_verified + validation_status=qualified).
 * Écrit en service role après contrôle de la section « cooperatives » : la policy
 * cooperatives_update_managers bloquait silencieusement l'UPDATE en session admin (B0).
 * Idempotent ; journalisé dans audit_logs et admin_logs.
 */
export async function PATCH(request: NextRequest, context: Ctx) {
  const csrf = assertSameOrigin(request)
  if (csrf) return csrf

  try {
    const rate = await checkRateLimit("API_CREATE")
    if (!rate.success) {
      return NextResponse.json({ error: "Trop de requêtes" }, { status: 429, headers: NO_STORE })
    }

    const gate = await requireAdminSection("cooperatives")
    if (!gate.isAdmin || !gate.admin) {
      return NextResponse.json(
        { error: gate.error || "Accès refusé" },
        { status: gate.user ? 403 : 401, headers: NO_STORE },
      )
    }

    const { id } = await context.params
    if (!UUID_RE.test(id)) {
      return NextResponse.json({ error: "Coopérative invalide" }, { status: 400, headers: NO_STORE })
    }
    const body = await request.json().catch(() => ({}))
    if (body?.action !== "qualify") {
      return NextResponse.json({ error: "action requise: qualify" }, { status: 400, headers: NO_STORE })
    }

    const { data: existing, error: findErr } = await gate.admin
      .from("cooperatives")
      .select("id, is_verified, validation_status")
      .eq("id", id)
      .maybeSingle()
    if (findErr) {
      console.error("[api/admin/cooperatives PATCH find]", findErr.message)
      return NextResponse.json({ error: "Lecture impossible" }, { status: 500, headers: NO_STORE })
    }
    if (!existing) {
      return NextResponse.json({ error: "Coopérative introuvable" }, { status: 404, headers: NO_STORE })
    }
    if (existing.is_verified === true && existing.validation_status === "qualified") {
      return NextResponse.json({ success: true, idempotent: true }, { headers: NO_STORE })
    }

    const now = new Date().toISOString()
    const { data, error } = await gate.admin
      .from("cooperatives")
      .update({ is_verified: true, validation_status: "qualified", updated_at: now })
      .eq("id", id)
      .select("id, is_verified, validation_status")
      .single()
    if (error || !data) {
      console.error("[api/admin/cooperatives PATCH update]", error?.message)
      return NextResponse.json({ error: "Validation impossible" }, { status: 500, headers: NO_STORE })
    }

    const before = { is_verified: existing.is_verified, validation_status: existing.validation_status }
    const after = { is_verified: true, validation_status: "qualified" }
    const { error: auditError } = await gate.admin.from("audit_logs").insert({
      action: "cooperative_qualify",
      user_id: gate.user.id,
      target_id: id,
      target_type: "cooperative",
      metadata: { before, after, role: gate.role.role },
      ip_address: resolveClientIpOrNull(request.headers),
      user_agent: request.headers.get("user-agent")?.slice(0, 500) || null,
      severity: "info",
    })
    if (auditError) console.warn("[api/admin/cooperatives PATCH audit_logs]", auditError.message)
    const { error: logError } = await gate.admin.from("admin_logs").insert({
      admin_id: gate.user.id,
      action: "qualify_cooperative",
      entity_type: "cooperative",
      entity_id: id,
      old_data: before,
      new_data: after,
    })
    if (logError) console.warn("[api/admin/cooperatives PATCH admin_logs]", logError.message)

    return NextResponse.json({ success: true, idempotent: false, cooperative: data }, { headers: NO_STORE })
  } catch (err) {
    console.error("[api/admin/cooperatives PATCH]", err)
    return NextResponse.json({ error: "Erreur serveur" }, { status: 500, headers: NO_STORE })
  }
}
