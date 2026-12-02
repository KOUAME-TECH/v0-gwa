import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { describe, expect, it, vi, beforeEach } from "vitest"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { MarginSimulatorTables } from "@/components/admin/margin-simulator-tables"
import {
  PRICING_SEED,
  derivedSurplusAmount,
  derivedSurplusRate,
  quotePricing,
  roundFcfa,
  seedPlan,
  simulateMargin,
  type PricingPlanInput,
  type QuoteOptions,
} from "@/lib/pricing/quote"
import { calculateOrderTotals } from "@/lib/features/payments/calculate-order"
import {
  amortizedMargin,
  compareActivation,
  evaluateOrderMargins,
  lossPoint,
  marginAt,
  orderMargin,
  parseSettingNumber,
  platformPricingFromRows,
  surplusRateFor,
  type AggregatorSettings,
  type PlatformPricing,
} from "@/lib/pricing/margin-simulator"

// Valeurs prod relevées en lecture seule le 02/12/2026 (platform_settings, pricing_settings).
const PROD_PLATFORM: PlatformPricing = {
  buyerServiceFeeFixed: 250,
  franchiseSurplusRate: 0.02,
  surplusMode: "legacy",
}
const ACTIVE: PlatformPricing = { ...PROD_PLATFORM, surplusMode: "commission_minus_1pt" }
const PROD_AGG: AggregatorSettings = { rate: 0.03, fixed: 100, alertBelow: 2000 }
// La grille prod a des frais acheteur de plan à 0 ; le réglage plateforme (250) passe devant.
const PROD_PLANS: Record<string, PricingPlanInput> = Object.fromEntries(
  PRICING_SEED.map((p) => [p.name, { ...p, buyer_service_fee_fixed: 0 }]),
)
const ACTIVE_OPTS: QuoteOptions = { franchiseSurplusMode: "commission_minus_1pt", franchiseSurplusRate: 0.02 }

/** Copie figée de quotePricing AVANT cette PR (main 0bd3145), pour comparer à l'octet près. */
function legacyQuotePricing(
  plan: PricingPlanInput,
  productPrice: number,
  options?: { franchiseSurplusRate?: number | null },
) {
  const price = roundFcfa(Math.max(0, productPrice))
  const rate = Number(plan.commission_rate) || 0
  const threshold = Number(plan.franchise_threshold) || 0
  const cap = Number(plan.franchise_cap) || 0
  const franchiseApplied = threshold > 0 && cap > 0 && price > threshold
  const surplusRate =
    plan.target === "cooperative" ? Math.max(0, Number(options?.franchiseSurplusRate) || 0) : 0
  const sellerCommission = franchiseApplied
    ? roundFcfa(cap) + roundFcfa((price - threshold) * surplusRate)
    : roundFcfa(price * rate)
  const buyerFee = roundFcfa(
    (Number(plan.buyer_service_fee_fixed) || 0) + price * (Number(plan.buyer_service_fee_rate) || 0),
  )
  return {
    product_price: price,
    commission_rate_applied: rate,
    seller_commission: sellerCommission,
    franchise_applied: franchiseApplied,
    buyer_service_fee: buyerFee,
    seller_net_amount: price - sellerCommission,
    total_amount: price + buyerFee,
  }
}

const PRICES = [
  0, 1, 499, 30_000, 100_000, 132_999, 133_000, 133_001, 133_007, 250_000, 311_999, 312_000, 312_001, 312_050, 400_000,
  499_999, 500_000, 500_001, 500_050, 641_999, 642_000, 642_001, 999_999, 1_000_000, 1_000_001, 1_000_010, 1_504_751,
  2_000_000, 2_514_250, 4_014_251, 10_000_000,
]

describe("mode legacy (livré par défaut) : devis identiques à l'octet près", () => {
  it.each([
    ["aucune option", undefined],
    ["mode absent", { franchiseSurplusRate: 0.02 }],
    ["mode null", { franchiseSurplusRate: 0.02, franchiseSurplusMode: null }],
    ["mode legacy", { franchiseSurplusRate: 0.02, franchiseSurplusMode: "legacy" as const }],
    ["mode inconnu", { franchiseSurplusRate: 0.02, franchiseSurplusMode: "COMMISSION_MINUS_1PT" as never }],
    ["coop 0", { franchiseSurplusRate: 0, franchiseSurplusMode: "legacy" as const }],
  ])("%s", (_label, opts) => {
    for (const plan of PRICING_SEED) {
      for (const price of PRICES) {
        const before = JSON.stringify(legacyQuotePricing(plan, price, opts))
        expect(JSON.stringify(quotePricing(plan, price, opts))).toBe(before)
      }
    }
  })

  it("calculateOrderTotals : mode absent ou legacy = totaux inchangés", () => {
    for (const plan of ["FREE", "STARTER", "PRO", "COOP_START", "COOP_PRO", "COOP_ENTERPRISE"]) {
      const seed = seedPlan(plan)
      for (const [unit, qty] of [[100_000, 1], [250_000, 3], [700_000, 2], [1_300_000, 2]]) {
        const base = { buyer_service_fee_fixed: 250, franchise_surplus_rate: 0.02 }
        expect(JSON.stringify(calculateOrderTotals(unit, qty, seed, { ...base, franchise_surplus_mode: "legacy" }))).toBe(
          JSON.stringify(calculateOrderTotals(unit, qty, seed, base)),
        )
      }
    }
  })

  it("le simulateur actuel (3 args) est inchangé", () => {
    const agg = { rate: 0.03, fixed: 50, alertBelow: 2000 }
    expect(simulateMargin(seedPlan("FREE"), 30_000, agg).gwa_net_margin).toBe(1_992)
  })

  it("legacy : le taux coopérative 0,02 s'applique toujours, les producteurs restent à 0", () => {
    expect(quotePricing(seedPlan("COOP_START"), 600_000, { franchiseSurplusRate: 0.02 }).seller_commission).toBe(37_000)
    expect(quotePricing(seedPlan("FREE"), 500_000, { franchiseSurplusRate: 0.5 }).seller_commission).toBe(12_000)
  })
})

describe("mode commission_minus_1pt : surplus = commission du palier − 1 point", () => {
  it("taux dérivés par palier (valeurs prod)", () => {
    expect(derivedSurplusRate(0.09)).toBe(0.08)
    expect(derivedSurplusRate(0.08)).toBe(0.07)
    expect(derivedSurplusRate(0.07)).toBe(0.06)
    expect(derivedSurplusRate(0.06)).toBe(0.05)
    expect(derivedSurplusRate(0.05)).toBe(0.04)
    expect(derivedSurplusRate(0.01)).toBe(0)
    expect(derivedSurplusRate(0.005)).toBe(0)
    expect(derivedSurplusRate(0)).toBe(0)
    expect(derivedSurplusRate(0.0101)).toBe(0.0001)
  })
  it("par palier : plafond + (commission − 1 pt) × dépassement", () => {
    const q = (name: string, price: number) => quotePricing(PROD_PLANS[name], price, ACTIVE_OPTS).seller_commission
    expect(q("FREE", 500_000)).toBe(12_000 + 29_360)
    expect(q("STARTER", 400_000)).toBe(25_000 + 6_160)
    expect(q("PRO", 700_000)).toBe(45_000 + 3_480)
    expect(q("COOP_START", 600_000)).toBe(35_000 + 6_000)
    expect(q("COOP_PRO", 1_500_000)).toBe(60_000 + 25_000)
    // 6 % de commission → surplus 5 % (exemple de la règle)
    expect(q("COOP_PRO", 2_000_000)).toBe(60_000 + 50_000)
  })
  it("autour du seuil : rien au seuil, plafond seul juste au-dessus quand l'arrondi donne 0", () => {
    const q = (name: string, price: number) => quotePricing(PROD_PLANS[name], price, ACTIVE_OPTS).seller_commission
    expect(q("FREE", 133_000)).toBe(11_970) // au seuil : commission au taux, pas de franchise
    expect(q("FREE", 133_001)).toBe(12_000) // 1 F x 8 % = 0,08 → 0
    expect(q("FREE", 133_006)).toBe(12_000) // 0,48 → 0
    expect(q("FREE", 133_007)).toBe(12_001) // 0,56 → 1
    expect(q("FREE", 100_000)).toBe(9_000)
    expect(q("STARTER", 312_000)).toBe(24_960)
    expect(q("COOP_START", 500_000)).toBe(35_000)
    expect(q("COOP_START", 500_001)).toBe(35_000)
  })
  it("arrondi FCFA demi supérieur, comme ROUND(numeric) Postgres", () => {
    expect(quotePricing(PROD_PLANS.STARTER, 312_050, ACTIVE_OPTS).seller_commission).toBe(25_004) // 50 x 7 % = 3,5 → 4
    expect(quotePricing(PROD_PLANS.STARTER, 312_007, ACTIVE_OPTS).seller_commission).toBe(25_000) // 0,49 → 0
    expect(quotePricing(PROD_PLANS.COOP_START, 500_025, ACTIVE_OPTS).seller_commission).toBe(35_002) // 25 x 6 % = 1,5 → 2
    expect(quotePricing(PROD_PLANS.COOP_PRO, 1_000_010, ACTIVE_OPTS).seller_commission).toBe(60_001) // 10 x 5 % = 0,5 → 1
    expect(derivedSurplusAmount(10, 0.06)).toBe(1) // 0,5
    expect(derivedSurplusAmount(9, 0.06)).toBe(0) // 0,45
    expect(derivedSurplusAmount(1_000_000_000, 0.09)).toBe(80_000_000)
  })
  it("commission ≤ 1 point : surplus 0 (plancher)", () => {
    for (const commission of [0.01, 0.005, 0.0001]) {
      const plan: PricingPlanInput = { ...PROD_PLANS.FREE, commission_rate: commission }
      expect(quotePricing(plan, 5_000_000, ACTIVE_OPTS).seller_commission).toBe(12_000)
    }
    const barely: PricingPlanInput = { ...PROD_PLANS.FREE, commission_rate: 0.0101 }
    expect(quotePricing(barely, 1_133_000, ACTIVE_OPTS).seller_commission).toBe(12_000 + 100)
  })
  it("producteurs ET coopératives suivent la même règle ; franchise_surplus_rate est ignoré", () => {
    const withOther = { franchiseSurplusMode: "commission_minus_1pt" as const, franchiseSurplusRate: 0.5 }
    expect(quotePricing(PROD_PLANS.COOP_START, 600_000, withOther).seller_commission).toBe(41_000)
    expect(quotePricing(PROD_PLANS.COOP_START, 600_000, { franchiseSurplusMode: "commission_minus_1pt" }).seller_commission).toBe(41_000)
    expect(quotePricing(PROD_PLANS.FREE, 500_000, withOther).seller_commission).toBe(41_360)
  })
  it("Fédération : sans franchise, aucun surplus, prix identique pour tous les prix", () => {
    const plan = PROD_PLANS.COOP_ENTERPRISE
    for (const price of PRICES) {
      expect(JSON.stringify(quotePricing(plan, price, ACTIVE_OPTS))).toBe(JSON.stringify(quotePricing(plan, price)))
      expect(quotePricing(plan, price, ACTIVE_OPTS).franchise_applied).toBe(false)
    }
    expect(quotePricing(plan, 2_000_000, ACTIVE_OPTS).seller_commission).toBe(100_000)
    expect(surplusRateFor(plan, ACTIVE)).toBe(0)
  })
  it("sous le seuil et au seuil, tous les paliers sont identiques au mode legacy", () => {
    for (const plan of PRICING_SEED) {
      for (const price of PRICES.filter((p) => p <= plan.franchise_threshold || plan.franchise_threshold === 0)) {
        expect(JSON.stringify(quotePricing(plan, price, ACTIVE_OPTS))).toBe(
          JSON.stringify(quotePricing(plan, price, { franchiseSurplusRate: 0.02 })),
        )
      }
    }
  })
  it("calculateOrderTotals lit le mode", () => {
    const t = calculateOrderTotals(250_000, 2, seedPlan("FREE"), {
      buyer_service_fee_fixed: 250,
      franchise_surplus_mode: "commission_minus_1pt",
    })
    expect(t.commission).toBe(41_360)
    expect(t.buyerFee).toBe(250)
    expect(t.totalPaid).toBe(500_250)
    expect(t.sellerNet).toBe(500_000 - 41_360)
  })
  it("les frais acheteur de platform_settings passent devant ceux du plan (COALESCE SQL)", () => {
    const plan = { ...seedPlan("FREE"), buyer_service_fee_fixed: 0 }
    expect(quotePricing(plan, 100_000).buyer_service_fee).toBe(0)
    expect(quotePricing(plan, 100_000, { buyerServiceFeeFixed: 250 }).buyer_service_fee).toBe(250)
    expect(quotePricing({ ...plan, buyer_service_fee_fixed: 80 }, 100_000, { buyerServiceFeeFixed: null }).buyer_service_fee).toBe(80)
  })
})

describe("lecture des réglages plateforme", () => {
  it("accepte nombre et chaîne décimale, ignore le reste ; seul le mode exact active la règle", () => {
    expect(parseSettingNumber(0.02)).toBe(0.02)
    expect(parseSettingNumber("0.045")).toBe(0.045)
    expect(parseSettingNumber("-1")).toBeNull()
    expect(parseSettingNumber({})).toBeNull()
    expect(platformPricingFromRows(undefined)).toEqual({ buyerServiceFeeFixed: null, franchiseSurplusRate: 0, surplusMode: "legacy" })
    expect(
      platformPricingFromRows([
        { key: "buyer_service_fee_fixed", value: 250 },
        { key: "franchise_surplus_rate", value: 0.02 },
        { key: "franchise_surplus_mode", value: "commission_minus_1pt" },
      ]),
    ).toEqual({ buyerServiceFeeFixed: 250, franchiseSurplusRate: 0.02, surplusMode: "commission_minus_1pt" })
    for (const bad of [true, 1, null, "Commission_minus_1pt", " commission_minus_1pt", {}]) {
      expect(platformPricingFromRows([{ key: "franchise_surplus_mode", value: bad }]).surplusMode).toBe("legacy")
    }
  })
})

describe("simulateur fidèle à la prod", () => {
  it("Graine 500 000 F : agrégateur sur le total payé (500 250), marge −2 858 F", () => {
    const m = marginAt(PROD_PLANS.FREE, 500_000, PROD_AGG, PROD_PLATFORM)
    expect(m.buyer_service_fee).toBe(250)
    expect(m.total_amount).toBe(500_250)
    expect(m.aggregator_fee).toBe(Math.round(500_250 * 0.03 + 100))
    expect(m.gwa_net_margin).toBe(12_000 + 250 - 15_108)
    expect(m.gwa_net_margin).toBe(-2_858)
  })
  it("Coopérative : surplus legacy 2 % pris en compte", () => {
    expect(marginAt(PROD_PLANS.COOP_START, 600_000, PROD_AGG, PROD_PLATFORM).seller_commission).toBe(37_000)
  })
  it("point de perte par offre = valeurs de l'analyse d'écart du 02/12 (mode legacy)", () => {
    expect(lossPoint(PROD_PLANS.FREE, PROD_AGG, PROD_PLATFORM)).toBe(404_750)
    expect(lossPoint(PROD_PLANS.STARTER, PROD_AGG, PROD_PLATFORM)).toBe(838_083)
    expect(lossPoint(PROD_PLANS.PRO, PROD_AGG, PROD_PLATFORM)).toBe(1_504_750)
    expect(lossPoint(PROD_PLANS.COOP_START, PROD_AGG, PROD_PLATFORM)).toBe(2_514_250)
    expect(lossPoint(PROD_PLANS.COOP_PRO, PROD_AGG, PROD_PLATFORM)).toBe(4_014_250)
    expect(lossPoint(PROD_PLANS.COOP_ENTERPRISE, PROD_AGG, PROD_PLATFORM)).toBeNull()
  })
  it("le point de perte colle au calcul arrondi : positif avant, négatif après", () => {
    for (const name of ["FREE", "STARTER", "PRO", "COOP_START", "COOP_PRO"]) {
      const point = lossPoint(PROD_PLANS[name], PROD_AGG, PROD_PLATFORM) as number
      expect(marginAt(PROD_PLANS[name], point - 100, PROD_AGG, PROD_PLATFORM).gwa_net_margin).toBeGreaterThanOrEqual(0)
      expect(marginAt(PROD_PLANS[name], point + 100, PROD_AGG, PROD_PLATFORM).gwa_net_margin).toBeLessThan(0)
    }
  })
  it("le point de perte dépend des réglages lus (agrégateur, frais acheteur)", () => {
    expect(lossPoint(PROD_PLANS.FREE, { ...PROD_AGG, rate: 0.02 }, PROD_PLATFORM)).toBeGreaterThan(404_750)
    expect(lossPoint(PROD_PLANS.FREE, PROD_AGG, { ...PROD_PLATFORM, buyerServiceFeeFixed: 0 })).toBeLessThan(404_750)
  })
  it("mode activé : plus aucun point de perte à 3 % d'agrégateur ; il revient si l'agrégateur dépasse le surplus", () => {
    for (const name of ["FREE", "STARTER", "PRO", "COOP_START", "COOP_PRO", "COOP_ENTERPRISE"]) {
      expect(lossPoint(PROD_PLANS[name], PROD_AGG, ACTIVE)).toBeNull()
    }
    const point = lossPoint(PROD_PLANS.COOP_PRO, { ...PROD_AGG, rate: 0.06 }, ACTIVE)
    expect(point).not.toBeNull()
    expect(marginAt(PROD_PLANS.COOP_PRO, (point as number) + 100, { ...PROD_AGG, rate: 0.06 }, ACTIVE).gwa_net_margin).toBeLessThan(0)
  })
  it("loss dès le premier franc si frais fixes agrégateur > revenu fixe", () => {
    expect(lossPoint(PROD_PLANS.FREE, { ...PROD_AGG, fixed: 1_000 }, PROD_PLATFORM)).toBe(0)
  })
  it("taux de surplus affichés par palier, actuel et après activation", () => {
    const rows = Object.entries(PROD_PLANS).map(([n, p]) => [n, surplusRateFor(p, PROD_PLATFORM), surplusRateFor(p, ACTIVE)])
    expect(rows).toEqual([
      ["FREE", 0, 0.08],
      ["STARTER", 0, 0.07],
      ["PRO", 0, 0.06],
      ["COOP_START", 0.02, 0.06],
      ["COOP_PRO", 0.02, 0.05],
      ["COOP_ENTERPRISE", 0, 0],
    ])
  })
  it("abonnement amorti sur 10 et 30 commandes", () => {
    const margin = marginAt(PROD_PLANS.STARTER, 100_000, PROD_AGG, PROD_PLATFORM).gwa_net_margin
    expect(amortizedMargin(margin, 3_000, 10)).toEqual({ perOrder: Math.round((margin * 10 + 3_000) / 10), monthly: margin * 10 + 3_000 })
    expect(amortizedMargin(margin, 3_000, 30).monthly).toBe(margin * 30 + 3_000)
    expect(amortizedMargin(100, 0, 0)).toEqual({ perOrder: 100, monthly: 100 })
  })
  it("avant/après activation : bouge au-dessus du seuil, jamais en dessous ni pour la Fédération", () => {
    const g = compareActivation(PROD_PLANS.FREE, 500_000, PROD_AGG, PROD_PLATFORM)
    expect(g.commissionDelta).toBe(29_360)
    expect(g.marginDelta).toBe(29_360)
    expect(g.activated.gwa_net_margin).toBe(-2_858 + 29_360)
    expect(compareActivation(PROD_PLANS.COOP_START, 600_000, PROD_AGG, PROD_PLATFORM).commissionDelta).toBe(41_000 - 37_000)
    expect(compareActivation(PROD_PLANS.FREE, 100_000, PROD_AGG, PROD_PLATFORM).marginDelta).toBe(0)
    for (const price of PRICES) {
      expect(compareActivation(PROD_PLANS.COOP_ENTERPRISE, price, PROD_AGG, PROD_PLATFORM).marginDelta).toBe(0)
    }
    // déjà activé : avant = après
    expect(compareActivation(PROD_PLANS.FREE, 500_000, PROD_AGG, ACTIVE).marginDelta).toBe(0)
  })
})

describe("alerte de marge sur commandes", () => {
  const plans = [
    { id: "free", name: "FREE", franchise_threshold: 133_000 },
    { id: "fed", name: "COOP_ENTERPRISE", franchise_threshold: 0 },
  ]
  it("marge réelle = commission + frais acheteur − agrégateur sur le total payé (livraison comprise)", () => {
    const m = orderMargin({ id: "o", total_amount: 750, seller_commission: 45, buyer_service_fee: 250 }, PROD_AGG)
    expect(m).toMatchObject({ aggregatorFee: Math.round(750 * 0.03 + 100), margin: 45 + 250 - 123 })
    expect(orderMargin({ id: "x" }, PROD_AGG)).toBeNull()
    expect(orderMargin({ id: "x", commission_fcfa: "12000", service_fee: "250", total_amount: "500250" }, PROD_AGG)?.margin).toBe(-2_858)
  })
  it("signale la perte, et la marge faible seulement au-dessus du seuil de franchise de l'offre", () => {
    const r = evaluateOrderMargins(
      [
        { id: "petite", order_number: "A", product_price: 500, total_amount: 750, seller_commission: 45, buyer_service_fee: 250, pricing_plan_id: "free" },
        { id: "perte", order_number: "B", product_price: 500_000, total_amount: 500_250, seller_commission: 12_000, buyer_service_fee: 250, pricing_plan_id: "free" },
        { id: "faible", order_number: "C", product_price: 400_000, total_amount: 400_250, seller_commission: 12_000, buyer_service_fee: 250, pricing_plan_id: "free" },
        { id: "saine", order_number: "D", product_price: 140_000, total_amount: 140_250, seller_commission: 12_000, buyer_service_fee: 250, pricing_plan_id: "free" },
        { id: "inconnue", total_amount: 1 },
        { id: "fed", order_number: "E", product_price: 3_000_000, total_amount: 3_000_250, seller_commission: 150_000, buyer_service_fee: 250, pricing_plan_id: "fed" },
      ],
      PROD_AGG,
      plans,
    )
    expect(r.evaluated).toBe(5)
    expect(r.skipped).toBe(1)
    expect(r.alerts.map((a) => [a.id, a.level])).toEqual([
      ["perte", "loss"],
      ["faible", "low"],
    ])
    expect(r.alerts[0].margin).toBe(-2_858)
  })
  it("le seuil d'alerte vient de pricing_settings (paramétrable)", () => {
    const rows = [{ id: "c", product_price: 400_000, total_amount: 400_250, seller_commission: 12_000, buyer_service_fee: 250, pricing_plan_id: "free" }]
    expect(evaluateOrderMargins(rows, { ...PROD_AGG, alertBelow: 100 }, plans).alerts).toHaveLength(0)
    expect(evaluateOrderMargins(rows, { ...PROD_AGG, alertBelow: 2_000 }, plans).alerts).toHaveLength(1)
  })
  it("une commande créée en mode activé (commission 41 360) n'est plus à perte", () => {
    const r = evaluateOrderMargins(
      [{ id: "n", product_price: 500_000, total_amount: 500_250, seller_commission: 41_360, buyer_service_fee: 250, pricing_plan_id: "free" }],
      PROD_AGG,
      plans,
    )
    expect(r.alerts).toHaveLength(0)
  })
})

describe("rendu du simulateur (valeurs prod)", () => {
  const html = renderToStaticMarkup(
    createElement(MarginSimulatorTables, {
      plans: PRICING_SEED.map((p, i) => ({ ...PROD_PLANS[p.name], id: `p${i}` })),
      aggregator: PROD_AGG,
      platform: PROD_PLATFORM,
      basket: 123_456,
    }),
  )
  const text = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").replace(/\u202f|\u00a0/g, " ")
  it("affiche les réglages lus, les taux dérivés, les points de perte et l'avant/après", () => {
    expect(text).toContain("250 F (réglage plateforme)")
    expect(text).toContain("3 % + 100 F")
    expect(text).toContain("historique (legacy)")
    expect(text).toContain("&gt; 404 750 F")
    expect(text).toContain("&gt; 4 014 250 F")
    expect(text).toContain("jamais")
    expect(text).toContain("8 %")
    expect(text).toContain("aucune franchise")
    expect(text).toContain("Abo inclus, 10 cmd")
    expect(text).toContain("Abo inclus, 30 cmd")
    expect(text).toContain("123 456")
    expect(text).toContain("inchangé")
    expect(text).toContain("perte")
  })
})

// ---- Routes ----------------------------------------------------------------

type Call = { table: string; select?: string }
const calls: Call[] = []
const state = {
  isAdmin: true,
  user: { id: "a1" } as { id: string } | null,
  rateOk: true,
  orders: [] as Record<string, unknown>[],
  settings: { aggregator_rate: 0.03, aggregator_fixed: 100, margin_alert_fcfa: 2000 } as Record<string, unknown> | null,
}
function builder(table: string) {
  const call: Call = { table }
  calls.push(call)
  const b: Record<string, unknown> = {}
  const chain = () => b
  b.select = (cols: string) => {
    call.select = cols
    return b
  }
  b.eq = chain
  b.in = chain
  b.gte = chain
  b.order = chain
  b.limit = chain
  b.maybeSingle = async () => ({ data: table === "pricing_settings" ? state.settings : null, error: null })
  b.then = (resolve: (v: unknown) => unknown) => {
    const data =
      table === "orders"
        ? state.orders
        : table === "pricing_plans"
          ? [{ id: "free", name: "FREE", franchise_threshold: 133000 }]
          : table === "platform_settings"
            ? [
                { key: "buyer_service_fee_fixed", value: 250 },
                { key: "franchise_surplus_rate", value: 0.02 },
                { key: "franchise_surplus_mode", value: "legacy" },
              ]
            : []
    return Promise.resolve({ data, error: null }).then(resolve)
  }
  return b
}
vi.mock("@/lib/auth/require-admin", () => ({
  requireAdminSection: async () =>
    state.isAdmin
      ? { isAdmin: true, user: state.user, admin: { from: builder }, role: { role: "finance_admin" }, error: null }
      : { isAdmin: false, user: state.user, error: "Accès section refusé" },
}))
vi.mock("@/lib/security/rate-limiter", () => ({
  checkRateLimit: async () => ({ success: state.rateOk, remaining: 0, resetAt: 0, blocked: false }),
}))

const get = (url: string) => ({ nextUrl: new URL(url) }) as never

describe("GET /api/admin/margin-alerts", () => {
  beforeEach(() => {
    calls.length = 0
    Object.assign(state, { isAdmin: true, user: { id: "a1" }, rateOk: true, settings: { aggregator_rate: 0.03, aggregator_fixed: 100, margin_alert_fcfa: 2000 } })
    state.orders = [
      { id: "o1", order_number: "GWA-1", product_price: 500_000, total_amount: 500_250, seller_commission: 12_000, buyer_service_fee: 250, pricing_plan_id: "free", payment_status: "paid", status: "confirmed", created_at: "2026-12-01T10:00:00Z", shipping_phone: "NE-DOIT-PAS-SORTIR", buyer_id: "b" },
      { id: "o2", order_number: "GWA-2", product_price: 500_000, total_amount: 500_250, seller_commission: 12_000, buyer_service_fee: 250, pricing_plan_id: "free", payment_status: "failed", status: "pending" },
    ]
  })
  it("401 sans session, 403 sans accès finances, 429 au rate limit", async () => {
    const { GET } = await import("@/app/api/admin/margin-alerts/route")
    state.isAdmin = false
    state.user = null
    expect((await GET(get("https://gwa.test/api/admin/margin-alerts"))).status).toBe(401)
    state.user = { id: "u" }
    expect((await GET(get("https://gwa.test/api/admin/margin-alerts"))).status).toBe(403)
    expect(calls).toHaveLength(0)
    state.isAdmin = true
    state.rateOk = false
    expect((await GET(get("https://gwa.test/api/admin/margin-alerts"))).status).toBe(429)
  })
  it("renvoie les alertes, ignore les paiements échoués, sans donnée personnelle, sans lire profiles", async () => {
    const { GET } = await import("@/app/api/admin/margin-alerts/route")
    const res = await GET(get("https://gwa.test/api/admin/margin-alerts?period=90"))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toMatchObject({ period: 90, threshold_fcfa: 2000, surplus_mode: "legacy", evaluated: 1, losses: 1, low: 0 })
    expect(body.alerts).toHaveLength(1)
    expect(body.alerts[0]).toMatchObject({ order_number: "GWA-1", margin: -2858, level: "loss", plan_name: "FREE" })
    const raw = JSON.stringify(body)
    expect(raw).not.toContain("NE-DOIT-PAS-SORTIR")
    expect(raw).not.toContain("buyer_id")
    expect(calls.map((c) => c.table).sort()).toEqual(["orders", "platform_settings", "pricing_plans", "pricing_settings"])
    expect(calls.some((c) => c.table === "profiles")).toBe(false)
    const ordersSelect = calls.find((c) => c.table === "orders")?.select ?? ""
    expect(ordersSelect).not.toMatch(/phone|email|buyer_id|seller_id|shipping/)
  })
  it("503 si pricing_settings est absent", async () => {
    const { GET } = await import("@/app/api/admin/margin-alerts/route")
    state.settings = null
    expect((await GET(get("https://gwa.test/api/admin/margin-alerts"))).status).toBe(503)
  })
})

describe("GET /api/admin/pricing expose les réglages plateforme lus en base", () => {
  it("platform vient de platform_settings, jamais d'une valeur en dur", async () => {
    const { GET } = await import("@/app/api/admin/pricing/route")
    const res = await GET()
    expect(res.status).toBe(200)
    expect((await res.json()).platform).toEqual({
      buyerServiceFeeFixed: 250,
      franchiseSurplusRate: 0.02,
      surplusMode: "legacy",
    })
  })
})

// ---- Migration 088 : fichiers ---------------------------------------------

const read = (p: string) => readFileSync(p, "utf8")
const sha = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex")

describe("migration 088 (fichiers)", () => {
  const up = read("scripts/schema/088_franchise_surplus_mode.sql")
  const down = read("scripts/schema/088_franchise_surplus_mode.rollback.sql")
  const strip = (s: string) => s.replace(/^\s*--.*$/gm, "")

  it("une seule fonction remplacée, même signature, mêmes droits, aucune autre DDL", () => {
    const code = strip(up)
    expect(code.match(/CREATE OR REPLACE FUNCTION/g)).toHaveLength(1)
    expect(code).toContain("public.gwa_quote_pricing(")
    expect(code).toMatch(/p_seller_id UUID,\s*p_product_price NUMERIC,\s*p_plan_id UUID DEFAULT NULL/)
    expect(code).toMatch(/RETURNS JSONB\s*LANGUAGE plpgsql\s*STABLE\s*SECURITY DEFINER\s*SET search_path = public/)
    expect(code).not.toMatch(/\b(GRANT|REVOKE|ALTER|DROP|TRUNCATE|DELETE|UPDATE)\b/i)
    expect(code).not.toMatch(/CREATE (TABLE|INDEX|TRIGGER|POLICY)/i)
    expect(code).not.toMatch(/0\.045|producer/i)
  })
  it("réglage inséré de façon idempotente à 'legacy'", () => {
    expect(up).toMatch(/'franchise_surplus_mode',\s*'"legacy"'::jsonb/)
    expect(up).toMatch(/ON CONFLICT \(key\) DO NOTHING/)
  })
  it("le chemin legacy de la fonction reprend mot pour mot la définition prod", () => {
    for (const line of [
      "v_commission := v_commission + ROUND((v_price - v_plan.franchise_threshold) * COALESCE(v_surplus, 0));",
      "v_commission := ROUND(v_price * v_plan.commission_rate);",
      "v_price := ROUND(GREATEST(COALESCE(p_product_price, 0), 0));",
    ]) {
      expect(up).toContain(line)
      expect(down).toContain(line)
    }
    expect(up).toContain("IF v_mode = 'commission_minus_1pt' THEN")
    expect(up).toContain("v_surplus := GREATEST(v_plan.commission_rate - 0.01, 0);")
  })
  it("rollback = définition prod du 02/12/2026 octet pour octet (md5 pg_get_functiondef)", () => {
    const start = down.indexOf("CREATE OR REPLACE FUNCTION")
    const end = down.indexOf("$function$;") + "$function$".length
    expect(createHash("md5").update(down.slice(start, end) + "\n").digest("hex")).toBe("3f587d4cbaa8c0980b10e304d32c76bc")
    expect(strip(down)).not.toMatch(/\b(GRANT|REVOKE)\b/i)
    expect(down).toMatch(/DELETE FROM public\.platform_settings\s+WHERE key = 'franchise_surplus_mode'\s+AND value = '"legacy"'::jsonb;/)
  })
  it("activation : un seul bloc, legacy → commission_minus_1pt, rollback inverse, transactionnels, ne touche ni plans ni taux coopérative", () => {
    const act = read("scripts/schema/activation/088_activation_surplus_commission_minus_1pt.sql")
    const rb = read("scripts/schema/activation/088_activation_surplus_commission_minus_1pt.rollback.sql")
    for (const s of [act, rb]) {
      expect(s).toMatch(/^BEGIN;$/m)
      expect(s).toMatch(/^COMMIT;$/m)
      expect(s).toMatch(/^UPDATE public\.platform_settings$/m)
      expect(s.match(/^UPDATE /gm)).toHaveLength(1)
      expect(strip(s)).not.toMatch(/pricing_plans\s+SET|UPDATE public\.pricing_plans|franchise_surplus_rate'\s+AND/i)
      expect(s).not.toMatch(/0\.045/)
    }
    expect(act).toMatch(/SET value = '"commission_minus_1pt"'::jsonb[^;]*key = 'franchise_surplus_mode' AND value = '"legacy"'::jsonb/)
    expect(rb).toMatch(/SET value = '"legacy"'::jsonb[^;]*key = 'franchise_surplus_mode' AND value = '"commission_minus_1pt"'::jsonb/)
    expect(act).toContain("0.0500 COOP_PRO:1000000:60000:0.0600")
  })
  it("sha256 publiés = sha256 des fichiers", () => {
    const listed = read("scripts/schema/088_sha256.txt").trim().split("\n").map((l) => l.split(/\s+/))
    expect(listed.length).toBeGreaterThanOrEqual(4)
    for (const [hash, file] of listed) expect(sha(file)).toBe(hash)
  })
})
