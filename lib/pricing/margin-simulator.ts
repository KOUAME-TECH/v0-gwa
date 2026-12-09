/**
 * Simulateur de marge fidèle à la production (back-office, lecture seule).
 * Aucune valeur tarifaire en dur : tout vient de pricing_plans, platform_settings
 * et pricing_settings, lus côté serveur et passés ici. Le calcul est celui de
 * `gwa_quote_pricing` (via `quotePricing`) + agrégateur appliqué au TOTAL PAYÉ.
 */
import {
  effectiveSurplusRate,
  gridContext,
  type GridParams,
} from "@/lib/pricing/grid"
import {
  derivedSurplusRate,
  planCodeOf,
  normalizeSurplusMode,
  simulateMargin,
  type FranchiseSurplusMode,
  type MarginSimulation,
  type PricingPlanInput,
  type QuoteOptions,
} from "@/lib/pricing/quote"
import type { ZeroLossOptions } from "@/lib/pricing/zero-loss"

export type AggregatorSettings = { rate: number; fixed: number; alertBelow: number }

export type PlatformPricing = {
  /** platform_settings.buyer_service_fee_fixed ; null = absent (le plan décide). */
  buyerServiceFeeFixed: number | null
  /** franchise_surplus_rate : surplus des coopératives, mode "legacy" seulement. */
  franchiseSurplusRate: number
  /** franchise_surplus_mode : "legacy" (défaut), "commission_minus_1pt" ou "grid". */
  surplusMode: FranchiseSurplusMode
  /** Paramètres par pays de la 089 (mode "grid") ; absents = mode grid inopérant (repli legacy). */
  grid?: GridParams | null
  /** Pays de simulation (code ISO ou valeur libre) ; absent = pays par défaut de la grille. */
  country?: string | null
  /** Version simulée (ex. 2 = v2 encore en brouillon) ; absente = version en vigueur maintenant. */
  gridVersion?: number | null
  /**
   * platform_settings.payout_fee_cost (lecture seule) : déduit de la marge par commande du simulateur et
   * utilisé par le garde-fou zéro perte. Absent = clé manquante en base (le simulateur le signale).
   * Quota payout_included par offre non modélisé : le payout est compté sur chaque commande.
   */
  payoutFeeCost?: number | null
  /** Garde-fou zéro perte du simulateur (opt-in, éteint par défaut). Aucun effet sur les commandes réelles. */
  zeroLoss?: ZeroLossOptions | null
}

/** Même lecture que le SQL : nombre jsonb, ou chaîne décimale positive. Sinon null. */
export function parseSettingNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null
  if (typeof value === "string" && /^[0-9]+([.][0-9]+)?$/.test(value)) return Number(value)
  return null
}

export function platformPricingFromRows(
  rows: { key: string; value: unknown }[] | null | undefined,
): PlatformPricing {
  const raw = (key: string) => (rows ?? []).find((r) => r.key === key)?.value
  const buyer = parseSettingNumber(raw("buyer_service_fee_fixed"))
  return {
    buyerServiceFeeFixed: buyer == null ? null : Math.round(buyer),
    franchiseSurplusRate: Math.max(0, parseSettingNumber(raw("franchise_surplus_rate")) ?? 0),
    // Comme le SQL : seule la chaîne exacte active la règle, tout le reste = legacy.
    surplusMode: normalizeSurplusMode(raw("franchise_surplus_mode")),
    // Clé absente tant que platform_settings.payout_fee_cost n'est pas lue : forme inchangée.
    ...(parseSettingNumber(raw("payout_fee_cost")) == null
      ? {}
      : { payoutFeeCost: Math.round(parseSettingNumber(raw("payout_fee_cost")) as number) }),
  }
}

export function quoteOptionsFrom(platform: PlatformPricing): QuoteOptions {
  return {
    franchiseSurplusRate: platform.franchiseSurplusRate,
    franchiseSurplusMode: platform.surplusMode,
    buyerServiceFeeFixed: platform.buyerServiceFeeFixed,
    grid: platform.grid ?? null,
    country: platform.country ?? null,
    zeroLoss: platform.zeroLoss ?? null,
    payoutFeeCost: platform.payoutFeeCost ?? null,
  }
}

/** Palier de la grille v2 applicable à l'offre, seulement si le mode est "grid". */
function activeGrid(plan: PricingPlanInput, platform: PlatformPricing) {
  if (platform.surplusMode !== "grid") return null
  return gridContext(platform.grid, planCodeOf(plan), platform.country, { version: platform.gridVersion ?? null })
}

export function withMode(platform: PlatformPricing, surplusMode: FranchiseSurplusMode): PlatformPricing {
  return { ...platform, surplusMode }
}

/** Taux de surplus appliqué à une offre selon le mode (0 si pas de franchise). */
export function surplusRateFor(plan: PricingPlanInput, platform: PlatformPricing): number {
  const g = activeGrid(plan, platform)
  if (g) return g.tier.franchise_threshold == null ? 0 : effectiveSurplusRate(g.tier, g.country)
  const franchise = (Number(plan.franchise_threshold) || 0) > 0 && (Number(plan.franchise_cap) || 0) > 0
  if (!franchise) return 0
  if (platform.surplusMode === "commission_minus_1pt") return derivedSurplusRate(plan.commission_rate)
  return plan.target === "cooperative" ? Math.max(0, platform.franchiseSurplusRate) : 0
}

export function marginAt(
  plan: PricingPlanInput,
  price: number,
  aggregator: AggregatorSettings,
  platform: PlatformPricing,
): MarginSimulation {
  return simulateMargin(plan, price, aggregator, quoteOptionsFrom(platform))
}

/**
 * Panier à partir duquel la marge par commande devient négative (modèle linéaire
 * sans arrondi, comme l'analyse d'écart du 02/12). null = jamais.
 * 0 = déjà négative dès le premier franc.
 */
export function lossPoint(
  plan: PricingPlanInput,
  aggregator: AggregatorSettings,
  platform: PlatformPricing,
): number | null {
  const a = aggregator.rate
  const f = aggregator.fixed
  const g = activeGrid(plan, platform)
  const fixedFee = g
    ? g.country.buyer_service_fee_fixed
    : platform.buyerServiceFeeFixed ?? (Number(plan.buyer_service_fee_fixed) || 0)
  const rb = g ? g.country.buyer_service_fee_rate : Number(plan.buyer_service_fee_rate) || 0
  const c = g ? g.tier.base_rate : Number(plan.commission_rate) || 0
  const thr = g ? g.tier.franchise_threshold ?? 0 : Number(plan.franchise_threshold) || 0
  // Grille v2 : pas de plafond, la commission reste continue au seuil (round(T × taux)).
  const cap = g ? c * thr : Number(plan.franchise_cap) || 0
  const franchise = thr > 0 && cap > 0
  const s = surplusRateFor(plan, platform)
  const payout = Number(platform.payoutFeeCost) > 0 ? Number(platform.payoutFeeCost) : 0
  const common = fixedFee - a * fixedFee - f - payout
  const segments: { lo: number; hi: number; A: number; B: number }[] = franchise
    ? [
        { lo: 0, hi: thr, A: common, B: c + rb - a * (1 + rb) },
        { lo: thr, hi: Infinity, A: common + cap - s * thr, B: s + rb - a * (1 + rb) },
      ]
    : [{ lo: 0, hi: Infinity, A: common, B: c + rb - a * (1 + rb) }]
  for (const seg of segments) {
    if (seg.A + seg.B * seg.lo < 0) return seg.lo
    if (seg.B < 0) {
      const root = -seg.A / seg.B
      if (root <= seg.hi) return Math.round(root)
    }
  }
  return null
}

/** Abonnement mensuel réparti sur n commandes par mois. */
export function amortizedMargin(
  marginPerOrder: number,
  monthlyFee: number,
  ordersPerMonth: number,
): { perOrder: number; monthly: number } {
  const n = Math.max(1, Math.floor(ordersPerMonth))
  const monthly = marginPerOrder * n + monthlyFee
  return { perOrder: Math.round(monthly / n), monthly }
}

export type ScenarioComparison = {
  current: MarginSimulation
  activated: MarginSimulation
  commissionDelta: number
  marginDelta: number
}

/** Avant / après activation : mode actuel de la plateforme contre "commission_minus_1pt". */
export function compareActivation(
  plan: PricingPlanInput,
  price: number,
  aggregator: AggregatorSettings,
  platform: PlatformPricing,
): ScenarioComparison {
  const current = marginAt(plan, price, aggregator, platform)
  const activated = marginAt(plan, price, aggregator, withMode(platform, "commission_minus_1pt"))
  return {
    current,
    activated,
    commissionDelta: activated.seller_commission - current.seller_commission,
    marginDelta: activated.gwa_net_margin - current.gwa_net_margin,
  }
}

/** Avant / après activation de la grille v2 : mode actuel de la plateforme contre "grid". */
export function compareGrid(
  plan: PricingPlanInput,
  price: number,
  aggregator: AggregatorSettings,
  platform: PlatformPricing,
): ScenarioComparison {
  const current = marginAt(plan, price, aggregator, platform)
  const activated = marginAt(plan, price, aggregator, withMode(platform, "grid"))
  return {
    current,
    activated,
    commissionDelta: activated.seller_commission - current.seller_commission,
    marginDelta: activated.gwa_net_margin - current.gwa_net_margin,
  }
}

// ---- Alerte de marge sur commandes réelles --------------------------------

export type OrderMarginRow = {
  id: string
  order_number?: string | null
  total_amount?: number | string | null
  product_price?: number | string | null
  seller_commission?: number | string | null
  commission_fcfa?: number | string | null
  buyer_service_fee?: number | string | null
  service_fee?: number | string | null
  pricing_plan_id?: string | null
  created_at?: string | null
}

export type PlanThreshold = { id: string; name: string; franchise_threshold: number }

export type OrderMarginAlert = {
  id: string
  order_number: string | null
  plan_name: string | null
  product_price: number
  total_amount: number
  commission: number
  buyer_fee: number
  aggregator_fee: number
  margin: number
  level: "loss" | "low"
  above_franchise: boolean
  created_at: string | null
}

const num = (v: unknown): number | null => {
  if (v == null || v === "") return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

/** Marge réelle d'une commande : commission + frais acheteur − agrégateur sur le total payé (livraison comprise). */
export function orderMargin(row: OrderMarginRow, aggregator: AggregatorSettings) {
  const commission = num(row.seller_commission) ?? num(row.commission_fcfa)
  if (commission == null) return null
  const buyerFee = num(row.buyer_service_fee) ?? num(row.service_fee) ?? 0
  const total = num(row.total_amount) ?? 0
  const aggregatorFee = Math.round(total * aggregator.rate + aggregator.fixed)
  return { commission, buyerFee, total, aggregatorFee, margin: commission + buyerFee - aggregatorFee }
}

/**
 * Une commande est signalée si sa marge est négative (« perte »), ou si elle dépasse le seuil de
 * franchise de son offre (seuil déjà réglé par palier dans pricing_plans) avec une marge sous
 * margin_alert_fcfa (« faible »). Aucun nouveau paramètre.
 */
export function evaluateOrderMargins(
  rows: OrderMarginRow[],
  aggregator: AggregatorSettings,
  plans: PlanThreshold[],
) {
  const byId = new Map(plans.map((p) => [p.id, p]))
  const alerts: OrderMarginAlert[] = []
  let evaluated = 0
  let skipped = 0
  for (const row of rows) {
    const m = orderMargin(row, aggregator)
    if (!m) {
      skipped += 1
      continue
    }
    evaluated += 1
    const plan = row.pricing_plan_id ? byId.get(row.pricing_plan_id) : undefined
    const price = num(row.product_price) ?? 0
    const aboveFranchise = Boolean(plan && plan.franchise_threshold > 0 && price > plan.franchise_threshold)
    const level: "loss" | "low" | null =
      m.margin < 0 ? "loss" : aboveFranchise && m.margin < aggregator.alertBelow ? "low" : null
    if (!level) continue
    alerts.push({
      id: row.id,
      order_number: row.order_number ?? null,
      plan_name: plan?.name ?? null,
      product_price: price,
      total_amount: m.total,
      commission: m.commission,
      buyer_fee: m.buyerFee,
      aggregator_fee: m.aggregatorFee,
      margin: m.margin,
      level,
      above_franchise: aboveFranchise,
      created_at: row.created_at ?? null,
    })
  }
  alerts.sort((x, y) => x.margin - y.margin)
  return {
    evaluated,
    skipped,
    losses: alerts.filter((a) => a.level === "loss").length,
    low: alerts.filter((a) => a.level === "low").length,
    alerts,
  }
}
