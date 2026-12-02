import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

const state = { userId: null as string | null, isAdmin: false, calls: [] as string[] }

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: state.userId ? { id: state.userId } : null } }) },
  }),
}))
vi.mock("@/lib/supabase/admin", () => {
  const chain = (table: string): any => {
    const q: any = {
      select: () => q,
      eq: (c: string, v: string) => {
        state.calls.push(`${table}.${c}=${v}`)
        return q
      },
      gte: () => q,
      order: () => q,
      limit: () => q,
      maybeSingle: async () => {
        if (table === "admin_roles") return { data: state.isAdmin ? { id: "r", role: "super_admin", is_active: true } : null, error: null }
        if (table === "profiles") return { data: { id: state.userId, full_name: "A", sub_type: null, scg_score: 137, scg_badge: "debutant", scg_bancable: false, scg_calculated_at: "2026-12-02T09:52:00Z" }, error: null }
        if (table === "scg_scores") return { data: { score_total: 137, badge: "debutant", bancable: false, c_character: 50, c_capacity: 40, c_capital: 30, c_collateral: 20, c_conditions: 10, model_version: "5c-v1", recommandation: "r", created_at: "2026-12-02T09:52:00Z" }, error: null }
        return { data: null, error: null }
      },
      then: (res: any) => res({ data: [], error: null }),
    }
    return q
  }
  return { createAdminClient: () => ({ from: (t: string) => chain(t) }) }
})

describe("GET /api/scg/me", () => {
  beforeEach(() => {
    state.userId = null
    state.isAdmin = false
    state.calls = []
  })

  it("anonyme → 401 sans score, Cache-Control private, no-store", async () => {
    const { GET } = await import("@/app/api/scg/me/route")
    const res = await GET(new Request("http://x/api/scg/me"))
    expect(res.status).toBe(401)
    expect(res.headers.get("Cache-Control")).toBe("private, no-store")
    expect(JSON.stringify(await res.json())).not.toMatch(/score_total/)
  })

  it("membre → son propre score, lu par l'identifiant de session (aucun paramètre client)", async () => {
    state.userId = "u1"
    const { GET } = await import("@/app/api/scg/me/route")
    const res = await GET(new Request("http://x/api/scg/me?profileId=autre&userId=autre"))
    expect(res.status).toBe(200)
    expect(res.headers.get("Cache-Control")).toBe("private, no-store")
    const body = await res.json()
    expect(body.score.score_total).toBe(137)
    expect(body.score.calculated_at).toBe("2026-12-02T09:52:00Z")
    expect(body.score.dimensions.character).toBe(50)
    expect(state.calls).toContain("profiles.id=u1")
    expect(state.calls).not.toContain("profiles.id=autre")
  })
})

describe("GET /api/admin/disputes et /api/admin/verifications", () => {
  beforeEach(() => {
    state.userId = null
    state.isAdmin = false
  })

  for (const [path, key] of [
    ["@/app/api/admin/disputes/route", "disputes"],
    ["@/app/api/admin/verifications/route", "requests"],
  ] as const) {
    it(`${path} : anonyme 401, membre 403, admin 200`, async () => {
      const { GET } = await import(path)
      expect((await GET()).status).toBe(401)
      state.userId = "u1"
      expect((await GET()).status).toBe(403)
      state.isAdmin = true
      const res = await GET()
      expect(res.status).toBe(200)
      expect(Array.isArray((await res.json())[key])).toBe(true)
    })
  }
})
