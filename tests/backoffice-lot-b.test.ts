import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { createHash } from "node:crypto"
import path from "node:path"
import { BACKOFFICE_FLAGS, allBackofficeFlagsOff, parseBackofficeFlags } from "@/lib/feature-flags/backoffice"
import { KNOWN_FEATURE_FLAGS } from "@/lib/feature-flags/core"
import { canToggleFeatureFlag } from "@/lib/auth/admin-permissions"
import { evaluateAdminMfa, graceDaysLeft, graceDeadline, ADMIN_MFA_GRACE_DAYS } from "@/lib/auth/admin-mfa"
import { resolveAdminMfa } from "@/lib/auth/admin-mfa-server"
import { canRevealPii, maskEmail, maskPhone, maskPiiFields } from "@/lib/admin/pii"
import { checkAdminOrderTransition } from "@/lib/orders/admin-transitions"
import { computeSla, formatAge, SLA_DEFAULT_HOURS } from "@/lib/admin/sla"
import { missingFromGroups, navGroupsForRole, paletteEntries } from "@/lib/admin/nav-groups"
import { classifyProbe, p95, resetProbeHistory, runProbe } from "@/lib/admin/probes"

const root = path.resolve(__dirname, "..")
const read = (f: string) => readFileSync(path.join(root, f), "utf8")
const sha = (s: string) => createHash("sha256").update(s).digest("hex")

describe("drapeaux lot B", () => {
  it("6 drapeaux, connus du back-office, éteints par défaut", () => {
    expect(BACKOFFICE_FLAGS).toHaveLength(6)
    for (const f of BACKOFFICE_FLAGS) expect(KNOWN_FEATURE_FLAGS).toContain(f)
    expect(Object.values(allBackofficeFlagsOff()).every((v) => v === false)).toBe(true)
    expect(parseBackofficeFlags({ admin_sla: "true", admin_nav_v2: true }).admin_sla).toBe(false)
    expect(parseBackofficeFlags(null).admin_nav_v2).toBe(false)
  })
  it("MFA et recalcul SCG : bascule super_admin uniquement", () => {
    expect(canToggleFeatureFlag("admin", "admin_mfa_required")).toBe(false)
    expect(canToggleFeatureFlag("admin", "scg_recalc")).toBe(false)
    expect(canToggleFeatureFlag("super_admin", "admin_mfa_required")).toBe(true)
    expect(canToggleFeatureFlag("admin", "admin_sla")).toBe(true)
  })
})

describe("B1 — MFA admin", () => {
  const now = Date.parse("2026-12-16T12:00:00Z")
  it("drapeau éteint : jamais bloqué", () => {
    expect(evaluateAdminMfa({ flagOn: false, currentLevel: "aal1", hasVerifiedFactor: true, graceUntil: null })).toEqual({ status: "not_required", blocked: false, graceUntil: null })
  })
  it("drapeau allumé : aal2 ok, facteur sans aal2 bloqué, grâce puis blocage", () => {
    expect(evaluateAdminMfa({ flagOn: true, currentLevel: "aal2", hasVerifiedFactor: true, graceUntil: null }).blocked).toBe(false)
    expect(evaluateAdminMfa({ flagOn: true, currentLevel: "aal1", hasVerifiedFactor: true, graceUntil: null }).status).toBe("verify_required")
    const g = graceDeadline(now)
    expect(evaluateAdminMfa({ flagOn: true, currentLevel: "aal1", hasVerifiedFactor: false, graceUntil: g, now }).status).toBe("grace")
    expect(evaluateAdminMfa({ flagOn: true, currentLevel: "aal1", hasVerifiedFactor: false, graceUntil: g, now: Date.parse(g) + 1 }).status).toBe("enroll_required")
    expect(evaluateAdminMfa({ flagOn: true, currentLevel: null, hasVerifiedFactor: false, graceUntil: null, readError: true }).blocked).toBe(true)
    expect(graceDaysLeft(g, now)).toBe(ADMIN_MFA_GRACE_DAYS)
  })
  it("resolveAdminMfa : drapeau éteint sans aucune lecture ; allumé pose la grâce au premier passage", async () => {
    const calls: string[] = []
    const supabase = {
      auth: { mfa: {
        getAuthenticatorAssuranceLevel: async () => { calls.push("aal"); return { data: { currentLevel: "aal1" }, error: null } },
        listFactors: async () => { calls.push("factors"); return { data: { totp: [] }, error: null } },
      } },
    }
    const updates: unknown[] = []
    const admin = { from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { mfa_grace_until: null }, error: null }) }) }),
      update: (row: unknown) => { updates.push(row); return { eq: () => ({ is: async () => ({ error: null }) }) } },
    }) }
    const off = await resolveAdminMfa({ supabase, admin, roleId: "r1", flagOn: false })
    expect(off.blocked).toBe(false)
    expect(calls).toEqual([])
    const on = await resolveAdminMfa({ supabase, admin, roleId: "r1", flagOn: true, now })
    expect(on.status).toBe("grace")
    expect(updates).toHaveLength(1)
  })
  it("resolveAdminMfa : colonne 110 absente → échec fermé", async () => {
    const supabase = { auth: { mfa: {
      getAuthenticatorAssuranceLevel: async () => ({ data: { currentLevel: "aal1" }, error: null }),
      listFactors: async () => ({ data: { totp: [] }, error: null }),
    } } }
    const admin = { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: { code: "42703" } }) }) }) }) }
    expect((await resolveAdminMfa({ supabase, admin, roleId: "r1", flagOn: true })).blocked).toBe(true)
  })
})

describe("B2 — masquage PII", () => {
  it("masque e-mail et téléphone sans fuite", () => {
    expect(maskEmail("jean.dupont@exemple.org")).toBe("j***@e***.org")
    expect(maskPhone("+225 00 00 00 01 23")).toBe("***123")
    expect(maskPhone("12")).toBe("***")
    const row = maskPiiFields({ id: "x", email: "a.b@test.local", phone: null, full_name: "N" })
    expect(row.email).not.toContain("a.b")
    expect(row.full_name).toBe("N")
  })
  it("révélation : super_admin, admin, support seulement", () => {
    expect(canRevealPii("support")).toBe(true)
    expect(canRevealPii("finance_admin")).toBe(false)
    expect(canRevealPii("moderator")).toBe(false)
  })
})

describe("B4 — transitions de commande", () => {
  it("hors matrice, paid sans paiement vérifié, remboursement → refus", () => {
    expect(checkAdminOrderTransition({ status: "pending" }, "shipped")).toMatchObject({ ok: false, code: "TRANSITION_FORBIDDEN" })
    expect(checkAdminOrderTransition({ status: "pending", payment_status: "pending" }, "paid")).toMatchObject({ ok: false, code: "PAYMENT_NOT_VERIFIED" })
    expect(checkAdminOrderTransition({ status: "paid", payment_status: "paid" }, "cancelled", { refund: true })).toMatchObject({ ok: false, code: "REFUND_REQUIRES_LEDGER" })
    expect(checkAdminOrderTransition({ status: "processing", payment_status: "paid" }, "shipped")).toMatchObject({ ok: true })
    expect(checkAdminOrderTransition({ status: "pending", payment_status: "pending" }, "cancelled")).toMatchObject({ ok: true })
  })
  it("menu : 6 groupes couvrant tout le menu actuel ; palette filtrée par rôle", () => {
    expect(missingFromGroups()).toEqual([])
    expect(navGroupsForRole("super_admin")).toHaveLength(6)
    const mod = paletteEntries("moderator", "").map((e) => e.href)
    expect(mod).not.toContain("/admin/users")
    expect(mod).not.toContain("/admin/finances")
    expect(paletteEntries("support", "verification").map((e) => e.href)).toContain("/admin/verifications")
    expect(paletteEntries("support", "profile-deletions")).toHaveLength(0)
  })
})

describe("B3 — SLA et sondes", () => {
  const now = Date.parse("2026-12-16T12:00:00Z")
  it("seuils par défaut et niveaux", () => {
    expect(SLA_DEFAULT_HOURS).toEqual({ kyc: 24, support: 48, dispute: 72, paid_order_unconfirmed: 48 })
    expect(computeSla("kyc", new Date(now - 25 * 36e5).toISOString(), now)?.breached).toBe(true)
    expect(computeSla("dispute", new Date(now - 60 * 36e5).toISOString(), now)?.level).toBe("warning")
    expect(computeSla("support", "invalide", now)).toBeNull()
    expect(formatAge(50)).toBe("2 j 2 h")
  })
  it("sondes : classement, p95, échec sur exception", async () => {
    resetProbeHistory()
    expect(p95([1, 2, 3, 4, 100])).toBe(100)
    expect(classifyProbe({ at: 0, ok: true, latencyMs: 5000 })).toBe("degraded")
    const s = await runProbe("x", async () => { throw new Error("boom") })
    expect(s.state).toBe("down")
    const s2 = await runProbe("x", async () => true)
    expect(s2.state).toBe("ok")
    expect(s2.lastSuccessAt).not.toBeNull()
  })
})

describe("migration 110", () => {
  const sql = read("scripts/schema/110_backoffice_lot_b.sql")
  const rb = read("scripts/schema/110_backoffice_lot_b.rollback.sql")
  const verify = read("scripts/schema/tests/110_backoffice_lot_b_verify.sql")
  const pg = read("scripts/schema/tests/110_backoffice_lot_b.pglite.mjs")
  it("additive, drapeaux éteints, jamais réactivés", () => {
    expect(sql).toContain("ADD COLUMN IF NOT EXISTS mfa_grace_until timestamptz")
    for (const f of BACKOFFICE_FLAGS) expect(sql).toContain(`('${f}', false, false,`)
    expect(sql).toContain("ON CONFLICT (name) DO NOTHING")
    const code = sql.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n")
    expect(code).not.toMatch(/wallet|082/i)
    expect(rb).toContain("DROP COLUMN IF EXISTS mfa_grace_until")
  })
  it("sha256 consignés", () => {
    const list = read("scripts/schema/110_sha256.txt")
    for (const [f, s] of [
      ["scripts/schema/110_backoffice_lot_b.sql", sql],
      ["scripts/schema/110_backoffice_lot_b.rollback.sql", rb],
      ["scripts/schema/tests/110_backoffice_lot_b_verify.sql", verify],
      ["scripts/schema/tests/110_backoffice_lot_b.pglite.mjs", pg],
    ] as const) expect(list).toContain(sha(s) + "  " + f)
  })
})
