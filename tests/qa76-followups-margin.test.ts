import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

vi.mock("server-only", () => ({}))

const state = { isAdmin: true, user: { id: "a1" } as { id: string } | null, rateOk: true, settings: true, throwGate: false }

vi.mock("@/lib/auth/require-admin", () => ({
  requireAdminSection: async () => {
    if (state.throwGate) throw new Error("boom gate")
    return {
      isAdmin: state.isAdmin,
      user: state.user,
      error: state.isAdmin ? undefined : "Accès refusé",
      admin: {
        from: (table: string) => {
          const q: any = {
            select: () => q,
            eq: () => q,
            gte: () => q,
            order: () => q,
            limit: () => q,
            maybeSingle: async () => ({
              data: table === "pricing_settings" && state.settings ? { aggregator_rate: 0.03, aggregator_fixed: 100, margin_alert_fcfa: 2000 } : null,
              error: null,
            }),
            then: (res: any) => res({ data: [], error: null }),
          }
          return q
        },
      },
    }
  },
}))
vi.mock("@/lib/security/rate-limiter", () => ({
  checkRateLimit: async () => ({ success: state.rateOk }),
}))

const NO_STORE = "private, no-store"
const get = () => new NextRequest("https://gwa.test/api/admin/margin-alerts")

describe("GET /api/admin/margin-alerts : Cache-Control private, no-store sur toutes les réponses", () => {
  beforeEach(() => {
    Object.assign(state, { isAdmin: true, user: { id: "a1" }, rateOk: true, settings: true, throwGate: false })
    vi.spyOn(console, "error").mockImplementation(() => {})
  })

  it("429, 401, 403, 503, 200 et 500", async () => {
    const { GET } = await import("@/app/api/admin/margin-alerts/route")

    state.rateOk = false
    let res = await GET(get())
    expect(res.status).toBe(429)
    expect(res.headers.get("Cache-Control")).toBe(NO_STORE)

    state.rateOk = true
    state.isAdmin = false
    state.user = null
    res = await GET(get())
    expect(res.status).toBe(401)
    expect(res.headers.get("Cache-Control")).toBe(NO_STORE)

    state.user = { id: "u" }
    res = await GET(get())
    expect(res.status).toBe(403)
    expect(res.headers.get("Cache-Control")).toBe(NO_STORE)

    state.isAdmin = true
    state.settings = false
    res = await GET(get())
    expect(res.status).toBe(503)
    expect(res.headers.get("Cache-Control")).toBe(NO_STORE)

    state.settings = true
    res = await GET(get())
    expect(res.status).toBe(200)
    expect(res.headers.get("Cache-Control")).toBe(NO_STORE)

    state.throwGate = true
    res = await GET(get())
    expect(res.status).toBe(500)
    expect(res.headers.get("Cache-Control")).toBe(NO_STORE)
  })
})
