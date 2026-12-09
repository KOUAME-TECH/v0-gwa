"use client"

import { useMemo } from "react"
import type { PricingPlanInput } from "@/lib/pricing/quote"
import {
  amortizedMargin,
  compareActivation,
  lossPoint,
  marginAt,
  surplusRateFor,
  withMode,
  type AggregatorSettings,
  type PlatformPricing,
} from "@/lib/pricing/margin-simulator"

type SimPlan = PricingPlanInput & { id: string }

const BASKETS = [30_000, 100_000, 500_000, 1_000_000, 2_000_000]
const money = (n: number) => new Intl.NumberFormat("fr-FR").format(Math.round(n))
const pct = (rate: number) => `${(rate * 100).toLocaleString("fr-FR", { maximumFractionDigits: 2 })} %`

function lossLabel(point: number | null) {
  if (point == null) return "jamais"
  if (point === 0) return "dès le 1er franc"
  return `> ${money(point)} F`
}

export function MarginSimulatorTables({
  plans,
  aggregator,
  platform,
  basket,
}: {
  plans: SimPlan[]
  aggregator: AggregatorSettings
  platform: PlatformPricing
  basket: number
}) {
  const baskets = useMemo(
    () => [...BASKETS, basket].filter((v, i, all) => v > 0 && all.indexOf(v) === i).sort((a, b) => a - b),
    [basket],
  )
  const activated = withMode(platform, "commission_minus_1pt")

  return (
    <div className="space-y-6">
      <div className="rounded-2xl border bg-white p-4 text-sm">
        <p className="font-medium text-[#1F5C2E]">Valeurs lues en base</p>
        <ul className="mt-2 grid gap-1 text-[#374151] sm:grid-cols-2">
          <li>
            Frais acheteur :{" "}
            <strong>
              {platform.buyerServiceFeeFixed == null
                ? "selon l’offre (réglage plateforme absent)"
                : `${money(platform.buyerServiceFeeFixed)} F (réglage plateforme)`}
            </strong>
          </li>
          <li>
            Agrégateur : <strong>{pct(aggregator.rate)} + {money(aggregator.fixed)} F</strong>, appliqué au{" "}
            <strong>total payé</strong>
          </li>
          <li>
            Règle du surplus actuelle :{" "}
            <strong>
              {platform.surplusMode === "commission_minus_1pt"
                ? "commission du palier − 1 point (activée)"
                : `historique (legacy) : coopératives ${pct(platform.franchiseSurplusRate)}, producteurs 0 %, aucun changement de prix`}
            </strong>
          </li>
          <li>
            Alerte si marge sous : <strong>{money(aggregator.alertBelow)} F</strong>
          </li>
        </ul>
      </div>

      <div className="overflow-x-auto rounded-2xl border bg-white">
        <table className="w-full min-w-[720px] text-left text-sm">
          <caption className="px-3 pt-3 text-left text-xs text-[#4B5563]">
            Par offre : commission, seuil, taux de surplus (actuel et après activation « commission − 1 point ») et point de
            perte (marge par commande négative au-delà du panier indiqué).
          </caption>
          <thead className="bg-[#F7F4EE] text-xs uppercase text-[#4B5563]">
            <tr>
              <th className="px-3 py-2">Offre</th>
              <th className="px-3 py-2">Abo / mois</th>
              <th className="px-3 py-2">Commission</th>
              <th className="px-3 py-2">Seuil de franchise</th>
              <th className="px-3 py-2">Plafond</th>
              <th className="px-3 py-2">Surplus actuel</th>
              <th className="px-3 py-2">Surplus après activation</th>
              <th className="px-3 py-2">Point de perte actuel</th>
              <th className="px-3 py-2">Point de perte après</th>
            </tr>
          </thead>
          <tbody>
            {plans.map((plan) => {
              const now = lossPoint(plan, aggregator, platform)
              const next = lossPoint(plan, aggregator, activated)
              const franchise = plan.franchise_threshold > 0 && plan.franchise_cap > 0
              return (
                <tr key={plan.id} className="border-t">
                  <td className="px-3 py-2 font-medium">{plan.name}</td>
                  <td className="px-3 py-2">{money(plan.monthly_fee)} F</td>
                  <td className="px-3 py-2">{pct(plan.commission_rate)}</td>
                  <td className="px-3 py-2">{franchise ? `${money(plan.franchise_threshold)} F` : "aucune franchise"}</td>
                  <td className="px-3 py-2">{franchise ? `${money(plan.franchise_cap)} F` : "—"}</td>
                  <td className="px-3 py-2">{franchise ? pct(surplusRateFor(plan, platform)) : "—"}</td>
                  <td className="px-3 py-2">{franchise ? pct(surplusRateFor(plan, activated)) : "—"}</td>
                  <td className={`px-3 py-2 font-semibold ${now != null ? "text-red-700" : "text-[#1F5C2E]"}`}>
                    {lossLabel(now)}
                  </td>
                  <td className={`px-3 py-2 font-semibold ${next != null ? "text-red-700" : "text-[#1F5C2E]"}`}>
                    {lossLabel(next)}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      <div className="overflow-x-auto rounded-2xl border bg-white">
        <table className="w-full min-w-[900px] text-left text-sm">
          <caption className="px-3 pt-3 text-left text-xs text-[#4B5563]">
            Prix actuels. « Abo inclus » : marge par commande, abonnement mensuel réparti sur 10 ou 30 commandes.
          </caption>
          <thead className="bg-[#F7F4EE] text-xs uppercase text-[#4B5563]">
            <tr>
              <th className="px-3 py-2">Offre</th>
              <th className="px-3 py-2">Panier</th>
              <th className="px-3 py-2">Commission</th>
              <th className="px-3 py-2">Frais acheteur</th>
              <th className="px-3 py-2">Total payé</th>
              <th className="px-3 py-2">Agrégateur</th>
              <th className="px-3 py-2">Marge / commande</th>
              {platform.zeroLoss?.enabled ? <th className="px-3 py-2">Zéro perte (simulé)</th> : null}
              <th className="px-3 py-2">Abo inclus, 10 cmd</th>
              <th className="px-3 py-2">Abo inclus, 30 cmd</th>
            </tr>
          </thead>
          <tbody>
            {plans.flatMap((plan) =>
              baskets.map((amount) => {
                const row = marginAt(plan, amount, aggregator, platform)
                const a10 = amortizedMargin(row.gwa_net_margin, plan.monthly_fee, 10)
                const a30 = amortizedMargin(row.gwa_net_margin, plan.monthly_fee, 30)
                const tone = (v: number) => (v < 0 ? "text-red-700" : v < aggregator.alertBelow ? "text-amber-700" : "text-[#1F5C2E]")
                return (
                  <tr key={`${plan.id}-${amount}`} className="border-t">
                    <td className="px-3 py-2 font-medium">{plan.name}</td>
                    <td className="px-3 py-2">{money(amount)}</td>
                    <td className="px-3 py-2">{money(row.seller_commission)}</td>
                    <td className="px-3 py-2">{money(row.buyer_service_fee)}</td>
                    <td className="px-3 py-2">{money(row.total_amount)}</td>
                    <td className="px-3 py-2">{money(row.aggregator_fee)}</td>
                    <td className={`px-3 py-2 font-semibold ${tone(row.gwa_net_margin)}`}>
                      {money(row.gwa_net_margin)}
                      {row.gwa_net_margin < 0 ? " · perte" : row.margin_alert ? " · sous le seuil" : ""}
                    </td>
                    {platform.zeroLoss?.enabled ? (
                      <td className="px-3 py-2 text-xs" data-testid="zero-loss-adjustment">
                        {row.zero_loss_adjustment?.applied
                          ? `+${money(row.zero_loss_adjustment.raised_by)} (min ${money(row.zero_loss_adjustment.min_commission)})`
                          : "aucun ajustement"}
                      </td>
                    ) : null}
                    <td className={`px-3 py-2 ${tone(a10.perOrder)}`}>
                      {money(a10.perOrder)} <span className="text-xs text-[#6B7280]">({money(a10.monthly)} / mois)</span>
                    </td>
                    <td className={`px-3 py-2 ${tone(a30.perOrder)}`}>
                      {money(a30.perOrder)} <span className="text-xs text-[#6B7280]">({money(a30.monthly)} / mois)</span>
                    </td>
                  </tr>
                )
              }),
            )}
          </tbody>
        </table>
      </div>

      <div className="space-y-2">
        <p className="text-sm font-medium text-[#1F5C2E]">
          Avant / après activation de la règle « commission − 1 point » (simulation, aucun effet sur les prix réels)
        </p>
        <div className="overflow-x-auto rounded-2xl border bg-white">
          <table className="w-full min-w-[820px] text-left text-sm">
            <thead className="bg-[#F7F4EE] text-xs uppercase text-[#4B5563]">
              <tr>
                <th className="px-3 py-2">Offre</th>
                <th className="px-3 py-2">Panier</th>
                <th className="px-3 py-2">Commission actuelle</th>
                <th className="px-3 py-2">Commission après</th>
                <th className="px-3 py-2">Marge actuelle</th>
                <th className="px-3 py-2">Marge après</th>
                <th className="px-3 py-2">Écart</th>
              </tr>
            </thead>
            <tbody>
              {plans.flatMap((plan) =>
                baskets.map((amount) => {
                  const c = compareActivation(plan, amount, aggregator, platform)
                  const same = c.marginDelta === 0
                  return (
                    <tr key={`s-${plan.id}-${amount}`} className="border-t">
                      <td className="px-3 py-2 font-medium">{plan.name}</td>
                      <td className="px-3 py-2">{money(amount)}</td>
                      <td className="px-3 py-2">{money(c.current.seller_commission)}</td>
                      <td className="px-3 py-2">{money(c.activated.seller_commission)}</td>
                      <td className={`px-3 py-2 ${c.current.gwa_net_margin < 0 ? "text-red-700" : ""}`}>
                        {money(c.current.gwa_net_margin)}
                      </td>
                      <td className={`px-3 py-2 ${c.activated.gwa_net_margin < 0 ? "text-red-700" : ""}`}>
                        {money(c.activated.gwa_net_margin)}
                      </td>
                      <td className={`px-3 py-2 font-semibold ${same ? "text-[#6B7280]" : c.marginDelta > 0 ? "text-[#1F5C2E]" : "text-red-700"}`}>
                        {same ? "inchangé" : `${c.marginDelta > 0 ? "+" : ""}${money(c.marginDelta)}`}
                      </td>
                    </tr>
                  )
                }),
              )}
            </tbody>
          </table>
        </div>
        <p className="text-xs text-[#6B7280]">
          Règle : au-dessus du seuil, surplus = commission du palier − 1 point (plancher 0), producteurs et coopératives.
          La Fédération n’a pas de franchise : son prix ne change jamais. Seuils et plafonds inchangés.
        </p>
      </div>
    </div>
  )
}
