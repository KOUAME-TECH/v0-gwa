"use client"

import { useMemo, useState } from "react"
import { Input } from "@/components/ui/input"
import type { PricingPlanInput } from "@/lib/pricing/quote"
import { planCodeOf } from "@/lib/pricing/quote"
import {
  effectiveSurplusRate,
  gridGuardrails,
  ladder,
  latestVersion,
  recommendTier,
  switchThresholdsFor,
  switchVolume,
  type GridParams,
} from "@/lib/pricing/grid"
import { compareGrid, type AggregatorSettings, type PlatformPricing } from "@/lib/pricing/margin-simulator"

const BASKETS = [30_000, 100_000, 500_000, 1_000_000]
const money = (n: number) => new Intl.NumberFormat("fr-FR").format(Math.round(n))
const pct = (rate: number) => `${(rate * 100).toLocaleString("fr-FR", { maximumFractionDigits: 2 })} %`

/** Grille v2 (mode "grid", 089) : paramètres du pays, bascules, recommandation de palier, avant / après. */
export function GridV2Simulator({
  plans,
  aggregator,
  platform,
}: {
  plans: (PricingPlanInput & { id: string })[]
  aggregator: AggregatorSettings
  platform: PlatformPricing
}) {
  const grid: GridParams | null | undefined = platform.grid
  const countryCode = grid?.defaultCountry ?? grid?.countries[0]?.country_code ?? null
  const row = grid?.countries.find((c) => c.country_code === countryCode) ?? null
  // Version présentée : la plus récente du pays (v2 en brouillon tant qu'elle n'est pas activée).
  const country = grid && countryCode ? latestVersion(grid, countryCode) : null
  const [volume, setVolume] = useState(400_000)
  const guardrails = useMemo(
    () => (grid && countryCode && country ? gridGuardrails(grid, countryCode, country.version) : []),
    [grid, countryCode, country],
  )

  if (!grid || !row || !country || !countryCode) {
    return (
      <p className="rounded-2xl border bg-white p-4 text-sm text-[#6B7280]">
        Grille v2 indisponible : migration 089 non appliquée (aucun paramètre par pays).
      </p>
    )
  }
  const ladders = (["producer", "cooperative"] as const).map((target) => ({
    target,
    title: target === "producer" ? "Producteurs" : "Coopératives",
    tiers: ladder(grid, country.id, target),
  }))
  const simPlatform: PlatformPricing = { ...platform, country: countryCode, gridVersion: country.version }
  const inForce =
    platform.surplusMode === "grid" && country.status === "active" && country.effective_from != null && Date.parse(country.effective_from) <= Date.now()
  const label = (code: string) => {
    const plan = plans.find((p) => planCodeOf(p) === code)
    return plan?.displayName || plan?.name || code
  }

  return (
    <div className="space-y-4">
      <div className="rounded-2xl border bg-white p-4 text-sm">
        <p className="font-medium text-[#1F5C2E]">
          Grille {country.label} ({row.country_code}, {row.currency_code}, version {country.version}, {country.status}
          {country.effective_from
            ? `, effet le ${new Date(country.effective_from).toLocaleString("fr-FR", { timeZone: "Africa/Abidjan" })}`
            : ", sans date d’effet"}) :{" "}
          {inForce ? "EN VIGUEUR" : "pas en vigueur (simulation seulement, aucun effet sur les prix)"}
        </p>
        <p className="mt-1 text-[#374151]">
          Taux de l’offre jusqu’au seuil de franchise, taux de surplus au-delà, sans plafond. Plancher du surplus :{" "}
          <strong>{pct(country.surplus_floor)}</strong> (toujours &gt; 4,5 %). Frais acheteur :{" "}
          <strong>{money(country.buyer_service_fee_fixed)} F</strong>.
        </p>
        <p className={`mt-1 ${guardrails.length ? "text-red-700" : "text-[#1F5C2E]"}`}>
          Contrôles : {guardrails.length ? guardrails.join(" ; ") : "grille cohérente"}
        </p>
        <SwitchAlignment plans={plans} grid={grid} versionId={country.id} />
      </div>

      <div className="overflow-x-auto rounded-2xl border bg-white">
        <table className="w-full min-w-[760px] text-left text-sm">
          <caption className="px-3 pt-3 text-left text-xs text-[#4B5563]">
            Paramètres par palier et seuil de bascule mensuel (écart d’abonnement ÷ écart de taux).
          </caption>
          <thead className="bg-[#F7F4EE] text-xs uppercase text-[#4B5563]">
            <tr>
              <th className="px-3 py-2">Palier</th>
              <th className="px-3 py-2">Abo / mois</th>
              <th className="px-3 py-2">Taux</th>
              <th className="px-3 py-2">Seuil de franchise</th>
              <th className="px-3 py-2">Surplus au-delà</th>
              <th className="px-3 py-2">Bascule vers</th>
              <th className="px-3 py-2">Seuil (paramètre / calcul)</th>
            </tr>
          </thead>
          <tbody>
            {ladders.flatMap((l) =>
              l.tiers.map((t) => {
                const to = l.tiers.find((x) => x.plan_code === t.switch_to_plan_code)
                const computed = to ? switchVolume(t, to) : null
                return (
                  <tr key={t.plan_code} className="border-t">
                    <td className="px-3 py-2 font-medium">{label(t.plan_code)}</td>
                    <td className="px-3 py-2">{t.monthly_fee == null ? "Sur devis" : `${money(t.monthly_fee)} F`}</td>
                    <td className="px-3 py-2">{pct(t.base_rate)}</td>
                    <td className="px-3 py-2">{t.franchise_threshold == null ? "aucun" : `${money(t.franchise_threshold)} F`}</td>
                    <td className="px-3 py-2">
                      {t.franchise_threshold == null
                        ? `— (plancher ${pct(effectiveSurplusRate(t, country))})`
                        : pct(effectiveSurplusRate(t, country))}
                    </td>
                    <td className="px-3 py-2">{to ? label(to.plan_code) : t.quote_only ? "attribuée par un admin" : "—"}</td>
                    <td className="px-3 py-2">
                      {t.switch_threshold == null ? "—" : `${money(t.switch_threshold)} / ${computed == null ? "?" : money(computed)} F`}
                    </td>
                  </tr>
                )
              }),
            )}
          </tbody>
        </table>
      </div>

      <div className="rounded-2xl border bg-white p-4 text-sm">
        <label className="block max-w-xs text-xs text-[#4B5563]">
          Ventes mensuelles du vendeur (F)
          <Input className="mt-1" type="number" value={volume} onChange={(e) => setVolume(Number(e.target.value) || 0)} />
        </label>
        <ul className="mt-2 space-y-1">
          {ladders.map((l) => {
            const rec = recommendTier(l.tiers, volume)
            return (
              <li key={l.target}>
                {l.title} : palier recommandé <strong>{rec ? label(rec.plan_code) : "—"}</strong>
              </li>
            )
          })}
        </ul>
        <p className="mt-1 text-xs text-[#6B7280]">Une offre sur devis n’est jamais recommandée en libre-service.</p>
      </div>

      <div className="overflow-x-auto rounded-2xl border bg-white">
        <table className="w-full min-w-[820px] text-left text-sm">
          <caption className="px-3 pt-3 text-left text-xs text-[#4B5563]">
            Avant / après activation de la grille v2, par commande. Marge = commission + frais acheteur − agrégateur
            ({pct(aggregator.rate)} + {money(aggregator.fixed)} F sur le total payé), hors abonnement.
          </caption>
          <thead className="bg-[#F7F4EE] text-xs uppercase text-[#4B5563]">
            <tr>
              <th className="px-3 py-2">Palier</th>
              <th className="px-3 py-2">Panier</th>
              <th className="px-3 py-2">Commission actuelle</th>
              <th className="px-3 py-2">Commission v2</th>
              <th className="px-3 py-2">Écart</th>
              <th className="px-3 py-2">Marge v2</th>
            </tr>
          </thead>
          <tbody>
            {plans.flatMap((plan) =>
              BASKETS.map((amount) => {
                const c = compareGrid(plan, amount, aggregator, simPlatform)
                return (
                  <tr key={`g-${plan.id}-${amount}`} className="border-t">
                    <td className="px-3 py-2 font-medium">{plan.displayName || plan.name}</td>
                    <td className="px-3 py-2">{money(amount)}</td>
                    <td className="px-3 py-2">{money(c.current.seller_commission)}</td>
                    <td className="px-3 py-2">{money(c.activated.seller_commission)}</td>
                    <td className="px-3 py-2">{c.commissionDelta === 0 ? "inchangé" : `${c.commissionDelta > 0 ? "+" : ""}${money(c.commissionDelta)}`}</td>
                    <td className={`px-3 py-2 ${c.activated.gwa_net_margin < 0 ? "text-red-700" : ""}`}>{money(c.activated.gwa_net_margin)}</td>
                  </tr>
                )
              }),
            )}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function SwitchAlignment({
  plans,
  grid,
}: {
  plans: (PricingPlanInput & { id: string })[]
  grid: GridParams
  versionId: string
}) {
  const view = switchThresholdsFor(plans, grid)
  const fmt = (n: number | null) => (n == null ? "aucun" : `${money(n)} F`)
  const effectiveLabel =
    view.effective.source === "grid"
      ? `en vigueur (${view.effective.label ?? "grille"}) : Graine ${fmt(view.effective.thresholds.FREE)}, Coopérative ${fmt(view.effective.thresholds.COOP_START)}`
      : `en vigueur (pricing_plans, avant la date d'effet) : Graine ${fmt(view.effective.thresholds.FREE)}, Coopérative ${fmt(view.effective.thresholds.COOP_START)}`
  const scheduledLabel = view.scheduled
    ? ` ; programmé (${view.scheduled.label ?? "grille"}${view.scheduled.effective_from ? `, ${new Intl.DateTimeFormat("fr-FR", { timeZone: "Africa/Abidjan", dateStyle: "short" }).format(new Date(view.scheduled.effective_from))}` : ""}) : Graine ${fmt(view.scheduled.thresholds.FREE)}, Coopérative ${fmt(view.scheduled.thresholds.COOP_START)}`
    : ""
  return (
    <p className="mt-1 text-xs text-[#4B5563]">
      Seuils de bascule {effectiveLabel}
      {scheduledLabel}. Les lecteurs (bascule, reco, éditeur) suivent la version en vigueur, comme les devis.
    </p>
  )
}
