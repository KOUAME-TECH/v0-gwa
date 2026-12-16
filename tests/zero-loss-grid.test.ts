import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { gridParamsFromRows, type GridParams } from "@/lib/pricing/grid"
import { quotePricing, type PricingPlanInput } from "@/lib/pricing/quote"
import { marginAt, platformPricingFromRows } from "@/lib/pricing/margin-simulator"
import { evaluateZeroLoss, minCommissionForZeroLoss, payinFee, zeroLossFeesValid } from "@/lib/pricing/zero-loss"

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
const LEGACY_OPTS = { franchiseSurplusMode: "legacy" as const, franchiseSurplusRate: 0.02, buyerServiceFeeFixed: 250, grid: GRID }
const GRID_OPTS = { ...LEGACY_OPTS, franchiseSurplusMode: "grid" as const }
const PRICES = [0, 1, 499, 30000, 100000, 132999, 133000, 133001, 133007, 133013, 250000, 311999, 312000, 312001, 312050, 400000, 499999, 500000, 500001, 500025, 500050, 641999, 642000, 642001, 642009, 700000, 999999, 1000000, 1000001, 1000010, 1500000, 2000000, 2514250, 4014251, 10000000]


type Row = { scen: string; plan: string; code: keyof typeof PLANS; panier: number; comm: number; buyer: number; payin: number; payout: number; margin: number }
// CSV de référence de la directive du 03/12 (zero-perte-25.csv), copié tel quel.
const ROWS: Row[] = readFileSync(join(__dirname, "fixtures", "zero-perte-25.csv"), "utf8")
  .trim().split(/\r?\n/).slice(1).map((l) => {
    const c = l.split(",")
    return { scen: c[0], plan: c[1], code: c[2] as Row["code"], panier: +c[3], comm: +c[5], buyer: +c[6], payin: +c[7], payout: +c[8], margin: +c[10] }
  })
const S3 = ROWS.filter((r) => r.scen.startsWith("S3"))
const S6 = ROWS.filter((r) => r.scen.startsWith("S6"))
// Frais lus de la « configuration » du scénario, pas du code testé.
const FEES = (r: Row) => ({ aggregatorRate: r.scen.startsWith("S3") ? 0.03 : 0.06, aggregatorFixed: 100, payoutFeeCost: r.payout })

describe("zero-perte-25.csv : le moteur reproduit les chiffres du fichier", () => {
  it("le CSV contient 55 lignes S3 et 55 lignes S6", () => {
    expect(S3).toHaveLength(55)
    expect(S6).toHaveLength(55)
  })
  it.each(ROWS.map((r, i) => [i, r] as const))("ligne %i : commission, frais acheteur, pay-in et marge identiques", (_i, r) => {
    const q = quotePricing(PLANS[r.code], r.panier, GRID_OPTS)
    expect(q.seller_commission, `${r.scen} ${r.code} ${r.panier}`).toBe(r.comm)
    expect(q.buyer_service_fee).toBe(r.buyer)
    expect(payinFee(r.panier, r.buyer, FEES(r))).toBe(r.payin)
    expect(r.comm + r.buyer - r.payin - r.payout).toBe(r.margin)
  })
})

describe("garde-fou zéro perte activé, frais du scénario", () => {
  it("S3 (3 % + 100 F, réglage prod) : aucune marge négative, aucun ajustement", () => {
    expect(S3.filter((r) => r.margin < 0)).toHaveLength(0)
    for (const r of S3) {
      const q = quotePricing(PLANS[r.code], r.panier, { ...GRID_OPTS, zeroLoss: { enabled: true, ...FEES(r) } })
      expect(q.zero_loss_adjustment?.applied, `${r.code} ${r.panier}`).toBe(false)
      expect(q.seller_commission).toBe(r.comm)
      expect(q.zero_loss_adjustment?.margin_after).toBe(r.margin)
    }
  })
  it("S6 (6 % + 100 F) : seules Union et Fédération passent en négatif, elles sont relevées au minimum (marge 0)", () => {
    const neg = S6.filter((r) => r.margin < 0)
    expect([...new Set(neg.map((r) => r.code))].sort()).toEqual(["COOP_ENTERPRISE", "COOP_PRO"])
    for (const r of S6) {
      const q = quotePricing(PLANS[r.code], r.panier, { ...GRID_OPTS, zeroLoss: { enabled: true, ...FEES(r) } })
      const adj = q.zero_loss_adjustment!
      if (r.margin < 0) {
        expect(adj.applied, `${r.code} ${r.panier}`).toBe(true)
        expect(adj.margin_before).toBe(r.margin)
        expect(adj.margin_after).toBe(0)
        expect(adj.raised_by).toBe(-r.margin)
        expect(q.seller_commission).toBe(r.comm - r.margin)
        expect(q.seller_net_amount).toBe(q.product_price - q.seller_commission)
        expect(q.total_amount).toBe(r.panier + r.buyer)
      } else {
        expect(adj.applied).toBe(false)
        expect(q.seller_commission).toBe(r.comm)
      }
    }
  })
  it("le relèvement est le minimum : un franc de moins redonne une marge négative", () => {
    for (const r of S6.filter((x) => x.margin < 0)) {
      const min = minCommissionForZeroLoss(r.panier, r.buyer, FEES(r))
      expect(min + r.buyer - r.payin - r.payout).toBe(0)
      expect(min - 1 + r.buyer - r.payin - r.payout).toBe(-1)
    }
  })
  it("fonctionne aussi en modes legacy et commission_minus_1pt (point unique de commission)", () => {
    const fees = { enabled: true, aggregatorRate: 0.06, aggregatorFixed: 100, payoutFeeCost: 300 }
    for (const opts of [LEGACY_OPTS, { ...LEGACY_OPTS, franchiseSurplusMode: "commission_minus_1pt" as const }, GRID_OPTS]) {
      for (const plan of Object.values(PLANS)) for (const price of PRICES) {
        const base = quotePricing(plan, price, opts)
        const q = quotePricing(plan, price, { ...opts, zeroLoss: fees })
        const margin = q.seller_commission + q.buyer_service_fee - payinFee(q.product_price, q.buyer_service_fee, fees) - 300
        const adj = q.zero_loss_adjustment!
        // Irréalisable (minimum > prix) : signalé, commission non relevée, jamais de net vendeur négatif.
        expect(adj.infeasible).toBe(adj.min_commission > q.product_price)
        if (adj.infeasible) {
          expect(q.seller_commission).toBe(base.seller_commission)
          expect(q.seller_net_amount).toBeGreaterThanOrEqual(0)
          continue
        }
        expect(margin).toBeGreaterThanOrEqual(0)
        expect(q.seller_commission).toBeGreaterThanOrEqual(base.seller_commission)
        expect(q.zero_loss_adjustment?.applied === (q.seller_commission > base.seller_commission)).toBe(true)
      }
    }
  })
})

describe("éteint par défaut : aucun prix changé", () => {
  const PRICES_ALL = PRICES
  const modes = [LEGACY_OPTS, { ...LEGACY_OPTS, franchiseSurplusMode: "commission_minus_1pt" as const }, GRID_OPTS]
  it("sans option, avec enabled:false ou avec frais invalides : devis identiques à l'octet, pas de champ zero_loss_adjustment", () => {
    let n = 0
    for (const opts of modes) for (const plan of Object.values(PLANS)) for (const price of PRICES_ALL) {
      const ref = JSON.stringify(quotePricing(plan, price, opts))
      const off = { enabled: false, aggregatorRate: 0.06, aggregatorFixed: 100, payoutFeeCost: 300 }
      expect(JSON.stringify(quotePricing(plan, price, { ...opts, zeroLoss: off }))).toBe(ref)
      expect(JSON.stringify(quotePricing(plan, price, { ...opts, zeroLoss: null }))).toBe(ref)
      expect(JSON.stringify(quotePricing(plan, price, { ...opts, zeroLoss: { ...off, enabled: true, aggregatorRate: Number.NaN } }))).toBe(ref)
      expect(ref).not.toContain("zero_loss_adjustment")
      n++
    }
    expect(n).toBe(3 * 6 * PRICES_ALL.length)
  })
  it("zeroLossFeesValid refuse l'absence de configuration", () => {
    expect(zeroLossFeesValid(null)).toBe(false)
    expect(zeroLossFeesValid({ enabled: true, aggregatorRate: -1, aggregatorFixed: 0, payoutFeeCost: 0 })).toBe(false)
  })
  it("aucune valeur de frais n'est codée dans lib/pricing/zero-loss.ts", () => {
    const src = readFileSync(join(__dirname, "..", "lib", "pricing", "zero-loss.ts"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "")
    expect(src).not.toMatch(/\b(300|0\.03|0\.06)\b/)
  })
})

describe("simulateur admin", () => {
  const AGG = { rate: 0.06, fixed: 100, alertBelow: 2000 }
  const platform = { buyerServiceFeeFixed: 250, franchiseSurplusRate: 0.02, surplusMode: "grid" as const, grid: GRID }
  it("expose zero_loss_adjustment quand la simulation est activée, rien sinon", () => {
    const off = marginAt(PLANS.COOP_PRO, 100_000, AGG, platform)
    expect("zero_loss_adjustment" in off).toBe(false)
    const on = marginAt(PLANS.COOP_PRO, 100_000, AGG, { ...platform, zeroLoss: { enabled: true, aggregatorRate: 0.06, aggregatorFixed: 100, payoutFeeCost: 300 } })
    expect(on.zero_loss_adjustment).toMatchObject({ applied: true, commission_before: 6000, commission_after: 6165, raised_by: 165, margin_before: -165, margin_after: 0 })
  })
  it("platformPricingFromRows lit payout_fee_cost (lecture seule) sans activer le garde-fou", () => {
    const p = platformPricingFromRows([{ key: "payout_fee_cost", value: 300 }])
    expect(p.payoutFeeCost).toBe(300)
    expect(p.zeroLoss ?? null).toBeNull()
  })
  it("evaluateZeroLoss : marge déjà positive inchangée", () => {
    expect(evaluateZeroLoss({ price: 30_000, commission: 2_700, buyerFee: 250 }, { aggregatorRate: 0.03, aggregatorFixed: 100, payoutFeeCost: 300 }))
      .toMatchObject({ applied: false, margin_before: 1_642, margin_after: 1_642, raised_by: 0 })
  })
})

describe("385 devis de référence (calc/zero-perte-legacy-385) : devis irréalisables", () => {
  // 6 offres + 5 vendeurs de la grille 089 (s1→Graine, s2→Coopérative, s3→Récolte, s4→Union, s5→Fédération).
  const SLOTS = [PLANS.FREE, PLANS.STARTER, PLANS.PRO, PLANS.COOP_START, PLANS.COOP_PRO, PLANS.COOP_ENTERPRISE,
    PLANS.FREE, PLANS.COOP_START, PLANS.PRO, PLANS.COOP_PRO, PLANS.COOP_ENTERPRISE]
  const PROD_FEES = { enabled: true, aggregatorRate: 0.03, aggregatorFixed: 100, payoutFeeCost: 300 }

  it("prod (3 % + 100 F, payout 300 F) : 22 devis sur 385 irréalisables (paniers 0 F et 1 F), jamais de net vendeur négatif", () => {
    const flagged: string[] = []
    let total = 0
    for (const plan of SLOTS) for (const price of PRICES) {
      total++
      const q = quotePricing(plan, price, { ...LEGACY_OPTS, zeroLoss: PROD_FEES })
      expect(q.seller_net_amount).toBeGreaterThanOrEqual(0)
      if (q.zero_loss_adjustment?.infeasible) flagged.push(`${plan.code}@${price}`)
    }
    expect(total).toBe(385)
    expect(flagged).toHaveLength(22)
    expect(new Set(flagged.map((f) => f.split("@")[1]))).toEqual(new Set(["0", "1"]))
  })

  it("payout dans le quota (0 F) : aucun devis irréalisable", () => {
    let n = 0
    for (const plan of SLOTS) for (const price of PRICES) {
      if (quotePricing(plan, price, { ...LEGACY_OPTS, zeroLoss: { ...PROD_FEES, payoutFeeCost: 0 } }).zero_loss_adjustment?.infeasible) n++
    }
    expect(n).toBe(0)
  })
})
