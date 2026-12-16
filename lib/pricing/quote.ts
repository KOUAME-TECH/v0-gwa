/**
 * Modèle économique GWA — deux grilles.
 * Les commandes réelles lisent `pricing_plans` (SQL). Ce module est le même
 * calcul, utilisé par le simulateur, les tests et l'affichage.
 * Franchise inactive si seuil ou plafond vaut 0 (cas COOP_ENTERPRISE : taux seul).
 */

import { gridContext, quoteGrid, type GridParams } from "@/lib/pricing/grid"
import { evaluateZeroLoss, zeroLossFeesValid, type ZeroLossAdjustment, type ZeroLossOptions } from "@/lib/pricing/zero-loss"

export type PricingTarget = "producer" | "cooperative"

export type PricingPlanInput = {
  /** Code stable, inchangé pour les clés et les commandes déjà créées. */
  name: string
  /** pricing_plans.code quand la ligne vient de la base (name peut alors être le nom affiché). */
  code?: string | null
  /** Nom affiché. Peut changer sans casser les commandes. */
  displayName?: string
  target: PricingTarget
  monthly_fee: number
  commission_rate: number
  buyer_service_fee_fixed: number
  buyer_service_fee_rate: number
  franchise_threshold: number
  franchise_cap: number
  payout_included?: number
  switch_threshold: number | null
}

export type PricingQuote = {
  product_price: number
  commission_rate_applied: number
  seller_commission: number
  franchise_applied: boolean
  buyer_service_fee: number
  seller_net_amount: number
  total_amount: number
  /** Présent seulement si le garde-fou zéro perte est activé (options.zeroLoss) ; sinon absent. */
  zero_loss_adjustment?: ZeroLossAdjustment
}

export type MarginSimulation = PricingQuote & {
  aggregator_fee: number
  gwa_net_margin: number
  margin_alert: boolean
  /** Payout déduit de la marge (platform_settings.payout_fee_cost) ; absent si non fourni. Quota payout_included non modélisé. */
  payout_fee?: number
}

export { PRICING_SEED, seedPlan } from "@/lib/pricing/published-grid"

/** Filtre PostgREST : le code stable ou le nom affiché. */
export function pricingPlanMatchFilter(codeOrName: string): string {
  return `code.eq.${codeOrName},name.eq.${codeOrName}`
}

/** Arrondi FCFA (demi supérieur), identique à ROUND() Postgres sur un montant positif. */
export function roundFcfa(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.round(value)
}

/**
 * Règle du surplus au-dessus du seuil de franchise (platform_settings.franchise_surplus_mode).
 * - "legacy" (défaut) : comportement historique. Coopératives : franchise_surplus_rate ; producteurs : 0.
 * - "commission_minus_1pt" : surplus = commission du palier − 1 point (plancher 0), producteurs et coopératives.
 * - "grid" (089) : grille v2 par pays (lib/pricing/grid.ts) ; sans grille pour l'offre, comportement legacy.
 */
export type FranchiseSurplusMode = "legacy" | "commission_minus_1pt" | "grid"

export type QuoteOptions = {
  /** Mode "legacy" : surplus des coopératives (platform_settings.franchise_surplus_rate). */
  franchiseSurplusRate?: number | null
  /** Absent ou inconnu = "legacy". */
  franchiseSurplusMode?: FranchiseSurplusMode | null
  /** Frais acheteur fixes de platform_settings : passent devant ceux du plan (COALESCE SQL). */
  buyerServiceFeeFixed?: number | null
  /** Mode "grid" : paramètres par pays (089) et pays brut du vendeur (profiles.country). */
  grid?: GridParams | null
  country?: string | null
  /**
   * Garde-fou zéro perte (opt-in, éteint par défaut). Frais lus de la configuration
   * (pricing_settings, platform_settings), jamais codés. Sans effet sur les commandes réelles
   * (tarifées par gwa_quote_pricing) tant que la migration 094 (trigger BEFORE INSERT, drapeau zero_loss_guard) n'est pas appliquée et activée.
   */
  zeroLoss?: ZeroLossOptions | null
  /**
   * Coût de payout par commande (platform_settings.payout_fee_cost) déduit de la marge simulée.
   * Absent / null : marge historique (sans payout). Le quota payout_included de l'offre n'est PAS modélisé :
   * le payout est compté sur chaque commande (cas « hors quota »).
   */
  payoutFeeCost?: number | null
}

export function normalizeSurplusMode(value: unknown): FranchiseSurplusMode {
  if (value === "commission_minus_1pt" || value === "grid") return value
  return "legacy"
}

/** Code stable de l'offre (pricing_plans.code), sinon name. */
export function planCodeOf(plan: Pick<PricingPlanInput, "name" | "code">): string {
  return plan.code || plan.name
}

/** Taux de surplus du mode commission − 1 point : commission_rate (4 décimales) − 0,01, plancher 0. */
export function derivedSurplusRate(commissionRate: number): number {
  const bp = Math.round((Number(commissionRate) || 0) * 10_000)
  return Math.max(0, bp - 100) / 10_000
}

/** ROUND((prix − seuil) × (commission − 1 pt)) en arithmétique entière, comme ROUND(numeric) Postgres. */
export function derivedSurplusAmount(excess: number, commissionRate: number): number {
  const bp = Math.round((Number(commissionRate) || 0) * 10_000)
  return Math.floor((Math.max(0, excess) * Math.max(0, bp - 100) + 5_000) / 10_000)
}

/**
 * Point unique de calcul du devis (modes legacy, commission_minus_1pt et grid).
 * Le garde-fou zéro perte s'applique ici, après la commission, pour tous les modes.
 */
export function quotePricing(
  plan: PricingPlanInput,
  productPrice: number,
  options?: QuoteOptions,
): PricingQuote {
  const base = baseQuote(plan, productPrice, options)
  const zl = options?.zeroLoss
  if (!zeroLossFeesValid(zl)) return base
  const adj = evaluateZeroLoss(
    { price: base.product_price, commission: base.seller_commission, buyerFee: base.buyer_service_fee },
    zl,
  )
  if (!adj.applied) return { ...base, zero_loss_adjustment: adj }
  return {
    ...base,
    seller_commission: adj.commission_after,
    seller_net_amount: base.product_price - adj.commission_after,
    zero_loss_adjustment: adj,
  }
}

function baseQuote(
  plan: PricingPlanInput,
  productPrice: number,
  options?: QuoteOptions,
): PricingQuote {
  if (normalizeSurplusMode(options?.franchiseSurplusMode) === "grid") {
    const ctx = gridContext(options?.grid, planCodeOf(plan), options?.country)
    if (ctx) return quoteGrid(ctx.tier, ctx.country, productPrice)
  }
  const price = roundFcfa(Math.max(0, productPrice))
  const rate = Number(plan.commission_rate) || 0
  const threshold = Number(plan.franchise_threshold) || 0
  const cap = Number(plan.franchise_cap) || 0
  const franchiseApplied = threshold > 0 && cap > 0 && price > threshold
  const derived = normalizeSurplusMode(options?.franchiseSurplusMode) === "commission_minus_1pt"
  const legacyRate =
    plan.target === "cooperative" ? Math.max(0, Number(options?.franchiseSurplusRate) || 0) : 0
  const surplus = !franchiseApplied
    ? 0
    : derived
      ? derivedSurplusAmount(price - threshold, rate)
      : legacyRate > 0
        ? roundFcfa((price - threshold) * legacyRate)
        : 0
  const sellerCommission = franchiseApplied ? roundFcfa(cap) + surplus : roundFcfa(price * rate)
  const buyerFixed =
    options?.buyerServiceFeeFixed == null
      ? Number(plan.buyer_service_fee_fixed) || 0
      : Number(options.buyerServiceFeeFixed) || 0
  const buyerFee = roundFcfa(
    buyerFixed +
      price * (Number(plan.buyer_service_fee_rate) || 0),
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

export function simulateMargin(
  plan: PricingPlanInput,
  productPrice: number,
  aggregator: { rate: number; fixed: number; alertBelow: number },
  options?: QuoteOptions,
): MarginSimulation {
  const quote = quotePricing(plan, productPrice, options)
  const aggregatorFee = roundFcfa(quote.total_amount * aggregator.rate + aggregator.fixed)
  const rawPayout = options?.payoutFeeCost
  // Payout explicite, sinon celui du garde-fou zéro perte actif (évite de fournir deux fois le même coût).
  const payout =
    typeof rawPayout === "number" && Number.isFinite(rawPayout) && rawPayout >= 0
      ? roundFcfa(rawPayout)
      : quote.zero_loss_adjustment
        ? quote.zero_loss_adjustment.payout_fee
        : null
  const gwaNetMargin = quote.seller_commission + quote.buyer_service_fee - aggregatorFee - (payout ?? 0)
  return {
    ...quote,
    aggregator_fee: aggregatorFee,
    gwa_net_margin: gwaNetMargin,
    margin_alert: gwaNetMargin < aggregator.alertBelow,
    ...(payout == null ? {} : { payout_fee: payout }),
  }
}

export function legacyTierPlanName(
  userType: string | null | undefined,
  tier: string | null | undefined,
): string {
  const coop = userType === "cooperative"
  const t = (tier || "free").toLowerCase()
  if (coop) {
    if (t === "pro" || t === "premium" || t === "plus") return "COOP_PRO"
    if (t === "enterprise" || t === "entreprise" || t === "business" || t === "biz") {
      return "COOP_ENTERPRISE"
    }
    return "COOP_START"
  }
  if (t === "starter" || t === "essentiel" || t === "start") return "STARTER"
  if (t === "pro" || t === "premium" || t === "plus") return "PRO"
  if (t === "enterprise" || t === "entreprise" || t === "business" || t === "biz") {
    return "PRO"
  }
  return "FREE"
}

export function subscriptionTierForPlan(name: string): "free" | "starter" | "pro" | "enterprise" {
  switch (name) {
    case "STARTER":
    case "Pousse":
    case "COOP_START":
    case "Coopérative":
      return "starter"
    case "PRO":
    case "Récolte":
    case "COOP_PRO":
    case "Union":
      return "pro"
    case "COOP_ENTERPRISE":
    case "Fédération":
      return "enterprise"
    default:
      return "free"
  }
}

export function defaultPlanName(userType: string | null | undefined): string {
  return userType === "cooperative" ? "COOP_START" : "FREE"
}
