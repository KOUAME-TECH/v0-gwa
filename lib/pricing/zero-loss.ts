/**
 * Garde-fou « zéro perte » (directive du 03/12) — TypeScript seul, opt-in.
 *
 * Règle : la marge nette GWA d'une commande ne doit pas être négative.
 *   marge = commission vendeur + frais acheteur − frais pay-in − frais payout
 *   pay-in = ROUND((prix + frais acheteur) × taux agrégateur + fixe agrégateur)
 * Si la marge du devis est négative, la commission est relevée du minimum nécessaire
 * pour que la marge soit exactement 0.
 *
 * AUCUNE valeur de frais n'est codée ici : taux et fixe viennent de pricing_settings
 * (aggregator_rate / aggregator_fixed), le payout de platform_settings.payout_fee_cost,
 * les frais acheteur du devis lui-même. Sans configuration → le garde-fou ne fait rien.
 *
 * LIMITE : les commandes réelles sont tarifées par la fonction SQL gwa_quote_pricing
 * (trigger orders). Ce module ne protège donc aucune commande tant qu'une migration SQL
 * équivalente (093) n'existe pas. Il sert au simulateur admin et à la spécification.
 */

export type ZeroLossFees = {
  /** pricing_settings.aggregator_rate (ex. 0.03). */
  aggregatorRate: number
  /** pricing_settings.aggregator_fixed, en FCFA. */
  aggregatorFixed: number
  /** platform_settings.payout_fee_cost, en FCFA. 0 = payout dans le quota de l'offre. */
  payoutFeeCost: number
}

/** Option de quotePricing. Absente ou enabled !== true : aucun effet (aucun prix changé). */
export type ZeroLossOptions = ZeroLossFees & { enabled: boolean }

export type ZeroLossAdjustment = {
  /** true si la commission a été relevée. */
  applied: boolean
  commission_before: number
  commission_after: number
  /** Relèvement en FCFA (0 si non appliqué). */
  raised_by: number
  /** Commission minimale pour marge ≥ 0. */
  min_commission: number
  margin_before: number
  margin_after: number
  payin_fee: number
  payout_fee: number
}

const int = (v: unknown): number => {
  const n = Number(v)
  return Number.isFinite(n) ? Math.round(n) : 0
}

/** Frais pay-in sur le total payé (prix + frais acheteur), arrondi FCFA. */
export function payinFee(price: number, buyerFee: number, fees: Pick<ZeroLossFees, "aggregatorRate" | "aggregatorFixed">): number {
  return Math.round((int(price) + int(buyerFee)) * (Number(fees.aggregatorRate) || 0) + (Number(fees.aggregatorFixed) || 0))
}

/** Commission minimale pour une marge nette ≥ 0 : max(0, pay-in + payout − frais acheteur). */
export function minCommissionForZeroLoss(price: number, buyerFee: number, fees: ZeroLossFees): number {
  return Math.max(0, payinFee(price, buyerFee, fees) + int(fees.payoutFeeCost) - int(buyerFee))
}

export function zeroLossFeesValid(z: ZeroLossOptions | null | undefined): z is ZeroLossOptions {
  return Boolean(
    z &&
      z.enabled === true &&
      Number.isFinite(Number(z.aggregatorRate)) && Number(z.aggregatorRate) >= 0 &&
      Number.isFinite(Number(z.aggregatorFixed)) && Number(z.aggregatorFixed) >= 0 &&
      Number.isFinite(Number(z.payoutFeeCost)) && Number(z.payoutFeeCost) >= 0,
  )
}

/** Évalue le garde-fou sur un devis (commission, frais acheteur, prix) sans le modifier. */
export function evaluateZeroLoss(
  input: { price: number; commission: number; buyerFee: number },
  fees: ZeroLossFees,
): ZeroLossAdjustment {
  const payin = payinFee(input.price, input.buyerFee, fees)
  const payout = int(fees.payoutFeeCost)
  const before = int(input.commission)
  const min = minCommissionForZeroLoss(input.price, input.buyerFee, fees)
  const after = Math.max(before, min)
  return {
    applied: after > before,
    commission_before: before,
    commission_after: after,
    raised_by: after - before,
    min_commission: min,
    margin_before: before + int(input.buyerFee) - payin - payout,
    margin_after: after + int(input.buyerFee) - payin - payout,
    payin_fee: payin,
    payout_fee: payout,
  }
}
