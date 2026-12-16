import { type NextRequest, NextResponse } from "next/server"
import { assertSameOrigin } from "@/lib/security/csrf"
import { requireSuperAdmin } from "@/lib/auth/require-admin"
import { checkRateLimit } from "@/lib/security/rate-limiter"
import { getFeatureFlag } from "@/lib/feature-flags/server"
import { SCG_RECALC_FLAG } from "@/lib/feature-flags/backoffice"
import { resolveClientIpOrNull } from "@/lib/security/client-ip"
import { aggregateProducerData } from "@/lib/scg/aggregate"
import { calculateSCG, type SCGResult } from "@/lib/scg/engine"
import { persistScgResult } from "@/lib/scg/persist"
import {
  SCG_RECALC_AUDIT_ACTION,
  SCG_RECALC_CONFIRM,
  SCG_RECALC_MAX_PROFILES,
  SCG_RECALC_REASON_MIN,
  buildRecalcPlan,
  exclusionReasons,
  type RecalcProfile,
} from "@/lib/scg/recalc-batch"

const NO_STORE = { "Cache-Control": "private, no-store" }
const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: NO_STORE })

/**
 * POST /api/admin/scg/recalculate — D2 (#110). Body : { mode?: "dry_run" | "apply", confirm?, reason?, limit? }.
 *  - super_admin uniquement (sinon 403, aucune lecture de score) ; drapeau scg_recalc éteint → 404 ;
 *  - dry_run (défaut) : calcule sans aucune écriture et renvoie le diff avant/après (sans donnée personnelle) ;
 *  - apply : confirm = "RECALCULER" + motif ≥ 10 caractères ; refus global (409) si un producteur actif
 *    serait écarté ; ligne audit_logs AVANT toute écriture (échec fermé) ; écriture via persistScgResult.
 * Aucune exécution en prod (dry-run compris) sans go écrit de Yao.
 */
export async function POST(request: NextRequest) {
  const csrf = assertSameOrigin(request)
  if (csrf) return csrf
  try {
    const gate = await requireSuperAdmin()
    if (!gate.isAdmin || !gate.admin) return json({ error: gate.error || "Accès refusé" }, gate.user ? 403 : 401)
    if (!(await getFeatureFlag(SCG_RECALC_FLAG))) return json({ error: "Fonctionnalité indisponible", code: "FEATURE_DISABLED" }, 404)

    const body = ((await request.json().catch(() => ({}))) ?? {}) as Record<string, unknown>
    const mode = body.mode === "apply" ? "apply" : "dry_run"
    const limit = Math.min(SCG_RECALC_MAX_PROFILES, Math.max(1, Number(body.limit) || SCG_RECALC_MAX_PROFILES))
    const reason = typeof body.reason === "string" ? body.reason.replace(/\s+/g, " ").trim().slice(0, 500) : ""
    if (mode === "apply" && (body.confirm !== SCG_RECALC_CONFIRM || reason.length < SCG_RECALC_REASON_MIN)) {
      return json({ error: `Confirmation « ${SCG_RECALC_CONFIRM} » et motif (≥ ${SCG_RECALC_REASON_MIN} caractères) requis.`, code: "SCG_RECALC_CONFIRM_REQUIRED" }, 400)
    }

    const rate = await checkRateLimit("API_CREATE", `scg-recalc:${gate.user.id}`)
    if (!rate.success) return json({ error: "Trop de requêtes" }, 429)

    const admin = gate.admin
    const { data: profiles, error: pErr } = await admin
      .from("profiles")
      .select("id, user_type, is_suspended, scg_score, scg_badge, scg_bancable")
      .order("created_at", { ascending: true })
      .limit(limit)
    if (pErr) return json({ error: "Lecture des profils impossible" }, 500)
    const ids = (profiles ?? []).map((p: { id: string }) => p.id)

    const sellerCount = new Map<string, number>()
    const latest = new Map<string, { model_version?: string | null; created_at?: string | null }>()
    if (ids.length) {
      const [{ data: orders, error: oErr }, { data: scores, error: sErr }] = await Promise.all([
        admin.from("orders").select("seller_id").in("seller_id", ids),
        admin.from("scg_scores").select("user_id, model_version, created_at").in("user_id", ids).order("created_at", { ascending: false }),
      ])
      if (oErr || sErr) return json({ error: "Lecture des exclusions impossible" }, 500)
      for (const o of (orders ?? []) as { seller_id: string }[]) sellerCount.set(o.seller_id, (sellerCount.get(o.seller_id) ?? 0) + 1)
      for (const s of (scores ?? []) as { user_id: string; model_version: string | null; created_at: string | null }[]) {
        if (!latest.has(s.user_id)) latest.set(s.user_id, s)
      }
    }

    const now = Date.now()
    const entries: { profile: RecalcProfile; result: SCGResult | null }[] = []
    for (const p of (profiles ?? []) as Omit<RecalcProfile, "seller_orders" | "latest">[]) {
      const profile: RecalcProfile = { ...p, seller_orders: sellerCount.get(p.id) ?? 0, latest: latest.get(p.id) ?? null }
      const result = exclusionReasons(profile, now).length ? null : calculateSCG(await aggregateProducerData(p.id, admin))
      entries.push({ profile, result })
    }
    const plan = buildRecalcPlan(entries, now)

    if (mode === "dry_run") return json({ mode, written: 0, ...plan })

    if (!plan.canApply) {
      return json({ mode, written: 0, code: "SCG_RECALC_BLOCKED", error: "Au moins un producteur actif serait écarté : rien n'est appliqué.", ...plan }, 409)
    }
    const { error: auditError } = await admin.from("audit_logs").insert({
      action: SCG_RECALC_AUDIT_ACTION,
      user_id: gate.user.id,
      target_type: "scg_batch",
      metadata: { reason, summary: plan.summary, role: "super_admin" },
      ip_address: resolveClientIpOrNull(request.headers),
      user_agent: request.headers.get("user-agent")?.slice(0, 500) || null,
      severity: "warning",
    })
    if (auditError) return json({ error: "Journalisation impossible, recalcul annulé" }, 500)

    let written = 0
    const failures: string[] = []
    for (const { profile, result } of entries) {
      if (!result) continue
      try {
        await persistScgResult(profile.id, result, admin)
        written++
      } catch {
        failures.push(profile.id.slice(0, 8))
      }
    }
    return json({ mode, written, failures, summary: plan.summary })
  } catch (err) {
    console.error("[api/admin/scg/recalculate]", err instanceof Error ? err.message : "erreur")
    return json({ error: "Erreur serveur" }, 500)
  }
}
