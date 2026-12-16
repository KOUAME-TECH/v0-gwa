import { NextResponse } from "next/server"
import { requireAdminSection } from "@/lib/auth/require-admin"
import { denyAdminAccess } from "@/lib/auth/admin-response"
import { checkRateLimit } from "@/lib/security/rate-limiter"

/**
 * GET /api/admin/config — page Configuration (099 lot A #104), lecture seule.
 * Drapeaux de gouvernance, catalogue et valeurs du registre, journal unifié et intégrité des chaînes.
 * Migration 099 absente : migration_required = true (la page reste utilisable pour le coupe-circuit).
 */
const GOVERNANCE_FLAGS = ["config_registry", "maintenance_mode", "four_eyes_pricing", "four_eyes_payouts"]
const JOURNALS = ["config_parameter_changes", "feature_flag_changes", "change_request_events"]

export async function GET() {
  try {
    const gate = await requireAdminSection("settings")
    if (!gate.isAdmin || !gate.admin) {
      return denyAdminAccess(gate)
    }
    const rate = await checkRateLimit("API_GENERAL", gate.user.id)
    if (!rate.success) return NextResponse.json({ error: "Trop de requêtes" }, { status: 429, headers: { "Cache-Control": "private, no-store" } })

    const admin = gate.admin
    const [flags, params, values, journal] = await Promise.all([
      admin.from("feature_flags").select("name, is_active_public, description").in("name", GOVERNANCE_FLAGS),
      admin.from("config_parameters").select("key, domain, unit, scopes, sensitivity, legacy_source, description_fr").order("key"),
      admin
        .from("config_parameter_values")
        .select("id, key, country_code, scope, value, version, effective_from, effective_to, status")
        .eq("status", "active")
        .order("effective_from", { ascending: false })
        .limit(500),
      admin.from("admin_audit_journal").select("*").order("created_at", { ascending: false }).limit(50),
    ])
    const migrationRequired = Boolean(params.error)
    const integrity: Record<string, unknown> = {}
    if (!migrationRequired) {
      for (const j of JOURNALS) {
        const { data, error } = await admin.rpc("gwa_journal_verify", { p_journal: j })
        integrity[j] = error ? null : Array.isArray(data) ? data[0] : data
      }
    }
    return NextResponse.json(
      {
        role: gate.role.role,
        me: gate.user.id,
        flags: flags.data ?? [],
        migration_required: migrationRequired,
        parameters: params.data ?? [],
        values: values.data ?? [],
        journal: journal.data ?? [],
        integrity,
      },
      { headers: { "Cache-Control": "private, no-store" } },
    )
  } catch (err) {
    console.error("[api/admin/config GET]", err)
    return NextResponse.json({ error: "Erreur serveur" }, { status: 500, headers: { "Cache-Control": "private, no-store" } })
  }
}
