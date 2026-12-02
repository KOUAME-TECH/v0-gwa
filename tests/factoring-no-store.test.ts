import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest, NextResponse } from "next/server"

vi.mock("server-only", () => ({}))

const state = {
  user: { id: "u1" } as { id: string } | null,
  csrfFail: false,
  rateOk: true,
  userType: "producteur",
  queryError: false,
  throwAdmin: false,
  flagOn: true,
}

vi.mock("@/lib/feature-flags/server", () => ({
  getFeatureFlag: async (k: string) => (k === "factoring" ? state.flagOn : false),
}))
vi.mock("@/lib/security/csrf", () => ({
  assertSameOrigin: () => (state.csrfFail ? NextResponse.json({ error: "CSRF" }, { status: 403 }) : null),
}))
vi.mock("@/lib/security/rate-limiter", () => ({ checkRateLimit: async () => ({ success: state.rateOk }) }))
vi.mock("@/lib/auth/require-admin", () => ({
  requireUser: async () => ({ user: state.user, error: state.user ? undefined : "Non authentifié" }),
}))
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => {
    if (state.throwAdmin) throw new Error("boom")
    return {
      from: (table: string) => {
        const q: any = {
          select: () => q,
          insert: () => q,
          eq: () => q,
          order: () => q,
          limit: () => q,
          single: async () => ({ data: { id: "f1" }, error: null }),
          maybeSingle: async () => ({
            data: table === "profiles" ? { id: "u1", user_type: state.userType, scg_score: 700, scg_bancable: true, subscription_tier: "free" } : null,
            error: null,
          }),
          then: (res: any) =>
            res(table === "factoring_requests" && state.queryError ? { data: null, error: { message: "db" } } : { data: [], error: null }),
        }
        return q
      },
    }
  },
}))

const NO_STORE = "private, no-store"
const get = () => new NextRequest("https://gwa.test/api/factoring")
const post = (body: unknown) =>
  new NextRequest("https://gwa.test/api/factoring", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } })

describe("/api/factoring : Cache-Control private, no-store sur tous les statuts", () => {
  beforeEach(() => {
    Object.assign(state, { user: { id: "u1" }, csrfFail: false, rateOk: true, userType: "producteur", queryError: false, throwAdmin: false, flagOn: true })
    vi.spyOn(console, "error").mockImplementation(() => {})
  })

  it("GET : 401, 200, 500 (requête en erreur), 500 (exception)", async () => {
    const { GET } = await import("@/app/api/factoring/route")
    state.user = null
    let res = await GET(get())
    expect(res.status).toBe(401)
    expect(res.headers.get("Cache-Control")).toBe(NO_STORE)

    state.user = { id: "u1" }
    res = await GET(get())
    expect(res.status).toBe(200)
    expect(res.headers.get("Cache-Control")).toBe(NO_STORE)

    state.queryError = true
    res = await GET(get())
    expect(res.status).toBe(500)
    expect(res.headers.get("Cache-Control")).toBe(NO_STORE)

    state.queryError = false
    state.throwAdmin = true
    res = await GET(get())
    expect(res.status).toBe(500)
    expect(res.headers.get("Cache-Control")).toBe(NO_STORE)

    state.throwAdmin = false
    state.flagOn = false
    res = await GET(get())
    expect(res.status).toBe(503)
    expect((await res.json()).code).toBe("FACTORING_DISABLED")
    expect(res.headers.get("Cache-Control")).toBe(NO_STORE)
  })

  it("POST : 403 CSRF, 429, 401, 400, 403 rôle, 201, 500", async () => {
    const { POST } = await import("@/app/api/factoring/route")
    state.csrfFail = true
    let res = await POST(post({ amount_fcfa: 1000 }))
    expect(res.status).toBe(403)
    expect(res.headers.get("Cache-Control")).toBe(NO_STORE)

    state.csrfFail = false
    state.rateOk = false
    res = await POST(post({ amount_fcfa: 1000 }))
    expect(res.status).toBe(429)
    expect(res.headers.get("Cache-Control")).toBe(NO_STORE)

    state.rateOk = true
    state.user = null
    res = await POST(post({ amount_fcfa: 1000 }))
    expect(res.status).toBe(401)
    expect(res.headers.get("Cache-Control")).toBe(NO_STORE)

    state.user = { id: "u1" }
    res = await POST(post({ amount_fcfa: -1 }))
    expect(res.status).toBe(400)
    expect(res.headers.get("Cache-Control")).toBe(NO_STORE)

    state.userType = "acheteur"
    res = await POST(post({ amount_fcfa: 1000 }))
    expect(res.status).toBe(403)
    expect(res.headers.get("Cache-Control")).toBe(NO_STORE)

    state.userType = "producteur"
    res = await POST(post({ amount_fcfa: 1000 }))
    expect(res.status).toBe(201)
    expect(res.headers.get("Cache-Control")).toBe(NO_STORE)

    state.throwAdmin = true
    res = await POST(post({ amount_fcfa: 1000 }))
    expect(res.status).toBe(500)
    expect(res.headers.get("Cache-Control")).toBe(NO_STORE)
  })
})
