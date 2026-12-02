import { beforeEach, describe, expect, it, vi } from "vitest"
import { isScgCalculated, ownScgFromProfileSelfRow, parseOwnScgPayload } from "@/lib/scg/own-score"

vi.mock("server-only", () => ({}))

const state = { userId: null as string | null, isAdmin: false, profile: true, throwOnSession: false, throwOnAdmin: false }

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => {
    if (state.throwOnSession) throw new Error("boom session")
    return { auth: { getUser: async () => ({ data: { user: state.userId ? { id: state.userId } : null } }) } }
  },
}))
vi.mock("@/lib/supabase/admin", () => {
  const chain = (table: string): any => {
    const q: any = {
      select: () => q,
      eq: () => q,
      gte: () => q,
      order: () => q,
      limit: () => q,
      maybeSingle: async () => {
        if (table === "admin_roles") return { data: state.isAdmin ? { id: "r" } : null, error: null }
        if (table === "profiles")
          return {
            data: state.profile
              ? { id: "u1", full_name: "A", sub_type: null, scg_score: 137, scg_badge: "debutant", scg_bancable: false, scg_calculated_at: "2026-12-02T09:52:00Z" }
              : null,
            error: null,
          }
        return { data: null, error: null }
      },
      then: (res: any) => res({ data: [], error: null }),
    }
    return q
  }
  return {
    createAdminClient: () => {
      if (state.throwOnAdmin) throw new Error("boom admin")
      return { from: (t: string) => chain(t) }
    },
  }
})

const NO_STORE = "private, no-store"
const params = (id: string) => ({ params: Promise.resolve({ profileId: id }) })

describe("GET /api/scg/[profileId] : Cache-Control private, no-store sur toutes les réponses", () => {
  beforeEach(() => {
    Object.assign(state, { userId: null, isAdmin: false, profile: true, throwOnSession: false, throwOnAdmin: false })
    vi.spyOn(console, "error").mockImplementation(() => {})
  })

  it("401 anonyme, 403 membre tiers, 404 profil absent, 200 propriétaire, 500 erreur serveur", async () => {
    const { GET } = await import("@/app/api/scg/[profileId]/route")
    const req = new Request("http://x/api/scg/u1")

    let res = await GET(req, params("u1"))
    expect(res.status).toBe(401)
    expect(res.headers.get("Cache-Control")).toBe(NO_STORE)

    state.userId = "u2"
    res = await GET(req, params("u1"))
    expect(res.status).toBe(403)
    expect(res.headers.get("Cache-Control")).toBe(NO_STORE)

    state.userId = "u1"
    state.profile = false
    res = await GET(req, params("u1"))
    expect(res.status).toBe(404)
    expect(res.headers.get("Cache-Control")).toBe(NO_STORE)

    state.profile = true
    res = await GET(req, params("u1"))
    expect(res.status).toBe(200)
    expect(res.headers.get("Cache-Control")).toBe(NO_STORE)
    expect((await res.json()).score.score_total).toBe(137)

    state.throwOnAdmin = true
    res = await GET(req, params("u1"))
    expect(res.status).toBe(500)
    expect(res.headers.get("Cache-Control")).toBe(NO_STORE)
  })
})

describe("GET /api/scg/me : erreur serveur (suivi QA #76, route inchangée)", () => {
  beforeEach(() => {
    Object.assign(state, { userId: null, isAdmin: false, profile: true, throwOnSession: false, throwOnAdmin: false })
    vi.spyOn(console, "error").mockImplementation(() => {})
  })

  it("session qui lève → 500 « Erreur serveur », no-store, sans fuite du message interne", async () => {
    state.throwOnSession = true
    const { GET } = await import("@/app/api/scg/me/route")
    const res = await GET(new Request("http://x/api/scg/me"))
    expect(res.status).toBe(500)
    expect(res.headers.get("Cache-Control")).toBe(NO_STORE)
    const raw = JSON.stringify(await res.json())
    expect(raw).toContain("Erreur serveur")
    expect(raw).not.toContain("boom")
  })

  it("lecture service role qui lève → 500 no-store (déléguée à /api/scg/[profileId])", async () => {
    state.userId = "u1"
    state.throwOnAdmin = true
    const { GET } = await import("@/app/api/scg/me/route")
    const res = await GET(new Request("http://x/api/scg/me"))
    expect(res.status).toBe(500)
    expect(res.headers.get("Cache-Control")).toBe(NO_STORE)
  })
})

describe("Profil jamais calculé : « Pas encore calculé » et non « 0 / 1000 »", () => {
  it("isScgCalculated : 0 sans date = non calculé ; 0 avec date ou score > 0 = calculé", () => {
    expect(isScgCalculated({ score_total: 0, calculated_at: null })).toBe(false)
    expect(isScgCalculated(null)).toBe(false)
    expect(isScgCalculated({ score_total: 0, calculated_at: "2026-12-02T09:52:00Z" })).toBe(true)
    expect(isScgCalculated({ score_total: 137, calculated_at: null })).toBe(true)
  })

  it("lignes profile_self / réponses API d'un profil neuf → non calculé", () => {
    const fromRow = ownScgFromProfileSelfRow({ scg_score: 0, scg_calculated_at: null, scg_badge: "insuffisant" })
    expect(isScgCalculated(fromRow)).toBe(false)
    const fromApi = parseOwnScgPayload({ score: { score_total: 0, badge: "insuffisant", calculated_at: null } })
    expect(isScgCalculated(fromApi)).toBe(false)
    // La régression #74 reste couverte : 137 sans date est bien un score.
    expect(isScgCalculated(parseOwnScgPayload({ score: { score_total: 137, calculated_at: null } }))).toBe(true)
  })
})
