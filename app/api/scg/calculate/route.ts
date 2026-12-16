import { type NextRequest, NextResponse } from "next/server"
import { assertSameOrigin } from "@/lib/security/csrf"
import { checkRateLimit } from "@/lib/security/rate-limiter"
import { createClient } from "@/lib/supabase/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { aggregateProducerData } from "@/lib/scg/aggregate"
import { calculateSCG } from "@/lib/scg/engine"
import { scgNextAllowedAt } from "@/lib/scg/cooldown"
import { persistScgResult } from "@/lib/scg/persist"
import {
  SCG_FORCE_AUDIT_ACTION,
  SCG_FORCE_REASON_MIN,
  canForceScgRecalc,
  normalizeForceReason,
} from "@/lib/scg/force"
import { resolveClientIpOrNull } from "@/lib/security/client-ip"

/**
 * POST /api/scg/calculate
 * Calcule le SCG du producteur connecté (ou d'un userId fourni si admin actif).
 *
 * Bridage (côté serveur, source de vérité) :
 *  - rate limit : 5 requêtes / heure / membre (admins exemptés) → 429 ;
 *  - cooldown : si le dernier scg_scores du profil cible est un 5c-v1 de moins de 24 h,
 *    aucune écriture : 429 + Retry-After. Le dernier snapshot est lu en service role APRÈS
 *    le contrôle de session ;
 *  - `force: true` est examiné AVANT le cooldown (et le rate limit membre) :
 *    un non-super_admin (membre ou admin) reçoit 403 SCG_FORCE_FORBIDDEN,
 *    jamais 429 SCG_COOLDOWN ; motif `reason` d'au moins 10 caractères obligatoire
 *    (400 SCG_FORCE_REASON_REQUIRED) ; une ligne `scg_force_recalculate` dans
 *    audit_logs avant le calcul (échec fermé). Le super_admin n'est pas bloqué
 *    par le cooldown.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export async function POST(request: NextRequest) {
  const csrf = assertSameOrigin(request)
  if (csrf) return csrf

  try {
    const supabase = await createClient()
    const {
      data: { user },
    } = await supabase.auth.getUser()

    if (!user) {
      return NextResponse.json({ error: "Non authentifié" }, { status: 401 })
    }

    const admin = createAdminClient()
    const { data: adminRole, error: adminRoleError } = await admin
      .from("admin_roles")
      .select("id, role")
      .eq("user_id", user.id)
      .eq("is_active", true)
      .limit(1)
      .maybeSingle()
    if (adminRoleError) {
      console.error("[api/scg/calculate] admin_roles", adminRoleError.message)
      return NextResponse.json({ error: "Erreur lors du calcul du SCG" }, { status: 500 })
    }
    const isAdmin = !!adminRole

    let targetUserId = user.id
    const body = await request.json().catch(() => ({}))

    // Contrôle `force` AVANT le cooldown : un non-super_admin ne doit jamais
    // recevoir 429 SCG_COOLDOWN quand il demande un recalcul forcé.
    if (body?.force === true) {
      if (!canForceScgRecalc((adminRole as { role?: string | null } | null)?.role)) {
        return NextResponse.json(
          { error: "Recalcul forcé réservé au super administrateur.", code: "SCG_FORCE_FORBIDDEN" },
          { status: 403 },
        )
      }
      const reason = normalizeForceReason(body?.reason)
      if (!reason) {
        return NextResponse.json(
          {
            error: `Motif obligatoire (au moins ${SCG_FORCE_REASON_MIN} caractères) pour un recalcul forcé.`,
            code: "SCG_FORCE_REASON_REQUIRED",
          },
          { status: 400 },
        )
      }
      if (body?.userId && body.userId !== user.id) {
        targetUserId = String(body.userId)
        if (!UUID_RE.test(targetUserId)) {
          return NextResponse.json({ error: "Profil cible invalide" }, { status: 400 })
        }
      }

      const { error: auditError } = await admin.from("audit_logs").insert({
        action: SCG_FORCE_AUDIT_ACTION,
        user_id: user.id,
        target_id: targetUserId,
        target_type: "profile",
        metadata: { reason, role: "super_admin" },
        ip_address: resolveClientIpOrNull(request.headers),
        user_agent: request.headers.get("user-agent")?.slice(0, 500) || null,
        severity: "warning",
      })
      if (auditError) {
        // Pas de recalcul forcé sans trace.
        console.error("[api/scg/calculate] audit force", auditError.message)
        return NextResponse.json({ error: "Journalisation impossible, recalcul annulé" }, { status: 500 })
      }
    } else {
      if (body?.userId && body.userId !== user.id) {
        if (!isAdmin) {
          return NextResponse.json({ error: "Accès refusé" }, { status: 403 })
        }
        targetUserId = String(body.userId)
        if (!UUID_RE.test(targetUserId)) {
          return NextResponse.json({ error: "Profil cible invalide" }, { status: 400 })
        }
      }

      if (!isAdmin) {
        const rate = await checkRateLimit("SCG_CALCULATE", user.id)
        if (!rate.success) {
          const retryAfter = Math.max(1, Math.ceil((rate.resetAt - Date.now()) / 1000))
          return NextResponse.json(
            { error: "Trop de demandes de calcul. Réessayez plus tard.", code: "SCG_RATE_LIMITED", retry_after_seconds: retryAfter },
            { status: 429, headers: { "Retry-After": String(retryAfter) } },
          )
        }
      }

      const { data: latest, error: latestError } = await admin
        .from("scg_scores")
        .select("model_version, created_at")
        .eq("user_id", targetUserId)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle()
      if (latestError) {
        // Échec fermé : sans lecture du dernier snapshot, on n'écrit pas.
        console.error("[api/scg/calculate] lecture du dernier snapshot", latestError.message)
        return NextResponse.json({ error: "Erreur lors du calcul du SCG" }, { status: 500 })
      }
      const nextAllowed = scgNextAllowedAt(latest)
      if (nextAllowed !== null) {
        const retryAfter = Math.max(1, Math.ceil((nextAllowed - Date.now()) / 1000))
        return NextResponse.json(
          {
            error: "Votre score a déjà été calculé dans les dernières 24 h.",
            code: "SCG_COOLDOWN",
            retry_after_seconds: retryAfter,
            next_allowed_at: new Date(nextAllowed).toISOString(),
          },
          { status: 429, headers: { "Retry-After": String(retryAfter) } },
        )
      }
    }

    const data = await aggregateProducerData(targetUserId)
    const result = calculateSCG(data)
    await persistScgResult(targetUserId, result)

    return NextResponse.json(result)
  } catch (error) {
    console.error("[api/scg/calculate]", error)
    return NextResponse.json({ error: "Erreur lors du calcul du SCG" }, { status: 500 })
  }
}
