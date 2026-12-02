import { beforeEach, describe, expect, it, vi } from "vitest"
import { readFileSync } from "node:fs"
import { createHash } from "node:crypto"

vi.mock("server-only", () => ({}))

import {
  effectiveSurplusRate,
  gridContext,
  gridGuardrails,
  gridParamsFromRows,
  ladder,
  quoteGrid,
  recommendTier,
  resolveCountry,
  roundRateAmount,
  switchFromEffectiveGrid,
  switchThresholdsFor,
  switchVolume,
  type GridParams,
} from "@/lib/pricing/grid"
import { normalizeSurplusMode, quotePricing, type PricingPlanInput } from "@/lib/pricing/quote"
import { compareGrid, lossPoint, marginAt, surplusRateFor, type PlatformPricing } from "@/lib/pricing/margin-simulator"

// Prod lue le 02/12/2026 (SELECT) : seuils de franchise et plafonds de pricing_plans, réglages plateforme.
const P = (code: string, displayName: string, target: "producer" | "cooperative", fee: number, rate: number, thr: number, cap: number): PricingPlanInput => ({
  name: displayName, code, displayName, target, monthly_fee: fee, commission_rate: rate, buyer_service_fee_fixed: 0, buyer_service_fee_rate: 0,
  franchise_threshold: thr, franchise_cap: cap, switch_threshold: null,
})
const PLANS = {
  FREE: P("FREE", "Graine", "producer", 0, 0.09, 133_000, 12_000),
  STARTER: P("STARTER", "Pousse", "producer", 3_000, 0.08, 312_000, 25_000),
  PRO: P("PRO", "Récolte", "producer", 8_000, 0.07, 642_000, 45_000),
  COOP_START: P("COOP_START", "Coopérative", "cooperative", 8_000, 0.07, 500_000, 35_000),
  COOP_PRO: P("COOP_PRO", "Union", "cooperative", 20_000, 0.06, 1_000_000, 60_000),
  COOP_ENTERPRISE: P("COOP_ENTERPRISE", "Fédération", "cooperative", 0, 0.05, 0, 0),
}
// Lignes telles que renvoyées par PostgREST après 089 (numeric en chaîne).
const COUNTRY_ROWS = [{ country_code: "CI", currency_code: "XOF", country_aliases: ["ci", "civ", "côte d'ivoire", "cote d'ivoire", "côte-d'ivoire", "ivory coast"], is_active: true }]
const PAST = "2026-12-01T00:00:00+00:00"
const V = (id: string, version: number, status: string, effective_from: string | null, fee = 250) =>
  ({ id, country_code: "CI", version, label: `v${version}`, status, effective_from, buyer_service_fee_fixed: fee, buyer_service_fee_rate: "0.000000", surplus_floor: "0.050000" })
const VERSION_ROWS = [V("g2", 2, "active", PAST)]
const T = (plan_code: string, target: string, rank: number, monthly_fee: number | null, base_rate: string, franchise_threshold: number | null, surplus_rate: string | null, switch_to_plan_code: string | null, switch_threshold: number | null, quote_only = false) =>
  ({ grid_version_id: "g2", plan_code, target, rank, monthly_fee, base_rate, franchise_threshold, surplus_rate, switch_to_plan_code, switch_threshold, quote_only })
const TIER_ROWS = [
  T("FREE", "producer", 1, 0, "0.090000", 133_000, "0.080000", "STARTER", 300_000),
  T("STARTER", "producer", 2, 3_000, "0.080000", 312_000, "0.070000", "PRO", 500_000),
  T("PRO", "producer", 3, 8_000, "0.070000", 642_000, "0.060000", null, null),
  T("COOP_START", "cooperative", 1, 8_000, "0.070000", 500_000, "0.060000", "COOP_PRO", 1_200_000),
  T("COOP_PRO", "cooperative", 2, 20_000, "0.060000", 1_000_000, "0.050000", null, null),
  T("COOP_ENTERPRISE", "cooperative", 3, null, "0.050000", null, null, null, null, true),
]
const GRID = gridParamsFromRows(COUNTRY_ROWS, VERSION_ROWS, TIER_ROWS, "CI") as GridParams
const LEGACY: PlatformPricing = { buyerServiceFeeFixed: 250, franchiseSurplusRate: 0.02, surplusMode: "legacy", grid: GRID }
const ACTIVE: PlatformPricing = { ...LEGACY, surplusMode: "grid" }
const AGG = { rate: 0.03, fixed: 100, alertBelow: 2000 }
const LEGACY_OPTS = { franchiseSurplusMode: "legacy" as const, franchiseSurplusRate: 0.02, buyerServiceFeeFixed: 250, grid: GRID }
const GRID_OPTS = { ...LEGACY_OPTS, franchiseSurplusMode: "grid" as const }
const ctx = (code: keyof typeof PLANS) => gridContext(GRID, code, "ci")!

describe("grille v2 : paramètres", () => {
  it("seuils de franchise = prod à l'identique (pas de recalcul), Fédération sans seuil", () => {
    for (const [code, plan] of Object.entries(PLANS)) {
      const tier = GRID.tiers.find((t) => t.plan_code === code)!
      expect(tier.franchise_threshold).toBe(plan.franchise_threshold || null)
      expect(tier.base_rate).toBe(plan.commission_rate)
    }
  })
  it("surplus effectif : 8 / 7 / 6 / 6 / 5 %, Fédération au plancher 5 %", () => {
    const eff = GRID.tiers.map((t) => [t.plan_code, effectiveSurplusRate(t, GRID.versions[0])])
    expect(eff).toEqual([["FREE", 0.08], ["STARTER", 0.07], ["PRO", 0.06], ["COOP_START", 0.06], ["COOP_PRO", 0.05], ["COOP_ENTERPRISE", 0.05]])
  })
  it("seuils de bascule = écart d'abonnement ÷ écart de taux : 300 000, 500 000, 1 200 000", () => {
    const by = (c: string) => GRID.tiers.find((t) => t.plan_code === c)!
    expect(switchVolume(by("FREE"), by("STARTER"))).toBe(300_000)
    expect(switchVolume(by("STARTER"), by("PRO"))).toBe(500_000)
    expect(switchVolume(by("COOP_START"), by("COOP_PRO"))).toBe(1_200_000)
    expect(switchVolume(by("COOP_PRO"), by("COOP_ENTERPRISE"))).toBeNull()
    expect(gridGuardrails(GRID, "CI", 2)).toEqual([])
  })
  it("garde-fous : plancher ≤ 4,5 %, bascule fausse, bascule vers Fédération, surplus sous plancher", () => {
    const withVersion = (patch: object) => ({ ...GRID, versions: [{ ...GRID.versions[0], ...patch }] })
    expect(gridGuardrails(withVersion({ surplus_floor: 0.045 }), "CI", 2)).toContain("plancher ≤ 4,5 %")
    expect(gridGuardrails(withVersion({ surplus_floor: 0.055 }), "CI", 2)).toContain("surplus sous le plancher : COOP_PRO")
    expect(gridGuardrails(GRID, "CI", 9)).toEqual(["version absente"])
    const tiers = (fn: (t: GridParams["tiers"][number]) => object) => ({ ...GRID, tiers: GRID.tiers.map((t) => ({ ...t, ...fn(t) })) })
    expect(gridGuardrails(tiers((t) => (t.plan_code === "FREE" ? { switch_threshold: 250_000 } : {})), "CI", 2)).toContain("seuil de bascule ≠ abonnement / écart de taux : FREE")
    expect(gridGuardrails(tiers((t) => (t.plan_code === "COOP_PRO" ? { switch_to_plan_code: "COOP_ENTERPRISE", switch_threshold: 1 } : {})), "CI", 2)).toContain("bascule automatique vers une offre sur devis : COOP_PRO")
  })
  it("pays : valeurs libres de profiles.country (ci, Côte d’Ivoire, vide, inconnu) → CI", () => {
    for (const raw of ["ci", " CI ", "Côte d’Ivoire", "côte d'ivoire", "", null, "SN"]) expect(resolveCountry(raw, GRID)).toBe("CI")
    expect(resolveCountry("SN", { ...GRID, defaultCountry: null })).toBeNull()
    expect(gridContext({ ...GRID, defaultCountry: null }, "FREE", "SN")).toBeNull()
  })
  it("arrondi Postgres (demi supérieur) exact en entiers", () => {
    expect(roundRateAmount(50, 0.07)).toBe(4) // 3,5 → 4
    expect(roundRateAmount(6, 0.08)).toBe(0) // 0,48 → 0
    expect(roundRateAmount(7, 0.08)).toBe(1) // 0,56 → 1
    expect(roundRateAmount(367_000, 0.08)).toBe(29_360)
  })
})

describe("grille v2 : versions et date d'effet (même règle que le SQL)", () => {
  const at = (iso: string) => ({ at: new Date(iso) })
  const params = (versions: ReturnType<typeof V>[]) => gridParamsFromRows(COUNTRY_ROWS, versions, [...TIER_ROWS, ...TIER_ROWS.map((t) => ({ ...t, grid_version_id: "g3" }))], "CI") as GridParams
  it("brouillon sans date : aucune version en vigueur → repli legacy ; simulable par numéro", () => {
    const p = params([V("g2", 2, "draft", null)])
    expect(gridContext(p, "FREE", "ci")).toBeNull()
    expect(quotePricing(PLANS.FREE, 500_000, { ...GRID_OPTS, grid: p }).seller_commission).toBe(12_000)
    expect(gridContext(p, "FREE", "ci", { version: 2 })?.country.grid_label).toBe("v2")
  })
  it("avant la date d'effet : legacy ; à la date et après : v2", () => {
    const p = params([V("g2", 2, "active", "2026-12-03T00:00:00Z")])
    expect(gridContext(p, "FREE", "ci", at("2026-12-02T23:59:59Z"))).toBeNull()
    expect(gridContext(p, "FREE", "ci", at("2026-12-03T00:00:00Z"))?.country.grid_version).toBe(2)
  })
  it("seuils de bascule : avant la date = pricing_plans (250k / 1,2M programmé) ; à la date = grille (300k)", () => {
    const p = params([V("g2", 2, "active", "2026-12-03T00:00:00Z")])
    const catalog = [
      { ...PLANS.FREE, switch_threshold: 250_000 },
      { ...PLANS.STARTER, switch_threshold: 500_000 },
      { ...PLANS.COOP_START, switch_threshold: 1_000_000 },
    ]
    const before = switchThresholdsFor(catalog, p, "ci", at("2026-12-02T23:59:59Z").at)
    expect(before.effective).toMatchObject({ source: "pricing_plans", thresholds: expect.objectContaining({ FREE: 250_000, COOP_START: 1_000_000 }) })
    expect(before.scheduled).toMatchObject({ source: "grid", version: 2, thresholds: expect.objectContaining({ FREE: 300_000, COOP_START: 1_200_000 }) })
    const after = switchThresholdsFor(catalog, p, "ci", at("2026-12-03T00:00:00Z").at)
    expect(after.effective).toMatchObject({ source: "grid", version: 2, thresholds: expect.objectContaining({ FREE: 300_000, COOP_START: 1_200_000 }) })
    expect(after.scheduled).toBeNull()
    const loaded = { code: "FREE", name: "Graine", switch_threshold: 250_000, next_plan_id: "starter-id" }
    expect(switchFromEffectiveGrid(loaded, "grid", p, "ci", at("2026-12-02T23:59:59Z").at)).toEqual({
      switch_threshold: 250_000, nextCode: null, nextId: "starter-id", source: "pricing_plans",
    })
    expect(switchFromEffectiveGrid(loaded, "grid", p, "ci", at("2026-12-03T00:00:00Z").at)).toEqual({
      switch_threshold: 300_000, nextCode: "STARTER", nextId: null, source: "grid",
    })
    expect(switchFromEffectiveGrid(loaded, "legacy", p, "ci", at("2026-12-03T00:00:00Z").at).source).toBe("pricing_plans")
  })
  it("version en vigueur = active la plus récente déjà en effet ; brouillon et retirée ignorées", () => {
    const p = params([V("g2", 2, "active", PAST), V("g3", 3, "active", "2027-01-01T00:00:00Z", 300)])
    expect(gridContext(p, "FREE", "ci", at("2026-12-15T00:00:00Z"))?.country.grid_version).toBe(2)
    expect(gridContext(p, "FREE", "ci", at("2027-01-02T00:00:00Z"))?.country).toMatchObject({ grid_version: 3, buyer_service_fee_fixed: 300 })
    const retired = params([V("g2", 2, "active", PAST), V("g3", 3, "retired", PAST.replace("01T", "02T"), 300)])
    expect(gridContext(retired, "FREE", "ci")?.country.grid_version).toBe(2)
  })
})

describe("grille v2 : devis (mêmes valeurs que le SQL, vérifiées à la main et sur PGlite)", () => {
  it("cas limites : seuil exact, seuil + 1, seuil + quelques F", () => {
    const c = (code: keyof typeof PLANS, p: number) => quoteGrid(ctx(code).tier, ctx(code).country, p).seller_commission
    expect([c("FREE", 133_000), c("FREE", 133_001), c("FREE", 133_007)]).toEqual([11_970, 11_970, 11_971])
    expect([c("STARTER", 312_000), c("STARTER", 312_001), c("STARTER", 312_050)]).toEqual([24_960, 24_960, 24_964])
    expect([c("PRO", 642_000), c("PRO", 642_001), c("PRO", 642_009)]).toEqual([44_940, 44_940, 44_941])
    expect([c("COOP_START", 500_000), c("COOP_START", 500_001), c("COOP_START", 500_025)]).toEqual([35_000, 35_000, 35_002])
    expect([c("COOP_PRO", 1_000_000), c("COOP_PRO", 1_000_001), c("COOP_PRO", 1_000_010)]).toEqual([60_000, 60_000, 60_001])
    expect([c("FREE", 500_000), c("STARTER", 400_000), c("PRO", 700_000), c("COOP_START", 600_000), c("COOP_PRO", 1_500_000)]).toEqual([41_330, 31_120, 48_420, 41_000, 85_000])
  })
  it("Fédération : pas de seuil, 5 % de tout le panier, sur devis", () => {
    const q = quoteGrid(ctx("COOP_ENTERPRISE").tier, ctx("COOP_ENTERPRISE").country, 10_000_000)
    expect(q).toMatchObject({ seller_commission: 500_000, franchise_applied: false, surplus_rate_applied: null, quote_only: true, buyer_service_fee: 250 })
  })
  it("réponse : frais acheteur 250, net, total, pays, devise, seuil, surplus appliqué", () => {
    expect(quotePricing(PLANS.FREE, 500_000, GRID_OPTS)).toMatchObject({
      seller_commission: 41_330, buyer_service_fee: 250, seller_net_amount: 458_670, total_amount: 500_250, franchise_applied: true,
      pricing_mode: "grid", country_code: "CI", currency_code: "XOF", grid_version: 2, grid_label: "v2", franchise_threshold: 133_000, surplus_rate_applied: 0.08, commission_rate_applied: 0.09,
    })
  })
  it("legacy : paramètres présents mais mode legacy → devis identiques à avant (plafonds, surplus coopératives 2 %)", () => {
    for (const plan of Object.values(PLANS)) for (const p of [0, 30_000, 133_001, 500_000, 600_000, 1_000_000, 1_500_000, 2_000_000]) {
      const { grid: _g, ...noGrid } = LEGACY_OPTS
      void _g
      expect(quotePricing(plan, p, LEGACY_OPTS)).toEqual(quotePricing(plan, p, noGrid))
    }
    expect(quotePricing(PLANS.FREE, 500_000, LEGACY_OPTS).seller_commission).toBe(12_000)
    expect(quotePricing(PLANS.COOP_START, 600_000, LEGACY_OPTS).seller_commission).toBe(37_000)
  })
  it("mode grid sans palier pour l'offre (ou sans grille) → repli legacy, comme le SQL", () => {
    const orphan = { ...PLANS.FREE, code: "INCONNU", name: "INCONNU" }
    expect(quotePricing(orphan, 500_000, GRID_OPTS).seller_commission).toBe(12_000)
    expect(quotePricing(PLANS.FREE, 500_000, { ...GRID_OPTS, grid: null }).seller_commission).toBe(12_000)
  })
  it("au seuil et en dessous : commission v2 = legacy pour tous les paliers", () => {
    for (const plan of Object.values(PLANS)) for (const p of [1, 30_000, 100_000, plan.franchise_threshold || 2_000_000]) {
      expect(quotePricing(plan, p, GRID_OPTS).seller_commission).toBe(quotePricing(plan, p, LEGACY_OPTS).seller_commission)
    }
  })
  it("normalizeSurplusMode : 'grid' exact seulement", () => {
    expect(normalizeSurplusMode("grid")).toBe("grid")
    for (const bad of ["GRID", " grid", "grid ", true, 1, null, {}]) expect(normalizeSurplusMode(bad)).toBe("legacy")
  })
})

describe("grille v2 : simulateur", () => {
  // Tableau d'impact (gsac-notes/grille-v2/impact.md) : 1 commande par mois, agrégateur 3 % + 100 F sur le total payé.
  const IMPACT: [keyof typeof PLANS, number, number, number, number][] = [
    ["FREE", 500_000, 12_000, 41_330, 26_472], ["FREE", 1_000_000, 12_000, 81_330, 51_472],
    ["STARTER", 500_000, 25_000, 38_120, 23_262], ["STARTER", 1_000_000, 25_000, 73_120, 43_262],
    ["PRO", 1_000_000, 45_000, 66_420, 36_562], ["COOP_START", 1_000_000, 45_000, 65_000, 35_142],
    ["COOP_PRO", 1_000_000, 60_000, 60_000, 30_142], ["COOP_ENTERPRISE", 1_000_000, 50_000, 50_000, 20_142],
    ["FREE", 30_000, 2_700, 2_700, 1_942], ["COOP_PRO", 100_000, 6_000, 6_000, 3_142],
  ]
  it.each(IMPACT)("%s %d : legacy %d → v2 %d, marge v2 %d", (code, basket, legacy, v2, margin) => {
    const c = compareGrid(PLANS[code], basket, AGG, LEGACY)
    expect([c.current.seller_commission, c.activated.seller_commission, c.activated.gwa_net_margin]).toEqual([legacy, v2, margin])
    expect(marginAt(PLANS[code], basket, AGG, ACTIVE).gwa_net_margin).toBe(margin)
  })
  it("plus aucun point de perte à 3 % + 100 F en v2 (contre Graine > 404 750 F en legacy)", () => {
    expect(lossPoint(PLANS.FREE, AGG, LEGACY)).toBe(404_750)
    for (const plan of Object.values(PLANS)) expect(lossPoint(plan, AGG, ACTIVE)).toBeNull()
    expect(surplusRateFor(PLANS.COOP_PRO, ACTIVE)).toBe(0.05)
    expect(surplusRateFor(PLANS.COOP_ENTERPRISE, ACTIVE)).toBe(0)
  })
  it("recommandation de palier selon les ventes mensuelles ; jamais Fédération", () => {
    const prod = ladder(GRID, "g2", "producer")
    const coop = ladder(GRID, "g2", "cooperative")
    expect([299_999, 300_000, 499_999, 500_000, 5_000_000].map((v) => recommendTier(prod, v)?.plan_code)).toEqual(["FREE", "STARTER", "STARTER", "PRO", "PRO"])
    expect([1_199_999, 1_200_000, 100_000_000].map((v) => recommendTier(coop, v)?.plan_code)).toEqual(["COOP_START", "COOP_PRO", "COOP_PRO"])
  })
})

// ---- Fédération : aucune souscription en libre-service (API) quand la grille v2 est active ----------------
const db = {
  mode: "grid" as string,
  writes: [] as { table: string; op: string; payload?: unknown }[],
  profile: { subscription_tier: "starter", user_type: "cooperative", full_name: "X", phone: "P", country: "ci" } as Record<string, unknown>,
}
function table(name: string) {
  const b: Record<string, unknown> = {}
  const chain = () => b
  for (const m of ["select", "eq", "in", "or", "order", "limit", "gte", "ilike"]) b[m] = chain
  b.update = (payload: unknown) => { db.writes.push({ table: name, op: "update", payload }); return b }
  b.insert = (payload: unknown) => { db.writes.push({ table: name, op: "insert", payload }); return b }
  const data = () => {
    if (name === "pricing_country_settings") return COUNTRY_ROWS
    if (name === "pricing_grid_versions") return VERSION_ROWS
    if (name === "pricing_grid_tiers") return TIER_ROWS
    return []
  }
  const single = () => {
    if (name === "platform_settings") return { data: { key: "k", value: db.mode === "pricing_default_country" ? "CI" : db.mode } }
    if (name === "profiles") return { data: db.profile }
    if (name === "pricing_plans") return { data: { id: "plan-1", monthly_fee: 20_000 } }
    if (name === "subscription_requests") return { data: { id: "r1", requested_tier: "pro", status: "pending" } }
    return { data: null }
  }
  b.maybeSingle = async () => ({ ...single(), error: null })
  b.single = async () => ({ ...single(), error: null })
  b.then = (resolve: (v: unknown) => unknown) => Promise.resolve({ data: data(), error: null }).then(resolve)
  return b
}
const admin = { from: table }
const gate = { isAdmin: true, user: { id: "admin-1" } as { id: string } | null }
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => admin }))
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: "u1" } } }) }, from: table }),
}))
vi.mock("@/lib/security/csrf", () => ({ assertSameOrigin: () => null }))
vi.mock("@/lib/security/rate-limiter", () => ({ checkRateLimit: async () => ({ success: true }) }))
vi.mock("@/lib/auth/require-admin", () => ({
  requireAdminSection: async () =>
    gate.isAdmin
      ? { isAdmin: true, user: gate.user, admin, role: { role: "admin", is_active: true }, error: null }
      : { isAdmin: false, user: gate.user, error: "Accès admin refusé" },
}))
const post = (body: unknown) => ({ json: async () => body, headers: new Headers() }) as never

describe("Fédération sur devis : API", () => {
  beforeEach(() => {
    db.mode = "grid"
    db.writes.length = 0
    db.profile = { subscription_tier: "starter", user_type: "cooperative", full_name: "X", phone: "P", country: "ci" }
    gate.isAdmin = true
    gate.user = { id: "admin-1" }
  })
  it("grille active : demande Fédération refusée (403 QUOTE_ONLY), aucune écriture, demande en cours non annulée", async () => {
    const { POST } = await import("@/app/api/subscriptions/request/route")
    const res = await POST(post({ tier: "enterprise" }))
    expect(res.status).toBe(403)
    expect((await res.json()).code).toBe("QUOTE_ONLY")
    expect(db.writes).toEqual([])
  })
  it("grille active : Union reste demandable en libre-service", async () => {
    const { POST } = await import("@/app/api/subscriptions/request/route")
    const res = await POST(post({ tier: "pro" }))
    expect(res.status).toBe(200)
    expect(db.writes.some((w) => w.table === "subscription_requests" && w.op === "insert")).toBe(true)
  })
  it("legacy (avant activation) : comportement actuel inchangé, la demande Fédération est enregistrée", async () => {
    db.mode = "legacy"
    const { POST } = await import("@/app/api/subscriptions/request/route")
    expect((await POST(post({ tier: "enterprise" }))).status).toBe(200)
  })
  it("GET expose les paliers sur devis à l'UI (grid : enterprise ; legacy : aucun)", async () => {
    const { GET } = await import("@/app/api/subscriptions/request/route")
    expect((await (await GET()).json()).quote_only_tiers).toEqual(["enterprise"])
    db.mode = "legacy"
    expect((await (await GET()).json()).quote_only_tiers).toEqual([])
  })
  it("attribution : refusée sans admin actif (401/403), possible par un admin actif et journalisée quote_only", async () => {
    const { POST } = await import("@/app/api/subscriptions/activate/route")
    gate.isAdmin = false
    expect((await POST(post({ user_id: "u2", tier: "enterprise" }))).status).toBe(403)
    gate.user = null
    expect((await POST(post({ user_id: "u2", tier: "enterprise" }))).status).toBe(401)
    expect(db.writes).toEqual([])
    gate.isAdmin = true
    gate.user = { id: "admin-1" }
    const res = await POST(post({ user_id: "u2", tier: "enterprise" }))
    expect(res.status).toBe(200)
    const audit = db.writes.find((w) => w.table === "audit_logs") as { payload: { metadata: { quote_only: boolean } } }
    expect(audit.payload.metadata.quote_only).toBe(true)
  })
})

describe("Fédération sur devis : UI /abonnement", () => {
  const page = readFileSync("app/abonnement/page.tsx", "utf8")
  it("bouton « Passer à » masqué pour un palier sur devis, remplacé par « Demander un devis » sans appel API", () => {
    expect(page).toContain("quote_only_tiers")
    expect(page).toMatch(/!quoteOnlyTiers\.includes\(tierKey\) && \(\s*<Button/)
    expect(page).toContain("Demander un devis")
    expect(page).toMatch(/requestPlan = async[\s\S]{0,200}quoteOnlyTiers\.includes\(plan\.tier\)\) return/)
  })
})

// ---- Fichiers SQL 089 ----------------------------------------------------------------------------------------
const read = (p: string) => readFileSync(p, "utf8")
const sha = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex")
describe("089 : fichiers", () => {
  const up = read("scripts/schema/089_pricing_grid_v2.sql")
  const down = read("scripts/schema/089_pricing_grid_v2.rollback.sql")
  const act = read("scripts/schema/activation/089_activation_grid.sql")
  const rb = read("scripts/schema/activation/089_activation_grid.rollback.sql")
  it("additive, plancher CHECK > 0,045, aucun GRANT à anon ou authenticated, mode laissé legacy", () => {
    expect(up).toContain("CHECK (surplus_floor > 0.045 AND surplus_floor < 1)")
    expect(up).not.toMatch(/GRANT[^;]*TO[^;]*\b(anon|authenticated|PUBLIC)\b/i)
    expect(up).not.toMatch(/\b(DROP TABLE|ALTER TABLE public\.(profiles|pricing_plans|orders|platform_settings))\b/)
    expect(up).not.toMatch(/UPDATE public\.platform_settings/)
    expect(up).not.toMatch(/UPDATE public\.pricing_plans/)
    expect(up).toContain("IF v_mode = 'grid' THEN")
    expect(up).toContain("ENABLE ROW LEVEL SECURITY")
    expect(up).toContain("CONSTRAINT pricing_grid_versions_country_version_key UNIQUE (country_code, version)")
    expect(up).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS pricing_grid_versions_one_active_per_date\s+ON public\.pricing_grid_versions \(country_code, effective_from\) WHERE status = 'active'/)
    expect(up).toContain("status = 'active' AND effective_from <= now()")
    expect(up).toMatch(/SELECT 'CI', 2, 'v2', 'draft', NULL/)
    expect(up).toMatch(/INSERT INTO public\.pricing_grid_tiers[\s\S]*NULLIF\(p\.franchise_threshold, 0\)/) // seuils copiés de la prod
  })
  it("rollback 089 : définition 088 exacte, refusé en mode grid, journal conservé", () => {
    const f088 = read("scripts/schema/088_franchise_surplus_mode.sql").match(/CREATE OR REPLACE FUNCTION public\.gwa_quote_pricing[\s\S]*?\n\$\$;/)![0]
    expect(down).toContain(f088)
    expect(down).toContain("ba6dfdc7b3fdf88a62183cc2636e17d9")
    expect(down).not.toMatch(/DROP TABLE[^;]*pricing_param_audit/)
  })
  it("activation : version CI v2 datée, pricing_plans dérivé de la grille, mode grid ; rollback restaure les seuils prod", () => {
    expect(act.match(/^UPDATE /gm)).toHaveLength(3)
    expect(act).toMatch(/UPDATE public\.pricing_grid_versions\s+SET status = 'active', effective_from = COALESCE\(NULLIF\(current_setting\('gwa\.grid_effective_from', TRUE\), ''\)::timestamptz, now\(\)\)[^;]*version = 2 AND status = 'draft'/)
    expect(act).toMatch(/UPDATE public\.pricing_plans p[\s\S]*g\.effective_from <= now\(\)[\s\S]*t\.switch_threshold = 300000[\s\S]*t\.switch_threshold = 1200000/)
    expect(act).toContain("pricing_plans.switch_threshold modifié avant la date")
    expect(rb.match(/^UPDATE /gm)).toHaveLength(3)
    expect(rb).toMatch(/SET switch_threshold = 250000[\s\S]*code = 'FREE' AND switch_threshold = 300000/)
    expect(rb).toMatch(/SET switch_threshold = 1000000[\s\S]*code = 'COOP_START' AND switch_threshold = 1200000/)
    expect(act).toMatch(/SET value = '"grid"'::jsonb[^;]*key = 'franchise_surplus_mode' AND value = '"legacy"'::jsonb/)
    expect(rb).toMatch(/SET value = '"legacy"'::jsonb[^;]*key = 'franchise_surplus_mode' AND value = '"grid"'::jsonb/)
    for (const s of [act, rb, down]) expect(s).toMatch(/BEGIN;[\s\S]*COMMIT;/)
    expect(act).toContain("gwa_pricing_grid_check('CI', 2)")
  })
  it("sha256 publiés = sha256 des fichiers", () => {
    const listed = read("scripts/schema/089_sha256.txt").trim().split("\n").map((l) => l.split(/\s+/))
    expect(listed).toHaveLength(4)
    for (const [hash, path] of listed) expect(sha(path)).toBe(hash)
  })
})
