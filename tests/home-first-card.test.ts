import { beforeEach, describe, expect, it, vi } from "vitest"

const rows = vi.hoisted(() => ({ data: [] as unknown[], error: null as unknown }))
vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    from: () => {
      const q: Record<string, unknown> = {}
      for (const m of ["select", "eq", "order"]) q[m] = () => q
      q.limit = async () => rows
      return q
    },
  }),
}))

describe("getHomeFirstCard", () => {
  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://example.supabase.co")
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "anon-test")
    rows.error = null
  })

  it("prend le premier produit avec une photo https et expose le vendeur public", async () => {
    rows.data = [
      { id: "a", name: "Sans photo", price: 1, unit: "kg", images: ["data:x"], profiles: null },
      { id: "b", name: "Piment", price: 1500, unit: "kg", images: ["https://img.test/p.jpg"], profiles: { full_name: "Ama", avatar_url: null, city: "Abidjan" } },
    ]
    const { getHomeFirstCard } = await import("@/lib/catalog/home-first-card")
    const card = await getHomeFirstCard()
    expect(card).toMatchObject({ id: "b", name: "Piment", price: 1500, src: "https://img.test/p.jpg" })
    expect(card?.seller).toEqual({ name: "Ama", avatar: null, city: "Abidjan" })
  })

  it("retourne null sur erreur ou sans produit (le fil client prend le relais)", async () => {
    rows.data = []
    const { getHomeFirstCard } = await import("@/lib/catalog/home-first-card")
    expect(await getHomeFirstCard()).toBeNull()
    rows.error = { message: "boom" }
    expect(await getHomeFirstCard()).toBeNull()
  })
})
