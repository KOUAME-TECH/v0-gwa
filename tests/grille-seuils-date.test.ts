import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { gridParamsFromRows, type GridParams } from "@/lib/pricing/grid"

const COUNTRY_ROWS = [{ country_code: "CI", currency_code: "XOF", country_aliases: ["ci"], is_active: true }]
const T = (
  plan_code: string,
  target: string,
  rank: number,
  monthly_fee: number | null,
  base_rate: string,
  switch_to: string | null,
  switch_threshold: number | null,
) => ({
  grid_version_id: "g2",
  plan_code,
  target,
  rank,
  monthly_fee,
  base_rate,
  franchise_threshold: 0,
  surplus_rate: "0.080000",
  switch_to_plan_code: switch_to,
  switch_threshold,
  quote_only: false,
})
const TIER_ROWS = [
  T("FREE", "producer", 1, 0, "0.090000", "STARTER", 300_000),
  T("STARTER", "producer", 2, 3_000, "0.080000", "PRO", 500_000),
  T("PRO", "producer", 3, 8_000, "0.070000", null, null),
  T("COOP_START", "cooperative", 1, 8_000, "0.070000", "COOP_PRO", 1_200_000),
  T("COOP_PRO", "cooperative", 2, 20_000, "0.060000", null, null),
]

const CURRENT = {
  id: "p-free",
  code: "FREE",
  name: "Graine",
  target: "producer",
  switch_threshold: 250_000,
  next_plan_id: "p-starter",
  is_active: true,
}
const NEXT = { id: "p-starter", code: "STARTER", name: "Pousse", target: "producer", is_active: true }

const state = {
  mode: "grid" as string,
  effectiveFrom: "2099-01-01T00:00:00.000Z",
  volume: 280_000,
  lastEq: { column: "", value: "" as string },
}

function grid(): GridParams {
  const versions = [
    {
      id: "g2",
      country_code: "CI",
      version: 2,
      label: "v2",
      status: "active",
      effective_from: state.effectiveFrom,
      buyer_service_fee_fixed: 250,
      buyer_service_fee_rate: "0.000000",
      surplus_floor: "0.050000",
    },
  ]
  return gridParamsFromRows(COUNTRY_ROWS, versions, TIER_ROWS, "CI") as GridParams
}

vi.mock("@/lib/pricing/grid-server", () => ({
  readSurplusMode: async () => state.mode,
  loadGridParams: async () => grid(),
}))

function table(name: string) {
  const b: Record<string, unknown> = {}
  const chain = () => b
  for (const m of ["select", "in", "or", "order", "limit", "gte", "ilike"]) b[m] = chain
  b.eq = (column: string, value: string) => {
    state.lastEq = { column, value }
    return b
  }
  b.insert = async () => ({ error: { code: "23505" } })
  b.maybeSingle = async () => {
    if (name === "profiles") {
      return { data: { pricing_plan_id: "p-free", user_type: "producer", country: "ci" }, error: null }
    }
    if (name === "pricing_plans") {
      const value = state.lastEq.value
      if (value === "p-free" || value === "FREE") return { data: CURRENT, error: null }
      if (value === "p-starter" || value === "STARTER") return { data: NEXT, error: null }
      return { data: null, error: null }
    }
    return { data: null, error: null }
  }
  b.then = (resolve: (v: unknown) => unknown) =>
    Promise.resolve({
      data: name === "orders" ? [{ subtotal: state.volume }] : [],
      error: null,
    }).then(resolve)
  return b
}

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ from: table }) }))

describe("evaluatePlanSwitch : seuils à la date d'effet (pas au lancement)", () => {
  beforeEach(() => {
    state.mode = "grid"
    state.effectiveFrom = "2099-01-01T00:00:00.000Z"
    state.volume = 280_000
  })

  it("avant la date d'effet : seuil catalogué 250 000, 280 000 F de ventes → éligible à Pousse", async () => {
    const { evaluatePlanSwitch } = await import("@/lib/pricing/switch")
    const status = await evaluatePlanSwitch("seller-1", new Date("2026-12-02T12:00:00Z"))
    expect(status).toMatchObject({
      eligible: true,
      threshold: 250_000,
      volume_fcfa: 280_000,
      current_plan: "Graine",
      next_plan: { id: "p-starter", name: "Pousse" },
    })
  })

  it("après la date d'effet : seuil grille 300 000, 280 000 F de ventes → pas encore éligible", async () => {
    state.effectiveFrom = "2026-12-01T00:00:00.000Z"
    const { evaluatePlanSwitch } = await import("@/lib/pricing/switch")
    const status = await evaluatePlanSwitch("seller-1", new Date("2026-12-02T12:00:00Z"))
    expect(status).toMatchObject({
      eligible: false,
      threshold: 300_000,
      volume_fcfa: 280_000,
      current_plan: "Graine",
      next_plan: null,
    })
  })

  it("après la date d'effet : 400 000 F de ventes → éligible à Pousse (seuil 300 000)", async () => {
    state.effectiveFrom = "2026-12-01T00:00:00.000Z"
    state.volume = 400_000
    const { evaluatePlanSwitch } = await import("@/lib/pricing/switch")
    const status = await evaluatePlanSwitch("seller-1", new Date("2026-12-02T12:00:00Z"))
    expect(status).toMatchObject({
      eligible: true,
      threshold: 300_000,
      volume_fcfa: 400_000,
      next_plan: { id: "p-starter", name: "Pousse" },
    })
  })

  it("legacy : le seuil reste celui de pricing_plans même si une version est en vigueur", async () => {
    state.mode = "legacy"
    state.effectiveFrom = "2026-12-01T00:00:00.000Z"
    state.volume = 280_000
    const { evaluatePlanSwitch } = await import("@/lib/pricing/switch")
    const status = await evaluatePlanSwitch("seller-1", new Date("2026-12-02T12:00:00Z"))
    expect(status).toMatchObject({ eligible: true, threshold: 250_000 })
  })
})
