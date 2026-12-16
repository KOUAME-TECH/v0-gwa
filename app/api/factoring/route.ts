import { type NextRequest, NextResponse } from "next/server"
import { assertSameOrigin } from "@/lib/security/csrf"
import { requireUser } from "@/lib/auth/require-admin"
import { createAdminClient } from "@/lib/supabase/admin"
import { checkRateLimit } from "@/lib/security/rate-limiter"
import { roleCanRequestFactoring } from "@/lib/factoring/eligibility"
import {
  FACTORING_NO_STORE,
  factoringDisabledResponse,
  isFactoringEnabled,
} from "@/lib/factoring/flag"
import { factoringQueuePriority } from "@/lib/pricing/entitlements"
import { getFeatureFlag } from "@/lib/feature-flags/server"
import { ADMIN_PII_MASKING_FLAG } from "@/lib/feature-flags/backoffice"
import { maskPiiFields } from "@/lib/admin/pii"
import {
  canUseAdvancedCoopFeatures,
  evaluateCoopQualification,
  countActiveMembers,
  hasLegalDocuments,
} from "@/lib/cooperatives/validation-policy"

/**
 * GET /api/factoring — demandes de l'utilisateur (ou toutes si admin)
 * POST /api/factoring — créer une demande (revue humaine) + snapshot SCG
 *
 * Drapeau `factoring` éteint → 503 FACTORING_DISABLED pour les membres (GET et POST).
 * Seule la file admin (scope=all) reste lisible, pour traiter l'existant.
 * Aucun refus automatique fondé sur le SCG : le score est un instantané d'aide à la
 * décision, la demande part toujours en revue humaine (pending).
 * Toutes les réponses : Cache-Control private, no-store.
 */
function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: FACTORING_NO_STORE })
}

export async function GET(request: NextRequest) {
  try {
    const { user, error } = await requireUser()
    if (!user) {
      return json({ error: error || "Non authentifié" }, 401)
    }

    const enabled = await isFactoringEnabled()
    const scope = request.nextUrl.searchParams.get("scope") || "own"
    if (!enabled && scope !== "all") return factoringDisabledResponse()

    const admin = createAdminClient()

    // Admin ? -> file complète
    const { data: adminRole } = await admin
      .from("admin_roles")
      .select("id")
      .eq("user_id", user.id)
      .eq("is_active", true)
      .maybeSingle()

    if (!enabled && !adminRole) return factoringDisabledResponse()

    if (adminRole && scope === "all") {
      const { data, error: qErr } = await admin
        .from("factoring_requests")
        .select(
          "*, requester:requester_id (id, full_name, phone, city, user_type, scg_score, scg_badge, scg_bancable, subscription_tier)",
        )
        .order("created_at", { ascending: false })
        .limit(200)
      if (qErr) {
        console.error("[api/factoring GET all]", qErr.message)
        return json({ error: "Lecture de la file impossible" }, 500)
      }
      const sorted = [...(data ?? [])].sort((a, b) => {
        const pa = Number((a as { queue_priority?: number }).queue_priority) || 0
        const pb = Number((b as { queue_priority?: number }).queue_priority) || 0
        if (pb !== pa) return pb - pa
        return (
          Date.parse(String(a.created_at)) - Date.parse(String(b.created_at))
        )
      })
      // B2 (#107) : masquage seulement (le drapeau factoring reste éteint, rien n'est réactivé).
      if (await getFeatureFlag(ADMIN_PII_MASKING_FLAG)) {
        const masked = sorted.map((r) => {
          const req = (r as { requester?: Record<string, unknown> | null }).requester
          return req ? { ...r, requester: maskPiiFields(req) } : r
        })
        return json({ requests: masked, is_admin: true, factoring_enabled: enabled, piiMasked: true })
      }
      return json({ requests: sorted, is_admin: true, factoring_enabled: enabled })
    }

    const { data, error: qErr } = await admin
      .from("factoring_requests")
      .select("*")
      .eq("requester_id", user.id)
      .order("created_at", { ascending: false })
      .limit(100)

    if (qErr) {
      console.error("[api/factoring GET]", qErr.message)
      return json({ error: "Lecture des demandes impossible" }, 500)
    }
    return json({ requests: data ?? [], is_admin: !!adminRole, factoring_enabled: enabled })
  } catch (err) {
    console.error("[api/factoring GET]", err)
    return json({ error: "Erreur serveur" }, 500)
  }
}

export async function POST(request: NextRequest) {
  const csrf = assertSameOrigin(request)
  if (csrf) return csrf

  try {
    if (!(await isFactoringEnabled())) return factoringDisabledResponse()

    const rate = await checkRateLimit("API_CREATE")
    if (!rate.success) {
      return json({ error: "Trop de requêtes" }, 429)
    }

    const { user, error } = await requireUser()
    if (!user) {
      return json({ error: error || "Non authentifié" }, 401)
    }

    const body = await request.json().catch(() => ({}))
    const amount = Number(body?.amount_fcfa)
    const orderId = body?.order_id ? String(body.order_id) : null

    if (!Number.isFinite(amount) || amount <= 0) {
      return json({ error: "Montant invalide" }, 400)
    }
    if (amount > 500_000_000) {
      return json({ error: "Montant trop élevé" }, 400)
    }

    const admin = createAdminClient()

    // Profil + snapshot SCG au moment de la demande
    const { data: profile } = await admin
      .from("profiles")
      .select(
        "id, user_type, scg_score, scg_badge, scg_bancable, subscription_tier, coop_id",
      )
      .eq("id", user.id)
      .maybeSingle()

    if (!roleCanRequestFactoring(profile?.user_type)) {
      return json({
          error:
            "Seuls les producteurs et coopératives peuvent demander de l'affacturage.",
          code: "ROLE_NOT_ELIGIBLE",
          user_type: profile?.user_type ?? null,
        }, 403)
    }

    // Coop restricted → pas d'affacturage (feature avancée)
    if (profile?.user_type === "cooperative" && profile.coop_id) {
      const { data: coop } = await admin
        .from("cooperatives")
        .select("id, created_at, legal_documents, registration_number, validation_status")
        .eq("id", profile.coop_id)
        .maybeSingle()
      if (coop) {
        const { data: members } = await admin
          .from("cooperative_members")
          .select("is_active")
          .eq("cooperative_id", coop.id)
        const access = evaluateCoopQualification({
          createdAt: coop.created_at,
          activeMemberCount: countActiveMembers(members),
          hasLegalDocs: hasLegalDocuments(
            coop.legal_documents,
            coop.registration_number,
          ),
          adminStatus: coop.validation_status,
        }).access
        if (!canUseAdvancedCoopFeatures(access)) {
          return json({
              error:
                "Affacturage réservé aux coopératives qualifiées (membres + docs). Fonctions de base restent ouvertes.",
              code: "COOP_ADVANCED_RESTRICTED",
              access,
            }, 403)
        }
      }
    }

    // Aucun refus automatique sur le SCG (avis du 25/11, art. 25 loi 2013-450) :
    // le score est figé comme instantané pour la revue humaine.
    const score = profile?.scg_score ?? null

    const queuePriority = factoringQueuePriority(profile?.subscription_tier)

    // order_id optionnel : doit appartenir au demandeur (vendeur ou acheteur)
    if (orderId) {
      const { data: order } = await admin
        .from("orders")
        .select("id, buyer_id, seller_id")
        .eq("id", orderId)
        .maybeSingle()
      if (!order || (order.seller_id !== user.id && order.buyer_id !== user.id)) {
        return json({ error: "Commande invalide ou non associée à votre compte" }, 400)
      }
    }

    const insertBase: Record<string, unknown> = {
      requester_id: user.id,
      order_id: orderId,
      amount_fcfa: amount,
      status: "pending",
      scg_score_snapshot: score,
      scg_badge_snapshot: profile?.scg_badge ?? null,
      queue_priority: queuePriority,
    }

    let { data: created, error: insErr } = await admin
      .from("factoring_requests")
      .insert(insertBase)
      .select()
      .single()

    if (insErr && /queue_priority|column/i.test(insErr.message)) {
      const { queue_priority: _qp, ...withoutPriority } = insertBase
      const fallback = await admin
        .from("factoring_requests")
        .insert(withoutPriority)
        .select()
        .single()
      created = fallback.data
      insErr = fallback.error
    }

    if (insErr || !created) {
      console.error("[api/factoring POST]", insErr?.message)
      return json({ error: "Création de la demande impossible" }, 400)
    }

    // Notifier les admins (file d'affacturage)
    const { data: admins } = await admin
      .from("admin_roles")
      .select("user_id")
      .eq("is_active", true)

    if (admins?.length) {
      await admin.from("notifications").insert(
        admins.map((a) => ({
          user_id: a.user_id,
          type: "alert",
          title: "Nouvelle demande d'affacturage",
          message: `Demande de ${Math.round(amount)} FCFA à examiner`,
          body: `Affacturage — ${Math.round(amount)} FCFA`,
          link: "/admin/factoring",
          is_read: false,
          read: false,
        })),
      )
    }

    return json({ request: created }, 201)
  } catch (err) {
    console.error("[api/factoring POST]", err)
    return json({ error: "Erreur serveur" }, 500)
  }
}
