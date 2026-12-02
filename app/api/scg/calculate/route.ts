import { type NextRequest, NextResponse } from "next/server"
import { assertSameOrigin } from "@/lib/security/csrf"
import { checkRateLimit } from "@/lib/security/rate-limiter"
import { createClient } from "@/lib/supabase/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { aggregateProducerData } from "@/lib/scg/aggregate"
import { calculateSCG } from "@/lib/scg/engine"
import { scgNextAllowedAt } from "@/lib/scg/cooldown"
import { persistScgResult } from "@/lib/scg/persist"

/**
 * POST /api/scg/calculate
 * Calcule le SCG du producteur connecté (ou d'un userId fourni si admin actif).
 *
 * Bridage (côté serveur, source de vérité) :
 *  - rate limit : 5 requêtes / heure / membre (admins exemptés) → 429 ;
 *  - cooldown : si le dernier scg_scores du profil cible est un 5c-v1 de moins de 24 h,
 *    aucune écriture : 429 + Retry-After. Le dernier snapshot est lu en service role APRÈS
 *    le contrôle de session ;
 *  - `force: true` n'est honoré que pour un admin actif ; pour les autres il est ignoré
 *    (le cooldown s'applique).
 */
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
      .select("id")
      .eq("user_id", user.id)
      .eq("is_active", true)
      .limit(1)
      .maybeSingle()
    if (adminRoleError) {
      console.error("[api/scg/calculate] admin_roles", adminRoleError.message)
      return NextResponse.json({ error: "Erreur lors du calcul du SCG" }, { status: 500 })
    }
    const isAdmin = !!adminRole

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

    let targetUserId = user.id
    const body = await request.json().catch(() => ({}))

    if (body?.userId && body.userId !== user.id) {
      if (!isAdmin) {
        return NextResponse.json({ error: "Accès refusé" }, { status: 403 })
      }
      targetUserId = String(body.userId)
    }

    const force = isAdmin && body?.force === true
    if (!force) {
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
