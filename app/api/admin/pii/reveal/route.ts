import { type NextRequest, NextResponse } from "next/server"
import { assertSameOrigin } from "@/lib/security/csrf"
import { requireAdmin } from "@/lib/auth/require-admin"
import { canAccessSection } from "@/lib/auth/admin-permissions"
import { checkRateLimit } from "@/lib/security/rate-limiter"
import { getFeatureFlag } from "@/lib/feature-flags/server"
import { ADMIN_PII_MASKING_FLAG } from "@/lib/feature-flags/backoffice"
import { resolveClientIpOrNull } from "@/lib/security/client-ip"
import { PII_VIEWED_ACTION, canRevealPii, isPiiField, isPiiTargetType } from "@/lib/admin/pii"

const NO_STORE = { "Cache-Control": "private, no-store" }
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: NO_STORE })
}

/**
 * POST /api/admin/pii/reveal — B2 (#107). Body : { target_type: "profile"|"cooperative", target_id, field: "email"|"phone" }.
 * Drapeau admin_pii_masking éteint → 404 (rien n'est masqué, rien à révéler).
 * Rôle : super_admin, admin, support + accès à la section de la cible.
 * Une ligne PII_VIEWED (qui, quelle cible, quel champ, quand ; jamais la valeur) est écrite dans
 * audit_logs AVANT de renvoyer la valeur : sans trace, pas de révélation (échec fermé).
 */
export async function POST(request: NextRequest) {
  const csrf = assertSameOrigin(request)
  if (csrf) return csrf
  try {
    const gate = await requireAdmin()
    if (!gate.isAdmin || !gate.admin) {
      return json({ error: gate.error || "Accès refusé" }, gate.user ? 403 : 401)
    }
    if (!(await getFeatureFlag(ADMIN_PII_MASKING_FLAG))) {
      return json({ error: "Fonctionnalité indisponible", code: "FEATURE_DISABLED" }, 404)
    }
    if (!canRevealPii(gate.role.role)) {
      return json({ error: "Rôle insuffisant pour afficher cette donnée", code: "PII_FORBIDDEN" }, 403)
    }

    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
    const targetType = body?.target_type
    const targetId = body?.target_id
    const field = body?.field
    if (!isPiiTargetType(targetType) || !isPiiField(field) || typeof targetId !== "string" || !UUID_RE.test(targetId)) {
      return json({ error: "Requête invalide" }, 400)
    }
    const section = targetType === "profile" ? "users" : "cooperatives"
    if (!canAccessSection(gate.role.role, section)) {
      return json({ error: "Accès section refusé", code: "PII_FORBIDDEN" }, 403)
    }

    const rate = await checkRateLimit("API_SEARCH", `pii:${gate.user.id}`)
    if (!rate.success) return json({ error: "Trop de requêtes" }, 429)

    const table = targetType === "profile" ? "profiles" : "cooperatives"
    const { data: row, error: readError } = await gate.admin.from(table).select(`id, ${field}`).eq("id", targetId).maybeSingle()
    if (readError) {
      console.error("[api/admin/pii/reveal] lecture", readError.message)
      return json({ error: "Lecture impossible" }, 500)
    }
    if (!row) return json({ error: "Introuvable" }, 404)

    const { error: auditError } = await gate.admin.from("audit_logs").insert({
      action: PII_VIEWED_ACTION,
      user_id: gate.user.id,
      target_id: targetId,
      target_type: targetType,
      metadata: { field, role: gate.role.role },
      ip_address: resolveClientIpOrNull(request.headers),
      user_agent: request.headers.get("user-agent")?.slice(0, 500) || null,
      severity: "info",
    })
    if (auditError) {
      console.error("[api/admin/pii/reveal] audit", auditError.message)
      return json({ error: "Journalisation impossible, donnée non affichée" }, 500)
    }

    const value = (row as Record<string, unknown>)[field]
    return json({ field, value: typeof value === "string" ? value : null })
  } catch (err) {
    console.error("[api/admin/pii/reveal]", err instanceof Error ? err.message : "erreur")
    return json({ error: "Erreur serveur" }, 500)
  }
}
