import { NextResponse, type NextRequest } from "next/server"
import { z } from "zod"
import { requireAdminSection } from "@/lib/auth/require-admin"
import { denyAdminAccess } from "@/lib/auth/admin-response"
import { checkRateLimit } from "@/lib/security/rate-limiter"
import { fetchFeatureFlag } from "@/lib/feature-flags/core"
import { createChangeRequest, flagForKind, mapChangeRequestError } from "@/lib/admin/four-eyes"

/**
 * Demandes à quatre yeux (099 lot A #104, 100 D4 #105).
 * GET  : liste (section settings = page Configuration), filtre ?status=pending.
 * POST : proposition d'une valeur de paramètre ou d'une règle de drapeau (registre allumé uniquement).
 *        Les demandes de grille et de versement naissent dans leurs routes (pricing, payouts).
 */

const isoDate = z.string().refine((v) => !Number.isNaN(Date.parse(v)), "date ISO requise")

export const proposeSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("config_parameter_value"),
      key: z.string().regex(/^[a-z][a-z0-9_]*([.][a-z0-9_]+)+$/),
      country_code: z.string().regex(/^[A-Z]{2}$/).nullable().optional(),
      scope: z.record(z.string(), z.string()).optional(),
      value: z.union([z.number(), z.string(), z.boolean()]),
      effective_from: isoDate,
      reason: z.string().trim().min(3).max(500),
    })
    .strict(),
  z
    .object({
      kind: z.literal("feature_flag_rule"),
      flag_key: z.string().min(1).max(64),
      enabled: z.boolean(),
      priority: z.number().int().min(0).max(10000).optional(),
      country_code: z.string().regex(/^[A-Z]{2}$/).nullable().optional(),
      user_types: z.array(z.string().max(32)).max(10).nullable().optional(),
      admin_roles: z.array(z.string().max(32)).max(10).nullable().optional(),
      audience: z.enum(["all", "beta", "internal", "test", "allowlist"]).optional(),
      allowlist: z.array(z.string().uuid()).max(500).nullable().optional(),
      rollout_percent: z.number().int().min(0).max(100).optional(),
      valid_from: isoDate.optional(),
      valid_to: isoDate.nullable().optional(),
      reason: z.string().trim().min(3).max(500),
    })
    .strict(),
])

function deny(gate: { user: unknown; error?: string | null }) {
  return denyAdminAccess(gate)
}

export async function GET(request: NextRequest) {
  try {
    const gate = await requireAdminSection("settings")
    if (!gate.isAdmin || !gate.admin) return deny(gate)
    const status = request.nextUrl.searchParams.get("status")
    let q = gate.admin
      .from("change_requests")
      .select("id, kind, target_id, payload, reason, status, requested_by, requested_at, decided_by, decided_at, decision_reason, applied_at, apply_result")
      .order("requested_at", { ascending: false })
      .limit(100)
    if (status) q = q.eq("status", status)
    const { data, error } = await q
    if (error) {
      const m = mapChangeRequestError(error.message)
      return NextResponse.json({ error: m.error, requests: [] }, { status: m.status, headers: { "Cache-Control": "private, no-store" } })
    }
    return NextResponse.json({ requests: data ?? [], me: gate.user.id, role: gate.role.role }, { headers: { "Cache-Control": "private, no-store" } })
  } catch (err) {
    console.error("[api/admin/change-requests GET]", err)
    return NextResponse.json({ error: "Erreur serveur" }, { status: 500, headers: { "Cache-Control": "private, no-store" } })
  }
}

export async function POST(request: NextRequest) {
  try {
    const rate = await checkRateLimit("API_CREATE")
    if (!rate.success) return NextResponse.json({ error: "Trop de requêtes" }, { status: 429, headers: { "Cache-Control": "private, no-store" } })
    const gate = await requireAdminSection("settings")
    if (!gate.isAdmin || !gate.admin) return deny(gate)
    const parsed = proposeSchema.safeParse(await request.json().catch(() => null))
    if (!parsed.success) {
      return NextResponse.json({ error: "Requête invalide", issues: parsed.error.issues.map((i) => i.message) }, { status: 400, headers: { "Cache-Control": "private, no-store" } })
    }
    const input = parsed.data
    if (!(await fetchFeatureFlag(flagForKind(input.kind)))) {
      return NextResponse.json({ error: "Fonctionnalité indisponible", code: "FEATURE_DISABLED" }, { status: 404, headers: { "Cache-Control": "private, no-store" } })
    }
    const { kind, reason, ...rest } = input
    const target = input.kind === "config_parameter_value" ? input.key : input.flag_key
    const payload: Record<string, unknown> = { ...rest }
    delete payload.key
    delete payload.flag_key
    const created = await createChangeRequest(gate.admin, { kind, target_id: target, payload, reason, requested_by: gate.user.id })
    if (!created.ok) return NextResponse.json({ error: created.error }, { status: created.status, headers: { "Cache-Control": "private, no-store" } })
    return NextResponse.json({ success: true, change_request_id: created.id }, { status: 201, headers: { "Cache-Control": "private, no-store" } })
  } catch (err) {
    console.error("[api/admin/change-requests POST]", err)
    return NextResponse.json({ error: "Erreur serveur" }, { status: 500, headers: { "Cache-Control": "private, no-store" } })
  }
}
