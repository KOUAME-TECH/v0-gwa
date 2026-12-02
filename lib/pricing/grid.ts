/**
 * Grille tarifaire v2 (mode "grid" de franchise_surplus_mode, migration 089).
 * Même calcul que `gwa_quote_pricing` en mode grid : aucune valeur tarifaire en dur, tout vient de
 * pricing_country_settings, pricing_grid_versions et pricing_grid_tiers (par pays et par version), lus côté serveur.
 *
 * commission(P) = round(min(P, T) × taux de l'offre) + round(max(P − T, 0) × surplus effectif)
 *   T = seuil de franchise du palier (null = pas de seuil : taux de l'offre sur tout le panier) ;
 *   surplus effectif = max(surplus du palier ?? plancher, plancher du pays) ; plus de plafond fixe.
 */
import type { PricingQuote, PricingTarget } from "@/lib/pricing/quote"

/** Miroir de la contrainte CHECK de la 089 : le plancher doit être STRICTEMENT au-dessus de cette valeur. */
export const SURPLUS_FLOOR_EXCLUSIVE_MIN = 0.045

/** Pays (pricing_country_settings). */
export type GridCountryRow = {
  country_code: string
  currency_code: string
  country_aliases: string[]
  is_active: boolean
}

/** Version de grille d'un pays (pricing_grid_versions) ; en vigueur = active, effective_from <= date, la plus récente. */
export type GridVersion = {
  id: string
  country_code: string
  version: number
  label: string
  status: "draft" | "active" | "retired"
  effective_from: string | null
  buyer_service_fee_fixed: number
  buyer_service_fee_rate: number
  surplus_floor: number
}

/** Pays + version retenue : tout ce qu'il faut pour un devis. */
export type GridCountry = {
  country_code: string
  currency_code: string
  grid_version: number
  grid_label: string
  grid_version_id: string
  buyer_service_fee_fixed: number
  buyer_service_fee_rate: number
  surplus_floor: number
}

export type GridTier = {
  grid_version_id: string
  plan_code: string
  target: PricingTarget
  rank: number
  /** null = sur devis. */
  monthly_fee: number | null
  base_rate: number
  /** null = pas de seuil de franchise. */
  franchise_threshold: number | null
  /** null = plancher de la version. */
  surplus_rate: number | null
  switch_to_plan_code: string | null
  switch_threshold: number | null
  quote_only: boolean
}

export type GridParams = {
  countries: GridCountryRow[]
  versions: GridVersion[]
  tiers: GridTier[]
  /** platform_settings.pricing_default_country (null = absent : repli legacy hors pays reconnu). */
  defaultCountry: string | null
}

/** Choix de version : `version` (simulation, quel que soit le statut) ou version en vigueur à `at` (défaut : maintenant). */
export type GridSelector = { at?: Date; version?: number | null }

export type GridQuote = PricingQuote & {
  pricing_mode: "grid"
  country_code: string
  currency_code: string
  grid_version: number
  grid_label: string
  franchise_threshold: number | null
  surplus_rate_applied: number | null
  quote_only: boolean
}

const num = (v: unknown, fallback = 0): number => {
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}
const numOrNull = (v: unknown): number | null => (v == null || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null)

/** ROUND(montant × taux) Postgres (demi supérieur), en micro-unités entières : aucun écart flottant. */
export function roundRateAmount(amount: number, rate: number): number {
  const a = Math.max(0, Math.round(num(amount)))
  const micro = Math.round(num(rate) * 1_000_000)
  return Math.floor((a * micro + 500_000) / 1_000_000)
}

export function effectiveSurplusRate(tier: Pick<GridTier, "surplus_rate">, country: { surplus_floor: number }): number {
  const floor = num(country.surplus_floor)
  return Math.max(tier.surplus_rate == null ? floor : num(tier.surplus_rate), floor)
}

export function quoteGrid(tier: GridTier, country: GridCountry, productPrice: number): GridQuote {
  const price = Math.round(Math.max(0, num(productPrice)))
  const threshold = tier.franchise_threshold
  const rate = effectiveSurplusRate(tier, country)
  const franchiseApplied = threshold != null && price > threshold
  const commission = franchiseApplied
    ? roundRateAmount(threshold, tier.base_rate) + roundRateAmount(price - threshold, rate)
    : roundRateAmount(price, tier.base_rate)
  const buyerFee = Math.round(num(country.buyer_service_fee_fixed)) + roundRateAmount(price, country.buyer_service_fee_rate)
  return {
    product_price: price,
    commission_rate_applied: num(tier.base_rate),
    seller_commission: commission,
    franchise_applied: franchiseApplied,
    buyer_service_fee: buyerFee,
    seller_net_amount: price - commission,
    total_amount: price + buyerFee,
    pricing_mode: "grid",
    country_code: country.country_code,
    currency_code: country.currency_code,
    grid_version: country.grid_version,
    grid_label: country.grid_label,
    franchise_threshold: threshold,
    surplus_rate_applied: franchiseApplied ? rate : null,
    quote_only: tier.quote_only,
  }
}

/** Même normalisation que gwa_pricing_country : minuscules, espaces retirés, apostrophe typographique → droite. */
export function normalizeCountryInput(raw: unknown): string {
  return String(raw ?? "").replace(/’/g, "'").trim().toLowerCase()
}

export function resolveCountry(raw: unknown, params: Pick<GridParams, "countries" | "defaultCountry">): string | null {
  const v = normalizeCountryInput(raw)
  if (v) {
    const match = params.countries
      .filter((c) => c.is_active && (c.country_code.toLowerCase() === v || c.country_aliases.includes(v)))
      .sort((a, b) => a.country_code.localeCompare(b.country_code))[0]
    if (match) return match.country_code
  }
  return params.defaultCountry
}

/** Version d'un pays : celle demandée (simulation) ou celle en vigueur à la date (même règle que le SQL). */
export function versionFor(params: GridParams, countryCode: string, selector?: GridSelector): GridVersion | null {
  const mine = params.versions.filter((v) => v.country_code === countryCode)
  if (selector?.version != null) return mine.find((v) => v.version === selector.version) ?? null
  const at = (selector?.at ?? new Date()).getTime()
  return (
    mine
      .filter((v) => v.status === "active" && v.effective_from != null && Date.parse(v.effective_from) <= at)
      .sort((a, b) => Date.parse(b.effective_from as string) - Date.parse(a.effective_from as string))[0] ?? null
  )
}

/** Palier, pays et version pour une offre ; null = pas de grille (le SQL repasse alors au bloc historique). */
export function gridContext(
  params: GridParams | null | undefined,
  planCode: string,
  countryRaw?: unknown,
  selector?: GridSelector,
): { tier: GridTier; country: GridCountry } | null {
  if (!params) return null
  const code = resolveCountry(countryRaw, params)
  const row = params.countries.find((c) => c.country_code === code && c.is_active)
  if (!row) return null
  const v = versionFor(params, row.country_code, selector)
  if (!v) return null
  const tier = params.tiers.find((t) => t.grid_version_id === v.id && t.plan_code === planCode)
  if (!tier) return null
  return {
    tier,
    country: {
      country_code: row.country_code,
      currency_code: row.currency_code,
      grid_version: v.version,
      grid_label: v.label,
      grid_version_id: v.id,
      buyer_service_fee_fixed: v.buyer_service_fee_fixed,
      buyer_service_fee_rate: v.buyer_service_fee_rate,
      surplus_floor: v.surplus_floor,
    },
  }
}

/** Dernière version (numéro le plus haut) d'un pays : celle que le simulateur présente « après activation ». */
export function latestVersion(params: GridParams, countryCode: string): GridVersion | null {
  return params.versions.filter((v) => v.country_code === countryCode).sort((a, b) => b.version - a.version)[0] ?? null
}

/** Première version active datée dans le futur (valeur programmée, pas encore en vigueur). */
export function scheduledVersion(params: GridParams, countryCode: string, at: Date = new Date()): GridVersion | null {
  const t = at.getTime()
  return (
    params.versions
      .filter((v) => v.country_code === countryCode && v.status === "active" && v.effective_from != null && Date.parse(v.effective_from) > t)
      .sort((a, b) => Date.parse(a.effective_from as string) - Date.parse(b.effective_from as string))[0] ?? null
  )
}

export type SwitchThresholdSnapshot = {
  source: "grid" | "pricing_plans"
  version: number | null
  label: string | null
  effective_from: string | null
  thresholds: Record<string, number | null>
}

export type SwitchThresholdView = {
  effective: SwitchThresholdSnapshot
  scheduled: SwitchThresholdSnapshot | null
}

function thresholdsFromPlans(plans: { code?: string | null; name?: string | null; switch_threshold: number | null }[]): Record<string, number | null> {
  return Object.fromEntries(plans.map((p) => [String(p.code || p.name || ""), p.switch_threshold ?? null]))
}

function thresholdsFromVersion(params: GridParams, version: GridVersion, fallback: Record<string, number | null>): Record<string, number | null> {
  const out = { ...fallback }
  for (const t of params.tiers.filter((t) => t.grid_version_id === version.id)) out[t.plan_code] = t.switch_threshold
  return out
}

function snapshotFromVersion(params: GridParams, version: GridVersion, fallback: Record<string, number | null>): SwitchThresholdSnapshot {
  return {
    source: "grid",
    version: version.version,
    label: version.label,
    effective_from: version.effective_from,
    thresholds: thresholdsFromVersion(params, version, fallback),
  }
}

/**
 * Seuils de bascule en vigueur à l'instant t (même résolveur que les devis) et, s'il y en a une, valeur programmée.
 * Sans version en vigueur : on lit pricing_plans (legacy / avant la date d'effet).
 */
export function switchThresholdsFor(
  plans: { code?: string | null; name?: string | null; switch_threshold: number | null }[],
  params: GridParams | null | undefined,
  countryRaw?: unknown,
  at: Date = new Date(),
): SwitchThresholdView {
  const fromPlans = thresholdsFromPlans(plans)
  const country = params ? resolveCountry(countryRaw, params) : null
  const inForce = country && params ? versionFor(params, country, { at }) : null
  const scheduled = country && params ? scheduledVersion(params, country, at) : null
  return {
    effective: inForce && params
      ? snapshotFromVersion(params, inForce, fromPlans)
      : { source: "pricing_plans", version: null, label: null, effective_from: null, thresholds: fromPlans },
    scheduled: scheduled && params ? snapshotFromVersion(params, scheduled, fromPlans) : null,
  }
}

/**
 * Overlay utilisé par evaluatePlanSwitch : en mode grid, uniquement la version déjà en vigueur.
 * Avant la date d'effet, on reste sur pricing_plans (250 000 / 1 000 000).
 */
export function switchFromEffectiveGrid(
  loaded: { code?: string | null; name: string; switch_threshold: number | null; next_plan_id: string | null },
  mode: string,
  params: GridParams | null | undefined,
  countryRaw?: unknown,
  at?: Date,
): { switch_threshold: number | null; nextCode: string | null; nextId: string | null; source: "grid" | "pricing_plans" } {
  if (mode === "grid") {
    const ctx = gridContext(params, loaded.code || loaded.name, countryRaw, { at })
    if (ctx) {
      return {
        switch_threshold: ctx.tier.switch_threshold,
        nextCode: ctx.tier.switch_to_plan_code,
        nextId: null,
        source: "grid",
      }
    }
  }
  return {
    switch_threshold: loaded.switch_threshold,
    nextCode: null,
    nextId: loaded.next_plan_id,
    source: "pricing_plans",
  }
}

/**
 * Seuil de bascule mensuel (GMV vendue dans le mois) : écart d'abonnement ÷ écart de taux de l'offre.
 * Source unique de la v2 en vigueur : pricing_grid_tiers.switch_threshold (vérifié égal au calcul).
 * pricing_plans.switch_threshold en est dérivé seulement quand la date d'effet est déjà atteinte.
 * null si non calculable (offre sur devis, taux non décroissant).
 */
export function switchVolume(from: GridTier, to: GridTier): number | null {
  if (from.monthly_fee == null || to.monthly_fee == null) return null
  const microGap = Math.round(num(from.base_rate) * 1_000_000) - Math.round(num(to.base_rate) * 1_000_000)
  if (microGap <= 0) return null
  return Math.round(((to.monthly_fee - from.monthly_fee) * 1_000_000) / microGap)
}

export function ladder(params: GridParams, versionId: string, target: PricingTarget): GridTier[] {
  return params.tiers
    .filter((t) => t.grid_version_id === versionId && t.target === target)
    .sort((a, b) => a.rank - b.rank)
}

/**
 * Palier recommandé pour un volume mensuel : on monte tant que le volume atteint le seuil de bascule
 * du palier courant. Une offre sur devis n'est jamais recommandée en libre-service.
 */
export function recommendTier(tiers: GridTier[], monthlyVolume: number): GridTier | null {
  const byCode = new Map(tiers.map((t) => [t.plan_code, t]))
  let current = [...tiers].sort((a, b) => a.rank - b.rank).find((t) => !t.quote_only) ?? null
  const seen = new Set<string>()
  while (current && current.switch_to_plan_code && current.switch_threshold != null && !seen.has(current.plan_code)) {
    seen.add(current.plan_code)
    const next = byCode.get(current.switch_to_plan_code)
    if (!next || next.quote_only || monthlyVolume < current.switch_threshold) break
    current = next
  }
  return current
}

/** Contrôles de cohérence (miroir de gwa_pricing_grid_check). Liste vide = grille valide. */
export function gridGuardrails(params: GridParams, countryCode: string, version: number): string[] {
  const errors: string[] = []
  if (!params.countries.some((c) => c.country_code === countryCode)) return ["pays absent"]
  const country = versionFor(params, countryCode, { version })
  if (!country) return ["version absente"]
  if (!(country.surplus_floor > SURPLUS_FLOOR_EXCLUSIVE_MIN)) errors.push("plancher ≤ 4,5 %")
  for (const target of ["producer", "cooperative"] as PricingTarget[]) {
    const steps = ladder(params, country.id, target)
    steps.forEach((tier, i) => {
      const eff = effectiveSurplusRate(tier, country)
      if (eff > tier.base_rate) errors.push(`surplus effectif au-dessus du taux de l'offre : ${tier.plan_code}`)
      if (tier.surplus_rate != null && tier.surplus_rate < country.surplus_floor) errors.push(`surplus sous le plancher : ${tier.plan_code}`)
      const next = steps[i + 1]
      if (next && next.base_rate >= tier.base_rate) errors.push(`taux non décroissant : ${tier.plan_code} → ${next.plan_code}`)
      if (tier.switch_to_plan_code) {
        const to = steps.find((t) => t.plan_code === tier.switch_to_plan_code)
        if (!to) errors.push(`bascule vers un palier absent : ${tier.plan_code}`)
        else if (to.quote_only) errors.push(`bascule automatique vers une offre sur devis : ${tier.plan_code}`)
        else {
          const computed = switchVolume(tier, to)
          if (computed == null || tier.switch_threshold == null || Math.abs(computed - tier.switch_threshold) > 1)
            errors.push(`seuil de bascule ≠ abonnement / écart de taux : ${tier.plan_code}`)
        }
      }
    })
  }
  return errors
}

export function gridParamsFromRows(
  countries: Record<string, unknown>[] | null | undefined,
  versions: Record<string, unknown>[] | null | undefined,
  tiers: Record<string, unknown>[] | null | undefined,
  defaultCountry: unknown,
): GridParams | null {
  if (!countries?.length || !versions?.length || !tiers?.length) return null
  const status = (v: unknown): GridVersion["status"] => (v === "active" || v === "retired" ? v : "draft")
  return {
    countries: countries.map((c) => ({
      country_code: String(c.country_code),
      currency_code: String(c.currency_code),
      country_aliases: Array.isArray(c.country_aliases) ? c.country_aliases.map(String) : [],
      is_active: c.is_active === true,
    })),
    versions: versions.map((v) => ({
      id: String(v.id),
      country_code: String(v.country_code),
      version: num(v.version),
      label: String(v.label ?? `v${v.version}`),
      status: status(v.status),
      effective_from: v.effective_from == null ? null : String(v.effective_from),
      buyer_service_fee_fixed: num(v.buyer_service_fee_fixed),
      buyer_service_fee_rate: num(v.buyer_service_fee_rate),
      surplus_floor: num(v.surplus_floor),
    })),
    tiers: tiers.map((t) => ({
      grid_version_id: String(t.grid_version_id),
      plan_code: String(t.plan_code),
      target: t.target === "cooperative" ? "cooperative" : "producer",
      rank: num(t.rank),
      monthly_fee: numOrNull(t.monthly_fee),
      base_rate: num(t.base_rate),
      franchise_threshold: numOrNull(t.franchise_threshold),
      surplus_rate: numOrNull(t.surplus_rate),
      switch_to_plan_code: t.switch_to_plan_code == null ? null : String(t.switch_to_plan_code),
      switch_threshold: numOrNull(t.switch_threshold),
      quote_only: t.quote_only === true,
    })),
    defaultCountry: typeof defaultCountry === "string" && defaultCountry ? defaultCountry : null,
  }
}
