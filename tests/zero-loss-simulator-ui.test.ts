import { describe, expect, it, vi } from "vitest"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { marginAt, lossPoint, platformPricingFromRows, type PlatformPricing } from "@/lib/pricing/margin-simulator"
import type { PricingPlanInput } from "@/lib/pricing/quote"
import { MarginSimulatorTables } from "@/components/admin/margin-simulator-tables"

const plan = (code: string, name: string, target: "producer" | "cooperative", fee: number, rate: number, thr: number, cap: number): PricingPlanInput & { id: string } => ({
  id: code, name, code, displayName: name, target, monthly_fee: fee, commission_rate: rate, buyer_service_fee_fixed: 0, buyer_service_fee_rate: 0,
  franchise_threshold: thr, franchise_cap: cap, switch_threshold: null,
})
const PLANS = [
  plan("FREE", "Graine", "producer", 0, 0.09, 133_000, 12_000),
  plan("PRO", "Récolte", "producer", 8_000, 0.07, 642_000, 45_000),
  plan("COOP_ENTERPRISE", "Fédération", "cooperative", 0, 0.05, 0, 0),
]
const AGG = { rate: 0.03, fixed: 100, alertBelow: 2000 }
const rows = (withPayout: boolean) => [
  { key: "buyer_service_fee_fixed", value: 250 },
  { key: "franchise_surplus_rate", value: 0.02 },
  { key: "franchise_surplus_mode", value: "legacy" },
  ...(withPayout ? [{ key: "payout_fee_cost", value: 300 }] : []),
]
const withZl = (p: PlatformPricing): PlatformPricing => ({
  ...p,
  zeroLoss: { enabled: true, aggregatorRate: 0.03, aggregatorFixed: 100, payoutFeeCost: Number(p.payoutFeeCost) },
})
const html = (platform: PlatformPricing) =>
  renderToStaticMarkup(createElement(MarginSimulatorTables, { plans: PLANS, aggregator: AGG, platform, basket: 100_000 }))

describe("marge par commande : payout déduit", () => {
  it("retranche le payout (300 F) quand le réglage existe, et expose payout_fee", () => {
    const withPayout = marginAt(PLANS[0], 500_000, AGG, platformPricingFromRows(rows(true)))
    const without = marginAt(PLANS[0], 500_000, AGG, platformPricingFromRows(rows(false)))
    expect(withPayout.gwa_net_margin).toBe(without.gwa_net_margin - 300)
    expect(withPayout.payout_fee).toBe(300)
    expect("payout_fee" in without).toBe(false)
  })

  it("avec zéro perte + payout : la marge par commande n'est jamais négative (35 prix × 3 offres)", () => {
    const p = withZl(platformPricingFromRows(rows(true)))
    for (const pl of PLANS) {
      for (const price of [0, 1, 499, 30_000, 133_001, 500_000, 642_001, 1_000_000, 10_000_000]) {
        const m = marginAt(pl, price, AGG, p)
        if (m.zero_loss_adjustment?.infeasible) continue
        expect(m.gwa_net_margin).toBeGreaterThanOrEqual(0)
      }
    }
  })

  it("le point de perte arrive plus tôt quand le payout est déduit", () => {
    const a = lossPoint(PLANS[1], AGG, platformPricingFromRows(rows(false)))
    const b = lossPoint(PLANS[1], AGG, platformPricingFromRows(rows(true)))
    expect(b == null || a == null || b <= a).toBe(true)
    expect(b).toBe(0) // 250 − payin(100+) − 300 < 0 dès le 1er franc
  })
})

describe("revue Copilot #88", () => {
  it("1 F (frais acheteur 250, pay-in 3 % + 100, payout 300) : devis irréalisable signalé, net vendeur jamais négatif", () => {
    const m = marginAt(PLANS[0], 1, AGG, withZl(platformPricingFromRows(rows(true))))
    expect(m.zero_loss_adjustment).toMatchObject({ infeasible: true, applied: false, min_commission: 158 })
    expect(m.seller_net_amount).toBeGreaterThanOrEqual(0)
  })

  it("payout fourni seulement dans zeroLoss : la marge affichée le déduit (= margin_after), payout_fee exposé", () => {
    const union = plan("COOP_PRO", "Union", "cooperative", 20_000, 0.06, 1_000_000, 60_000)
    const agg = { rate: 0.06, fixed: 100, alertBelow: 2000 }
    const p: PlatformPricing = {
      ...platformPricingFromRows(rows(false)),
      zeroLoss: { enabled: true, aggregatorRate: 0.06, aggregatorFixed: 100, payoutFeeCost: 300 },
    }
    const m = marginAt(union, 100_000, agg, p)
    expect(m.payout_fee).toBe(300)
    expect(m.gwa_net_margin).toBe(m.zero_loss_adjustment!.margin_after)
  })
})

describe("tableaux du simulateur (rendu serveur)", () => {
  const base = platformPricingFromRows(rows(true))

  it("case décochée : aucune mention « simulé »", () => {
    const h = html(base)
    expect(h).not.toContain("simulé")
    expect(h).not.toContain("SIMULÉ")
    expect(h).not.toContain("zero-loss-simulated-banner")
  })

  it("case cochée : bandeau SIMULÉ, colonnes Commission et « commission − 1 point » marquées simulées", () => {
    const h = html(withZl(base))
    expect(h).toContain("zero-loss-simulated-banner")
    expect(h).toContain("Commission (simulée)")
    expect(h).toContain("Marge / commande (simulée)")
    expect(h).toContain("Commission actuelle (simulée)")
    expect(h).toContain("Commission après (simulée)")
    expect(h).toContain("zéro perte SIMULÉ appliqué aux deux côtés")
    // une cellule de commission relevée porte la mention « simulé »
    expect(h).toMatch(/<span class="ml-1 text-xs text-amber-700">simulé<\/span>/)
  })

  it("case cochée : un petit panier irréalisable est signalé « irréalisable »", () => {
    const h = renderToStaticMarkup(createElement(MarginSimulatorTables, { plans: PLANS, aggregator: AGG, platform: withZl(base), basket: 1 }))
    expect(h).toContain('data-testid="zero-loss-infeasible"')
    expect(h).toContain("irréalisable")
  })

  it("clé payout_fee_cost absente : erreur visible, jamais de repli silencieux à 0", () => {
    const h = html(platformPricingFromRows(rows(false)))
    expect(h).toContain('data-testid="payout-missing"')
    expect(h).toContain("payout_fee_cost")
    expect(h).toContain("absent (non déduit)")
    expect(html(base)).not.toContain("payout-missing")
  })
})

describe("page admin pricing", () => {
  const page = readFileSync(join(__dirname, "..", "app", "admin", "pricing", "page.tsx"), "utf8")
  it("pas de repli silencieux à 0 sur payoutFeeCost, case réservée au super_admin confirmé par le serveur", () => {
    expect(page).not.toMatch(/payoutFeeCost\s*\?\?\s*0/)
    expect(page).toContain("can_simulate_zero_loss === true")
    expect(page).toMatch(/\{canSimulateZeroLoss \? \(\s*<label/)
    expect(page).toContain("const zeroLossActive = zeroLossSim && canSimulateZeroLoss && !payoutMissing")
  })
  it("plus aucune mention de la migration 093 dans le code zéro perte (c'est la 094)", () => {
    for (const f of ["lib/pricing/quote.ts", "lib/pricing/zero-loss.ts", "lib/pricing/margin-simulator.ts", "components/admin/margin-simulator-tables.tsx", "app/admin/pricing/page.tsx"]) {
      expect(readFileSync(join(__dirname, "..", f), "utf8")).not.toMatch(/\b093\b/)
    }
  })
})

describe("GET /api/admin/pricing : can_simulate_zero_loss", () => {
  const run = async (role: string) => {
    vi.resetModules()
    const chain: Record<string, unknown> = {}
    const q = () => chain
    Object.assign(chain, {
      select: q, order: q, eq: q, in: q, limit: q,
      maybeSingle: async () => ({ data: {}, error: null }),
      then: (res: (v: unknown) => void) => res({ data: [], error: null }),
    })
    vi.doMock("@/lib/auth/require-admin", () => ({
      requireAdminSection: async () => ({ isAdmin: true, user: { id: "u" }, role: { role }, admin: { from: () => chain } }),
    }))
    vi.doMock("@/lib/pricing/grid-server", () => ({ loadGridParams: async () => null }))
    const { GET } = await import("@/app/api/admin/pricing/route")
    return (await GET()).json()
  }
  it("true pour super_admin seulement", async () => {
    expect((await run("super_admin")).can_simulate_zero_loss).toBe(true)
    for (const r of ["finance_admin", "admin", "support"]) expect((await run(r)).can_simulate_zero_loss).toBe(false)
  })
})
