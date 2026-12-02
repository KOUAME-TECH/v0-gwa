import { gridContext, gridParamsFromRows, type GridParams } from "@/lib/pricing/grid"
import { legacyTierPlanName, normalizeSurplusMode, type FranchiseSurplusMode } from "@/lib/pricing/quote"
import type { SubscriptionTier } from "@/lib/pricing/service-fee"

/** Client Supabase service_role (sous-ensemble utilisé ici, pour les tests). */
type AdminLike = { from: (table: string) => any }

export const GRID_COUNTRY_COLUMNS = "country_code, currency_code, country_aliases, is_active"
export const GRID_VERSION_COLUMNS =
  "id, country_code, version, label, status, effective_from, buyer_service_fee_fixed, buyer_service_fee_rate, surplus_floor"
export const GRID_TIER_COLUMNS =
  "grid_version_id, plan_code, target, rank, monthly_fee, base_rate, franchise_threshold, surplus_rate, switch_to_plan_code, switch_threshold, quote_only"

/** Mode lu comme le SQL : seule la chaîne exacte compte, tout le reste = legacy. */
export async function readSurplusMode(admin: AdminLike): Promise<FranchiseSurplusMode> {
  const { data } = await admin.from("platform_settings").select("key, value").eq("key", "franchise_surplus_mode").maybeSingle()
  return normalizeSurplusMode(data?.value)
}

/** Paramètres de la 089 ; null si la migration n'est pas appliquée ou si les tables sont vides. */
export async function loadGridParams(admin: AdminLike): Promise<GridParams | null> {
  const [countries, versions, tiers, def] = await Promise.all([
    admin.from("pricing_country_settings").select(GRID_COUNTRY_COLUMNS),
    admin.from("pricing_grid_versions").select(GRID_VERSION_COLUMNS),
    admin.from("pricing_grid_tiers").select(GRID_TIER_COLUMNS),
    admin.from("platform_settings").select("key, value").eq("key", "pricing_default_country").maybeSingle(),
  ])
  if (countries?.error || versions?.error || tiers?.error) return null
  return gridParamsFromRows(countries?.data, versions?.data, tiers?.data, def?.data?.value)
}

/**
 * Offres « sur devis » (Fédération) : jamais en libre-service quand la grille v2 est active ET en vigueur.
 * Renvoie les paliers d'abonnement concernés pour ce vendeur (vide en legacy : comportement actuel).
 */
export async function quoteOnlyTiersFor(
  admin: AdminLike,
  seller: { user_type?: string | null; country?: string | null },
): Promise<SubscriptionTier[]> {
  if ((await readSurplusMode(admin)) !== "grid") return []
  const params = await loadGridParams(admin)
  if (!params) return []
  const tiers: SubscriptionTier[] = ["starter", "pro", "enterprise"]
  return tiers.filter((tier) => {
    const ctx = gridContext(params, legacyTierPlanName(seller.user_type, tier), seller.country)
    return ctx?.tier.quote_only === true
  })
}

/** Une offre donnée (code) est-elle sur devis pour ce vendeur, grille v2 active ? */
export async function isQuoteOnlyPlan(admin: AdminLike, planCode: string, country?: string | null): Promise<boolean> {
  if ((await readSurplusMode(admin)) !== "grid") return false
  const params = await loadGridParams(admin)
  return gridContext(params, planCode, country)?.tier.quote_only === true
}
