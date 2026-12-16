import { describe, it, expect, vi, beforeEach } from "vitest"
import { readFileSync } from "node:fs"
import { createHash } from "node:crypto"
import path from "node:path"
import { evaluateFlag, flagBucket, type FlagRule } from "@/lib/feature-flags/rules"
import { resolveParam, validateParamValue, type ParamValueRow } from "@/lib/config/registry"
import { canApproveChangeRequest, canToggleFeatureFlag } from "@/lib/auth/admin-permissions"

// Lot A (#104) + D4 (#105) : migrations 099/100, parité SQL/TS, routes derrière drapeaux éteints.
const root = path.resolve(__dirname, "..")
const read = (f: string) => readFileSync(path.join(root, f), "utf8")
const sha = (s: string) => createHash("sha256").update(s).digest("hex")
const sql099 = read("scripts/schema/099_config_registry.sql")
const rb099 = read("scripts/schema/099_config_registry.rollback.sql")
const sql100 = read("scripts/schema/100_four_eyes_pricing_payouts.sql")
const V = JSON.parse(read("scripts/schema/tests/fixtures/099_vectors.json"))

describe("099 / 100 — SQL", () => {
  it("additive : aucune modification de table existante, drapeaux insérés éteints", () => {
    expect(sql099).not.toMatch(/ALTER TABLE public\.(platform_settings|feature_flags|admin_roles|withdrawal_requests|pricing_)/)
    expect(sql099).not.toMatch(/UPDATE public\.(platform_settings|feature_flags)/)
    expect(sql099).toMatch(/SELECT v\.name, false, false, v\.description/)
    expect(sql100).toMatch(/SELECT v\.name, false, false, v\.description/)
    expect(sql100).not.toMatch(/ALTER TABLE public\.withdrawal_requests|admin_update_manual_payout\s*\(/)
    expect(sql100).not.toMatch(/(UPDATE|INSERT INTO|DELETE FROM) public\.withdrawal_requests/)
  })
  it("wallet, 082, affacturage non touchés ; drapeaux verrouillés", () => {
    for (const s of [sql099, sql100]) {
      expect(s).not.toMatch(/financial_ledger|get_seller_eligible_proceeds|lib\/wallet\//)
    }
    expect(sql099).toContain("SELECT p_key IN ('wallet', 'internal_wallet', 'factoring', 'profile_deletion', 'zero_loss_guard')")
  })
  it("quatre yeux, append-only, chaîne SHA-256, droits", () => {
    expect(sql099).toContain("CONSTRAINT change_requests_four_eyes CHECK (status IN ('pending', 'cancelled') OR (decided_by IS NOT NULL AND decided_by <> requested_by))")
    expect(sql099).toMatch(/BEFORE UPDATE OR DELETE ON public\.change_request_events FOR EACH ROW EXECUTE FUNCTION public\.gwa_journal_append_only/)
    expect(sql099).toMatch(/BEFORE TRUNCATE ON public\.config_parameter_changes/)
    expect(sql099).toContain("encode(sha256(convert_to(coalesce(v_prev, '') || '|' ||")
    expect(sql099).toMatch(/GRANT SELECT ON TABLE public\.config_parameter_changes, public\.feature_flag_changes, public\.change_request_events, public\.admin_audit_journal TO service_role/)
    expect(sql099).toMatch(/FROM PUBLIC, anon, authenticated, service_role;/)
    expect(rb099).toContain("DELETE FROM public.feature_flags WHERE name IN ('config_registry', 'maintenance_mode');")
  })
  it("sha256 consignés", () => {
    for (const list of ["scripts/schema/099_sha256.txt", "scripts/schema/100_sha256.txt"]) {
      const lines = read(list).trim().split("\n")
      expect(lines.length).toBeGreaterThanOrEqual(4)
      for (const l of lines) {
        const [h, f] = l.split(/\s+/)
        expect(sha(read(f)), f).toBe(h)
      }
    }
  })
})

describe("parité TS ↔ SQL (vecteurs partagés, aussi exécutés en PGlite)", () => {
  it("évaluation des drapeaux", () => {
    for (const c of V.flags.cases) {
      const got = evaluateFlag({ key: c.key, legacy: V.flags.legacy[c.key] === true, rules: V.flags.rules as FlagRule[], ctx: c.ctx, at: new Date(c.at) })
      expect(got, c.key + " " + c.why).toBe(c.expected)
    }
    expect(flagBucket("video_calls", "00000000-0000-4000-8000-00000000000b")).toBe(4)
  })
  it("résolution des paramètres", () => {
    for (const c of V.params.cases) {
      const got = resolveParam({ rows: V.params.rows as ParamValueRow[], defaults: V.params.defaults, key: c.key, country: c.country, scope: c.scope, at: new Date(c.at) })
      expect(got, JSON.stringify(c)).toEqual(c.expected)
    }
  })
  it("validation des valeurs", () => {
    for (const c of V.validate) expect(validateParamValue(c.schema, c.value), JSON.stringify(c)).toBe(c.expected)
  })
})

describe("permissions", () => {
  it("approbateurs : super_admin et finance_admin ; règles de drapeau : super_admin", () => {
    expect(canApproveChangeRequest("super_admin", "pricing_plan_update")).toBe(true)
    expect(canApproveChangeRequest("finance_admin", "payout_mark_paid")).toBe(true)
    for (const r of ["admin", "support", "moderator"]) expect(canApproveChangeRequest(r, "pricing_plan_update")).toBe(false)
    expect(canApproveChangeRequest("finance_admin", "feature_flag_rule")).toBe(false)
  })
  it("drapeaux de gouvernance et coupe-circuit : super_admin uniquement", () => {
    for (const f of ["maintenance_mode", "config_registry", "four_eyes_pricing", "four_eyes_payouts"]) {
      expect(canToggleFeatureFlag("super_admin", f)).toBe(true)
      expect(canToggleFeatureFlag("admin", f)).toBe(false)
    }
  })
})

// ---- Routes (mocks) ----------------------------------------------------------------------------
type Op = { table: string; kind: string; payload?: unknown }
const ops: Op[] = []
const state = {
  role: "finance_admin",
  userId: "u-init",
  flags: {} as Record<string, boolean>,
  request: null as null | Record<string, unknown>,
  rpcError: null as null | { message: string },
}

function from(table: string) {
  let kind = "select"
  let payload: unknown
  const b: Record<string, unknown> = {}
  const chain = () => b
  for (const m of ["select", "eq", "in", "order", "limit"]) b[m] = chain
  b.insert = (p: unknown) => { kind = "insert"; payload = p; ops.push({ table, kind, payload }); return b }
  b.update = (p: unknown) => { kind = "update"; payload = p; ops.push({ table, kind, payload }); return b }
  const result = () => {
    if (table === "change_requests" && kind === "insert") return { data: { id: "cr-1" }, error: null }
    if (table === "change_requests" && kind === "select") return { data: state.request, error: null }
    if (table === "change_requests" && kind === "update") return { data: { id: "cr-1" }, error: null }
    if (table === "pricing_plans") return { data: { id: "plan-1", monthly_fee: 0, ...(kind === "update" ? (payload as object) : {}) }, error: null }
    if (table === "withdrawal_requests") return { data: { user_id: "seller", amount_fcfa: 10000, status: "processing" }, error: null }
    return { data: null, error: null }
  }
  b.maybeSingle = async () => result()
  b.single = async () => result()
  b.then = (resolve: (v: unknown) => unknown) => Promise.resolve(result()).then(resolve)
  return b
}
const admin = {
  from,
  rpc: async (fn: string, args: unknown) => {
    ops.push({ table: "rpc:" + fn, kind: "rpc", payload: args })
    return { data: { ok: true }, error: state.rpcError }
  },
}

vi.mock("@/lib/auth/require-admin", () => ({
  requireAdminSection: async () => ({ isAdmin: true, user: { id: state.userId }, admin, role: { role: state.role }, error: null }),
}))
vi.mock("@/lib/security/rate-limiter", () => ({ checkRateLimit: async () => ({ success: true }) }))
vi.mock("@/lib/security/csrf", () => ({ assertSameOrigin: () => null }))
vi.mock("@/lib/feature-flags/core", async (orig) => ({
  ...(await orig<typeof import("@/lib/feature-flags/core")>()),
  fetchFeatureFlag: async (k: string) => state.flags[k] === true,
}))

const req = (url: string, method: string, body: unknown) =>
  new Request("https://gwa.test" + url, { method, headers: { "content-type": "application/json", origin: "https://gwa.test" }, body: JSON.stringify(body) }) as never

beforeEach(() => {
  ops.length = 0
  Object.assign(state, { role: "finance_admin", userId: "u-init", flags: {}, request: null, rpcError: null })
})

describe("PATCH /api/admin/pricing (D4)", () => {
  it("drapeau éteint : application immédiate, aucune demande", async () => {
    const { PATCH } = await import("@/app/api/admin/pricing/route")
    const res = await PATCH(req("/api/admin/pricing", "PATCH", { plan_id: "plan-1", patch: { monthly_fee: 5000 } }))
    expect(res.status).toBe(200)
    expect(ops.some((o) => o.table === "pricing_plans" && o.kind === "update")).toBe(true)
    expect(ops.some((o) => o.table === "change_requests")).toBe(false)
  })
  it("drapeau allumé : demande 202, grille non modifiée ; motif obligatoire", async () => {
    state.flags.four_eyes_pricing = true
    const { PATCH } = await import("@/app/api/admin/pricing/route")
    expect((await PATCH(req("/api/admin/pricing", "PATCH", { plan_id: "plan-1", patch: { monthly_fee: 5000 } }))).status).toBe(400)
    const res = await PATCH(req("/api/admin/pricing", "PATCH", { plan_id: "plan-1", patch: { monthly_fee: 5000 }, reason: "nouvelle grille" }))
    expect(res.status).toBe(202)
    expect(ops.some((o) => o.table === "pricing_plans" && o.kind === "update")).toBe(false)
    const cr = ops.find((o) => o.table === "change_requests" && o.kind === "insert")
    expect(cr?.payload).toMatchObject({ kind: "pricing_plan_update", target_id: "plan-1", requested_by: "u-init", payload: { patch: { monthly_fee: 5000 } } })
  })
})

describe("PATCH /api/admin/payouts/[id] (D4)", () => {
  const ctx = { params: Promise.resolve({ id: "w-1" }) }
  it("drapeau éteint : RPC historique appelée", async () => {
    const { PATCH } = await import("@/app/api/admin/payouts/[id]/route")
    const res = await PATCH(req("/api/admin/payouts/w-1", "PATCH", { status: "paid", payout_reference: "REF-1" }), ctx)
    expect(res.status).toBe(200)
    expect(ops.some((o) => o.table === "rpc:admin_update_manual_payout")).toBe(true)
  })
  it("drapeau allumé : demande 202, aucune RPC", async () => {
    state.flags.four_eyes_payouts = true
    const { PATCH } = await import("@/app/api/admin/payouts/[id]/route")
    const res = await PATCH(req("/api/admin/payouts/w-1", "PATCH", { status: "paid", payout_reference: "REF-1" }), ctx)
    expect(res.status).toBe(202)
    expect(ops.some((o) => o.table.startsWith("rpc:"))).toBe(false)
    expect(ops.find((o) => o.table === "change_requests")?.payload).toMatchObject({ kind: "payout_mark_paid", target_id: "w-1" })
  })
})

describe("POST /api/admin/change-requests/[id]", () => {
  const ctx = { params: Promise.resolve({ id: "cr-1" }) }
  const pending = { id: "cr-1", kind: "payout_mark_paid", target_id: "w-1", payload: { payout_reference: "REF-1" }, reason: "ok", status: "pending", requested_by: "u-init", decided_by: null }
  it("auto-approbation refusée (403)", async () => {
    state.flags.four_eyes_payouts = true
    state.request = pending
    const { POST } = await import("@/app/api/admin/change-requests/[id]/route")
    expect((await POST(req("/api/admin/change-requests/cr-1", "POST", { decision: "approve" }), ctx)).status).toBe(403)
    expect(ops.some((o) => o.kind === "update" || o.kind === "rpc")).toBe(false)
  })
  it("rôle non approbateur refusé (403)", async () => {
    state.flags.four_eyes_payouts = true
    state.request = pending
    state.role = "support"
    state.userId = "u-other"
    const { POST } = await import("@/app/api/admin/change-requests/[id]/route")
    expect((await POST(req("/api/admin/change-requests/cr-1", "POST", { decision: "approve" }), ctx)).status).toBe(403)
  })
  it("approbation par une 2e personne : RPC avec l'approbateur comme acteur, puis applied", async () => {
    state.flags.four_eyes_payouts = true
    state.request = pending
    state.role = "super_admin"
    state.userId = "u-approver"
    const { POST } = await import("@/app/api/admin/change-requests/[id]/route")
    const res = await POST(req("/api/admin/change-requests/cr-1", "POST", { decision: "approve" }), ctx)
    expect(res.status).toBe(200)
    const rpc = ops.find((o) => o.table === "rpc:admin_update_manual_payout")
    expect(rpc?.payload).toMatchObject({ p_request_id: "w-1", p_new_status: "paid", p_actor: "u-approver" })
    expect(ops.filter((o) => o.table === "change_requests" && o.kind === "update").map((o) => (o.payload as { status: string }).status)).toEqual(["approved", "applied"])
  })
  it("drapeau éteint : approbation refusée (409), rien n'est appliqué", async () => {
    state.request = pending
    state.role = "super_admin"
    state.userId = "u-approver"
    const { POST } = await import("@/app/api/admin/change-requests/[id]/route")
    expect((await POST(req("/api/admin/change-requests/cr-1", "POST", { decision: "approve" }), ctx)).status).toBe(409)
    expect(ops.some((o) => o.kind === "rpc")).toBe(false)
  })
})

describe("coupe-circuit maintenance", () => {
  it("portée : public et API membres oui ; back-office, auth, webhooks, cron, santé non", async () => {
    const { maintenancePathScope } = await vi.importActual<typeof import("@/lib/feature-flags/core")>("@/lib/feature-flags/core")
    expect(maintenancePathScope("/")).toBe("page")
    expect(maintenancePathScope("/marketplace")).toBe("page")
    expect(maintenancePathScope("/api/orders")).toBe("api")
    for (const p of ["/admin", "/admin/settings", "/api/admin/config", "/auth/login", "/api/webhooks/geniuspay", "/api/cron/x", "/api/health", "/maintenance"]) {
      expect(maintenancePathScope(p), p).toBeNull()
    }
    expect(maintenancePathScope("/authors")).toBe("page")
  })
})
