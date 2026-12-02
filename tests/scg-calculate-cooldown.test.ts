import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

vi.mock("server-only", () => ({}))

const state = {
  userId: "u1" as string | null,
  isAdmin: false,
  adminRoleError: false,
  latest: null as { model_version: string | null; created_at: string } | null,
  latestError: false,
  rateOk: true,
  rateResetAt: 0,
  persisted: [] as string[],
  aggregated: [] as string[],
  rateCalls: [] as string[],
}

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: state.userId ? { id: state.userId } : null } }) },
  }),
}))
vi.mock("@/lib/supabase/admin", () => {
  const chain = (table: string): any => {
    const q: any = {
      select: () => q,
      eq: () => q,
      order: () => q,
      limit: () => q,
      maybeSingle: async () => {
        if (table === "admin_roles") {
          return state.adminRoleError
            ? { data: null, error: { message: "boom" } }
            : { data: state.isAdmin ? { id: "r1" } : null, error: null }
        }
        if (table === "scg_scores") {
          return state.latestError ? { data: null, error: { message: "boom" } } : { data: state.latest, error: null }
        }
        return { data: null, error: null }
      },
    }
    return q
  }
  return { createAdminClient: () => ({ from: (t: string) => chain(t) }) }
})
vi.mock("@/lib/security/rate-limiter", () => ({
  checkRateLimit: async (endpoint: string, key?: string) => {
    state.rateCalls.push(`${endpoint}:${key}`)
    return { success: state.rateOk, remaining: 0, resetAt: state.rateResetAt, blocked: !state.rateOk }
  },
}))
vi.mock("@/lib/scg/aggregate", () => ({
  aggregateProducerData: async (id: string) => {
    state.aggregated.push(id)
    return { id }
  },
}))
vi.mock("@/lib/scg/engine", () => ({ calculateSCG: () => ({ score_total: 640, badge: "actif" }) }))
vi.mock("@/lib/scg/persist", () => ({
  persistScgResult: async (id: string) => {
    state.persisted.push(id)
  },
}))

const HOUR = 3_600_000
const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString()

async function call(body: Record<string, unknown> = {}) {
  const { POST } = await import("@/app/api/scg/calculate/route")
  return POST(
    new NextRequest("http://localhost/api/scg/calculate", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://localhost", host: "localhost" },
      body: JSON.stringify(body),
    }),
  )
}

beforeEach(() => {
  Object.assign(state, {
    userId: "u1",
    isAdmin: false,
    adminRoleError: false,
    latest: null,
    latestError: false,
    rateOk: true,
    rateResetAt: Date.now() + HOUR,
    persisted: [],
    aggregated: [],
    rateCalls: [],
  })
})

describe("POST /api/scg/calculate — cooldown 24 h", () => {
  it("anonyme → 401, aucune écriture", async () => {
    state.userId = null
    expect((await call()).status).toBe(401)
    expect(state.persisted).toEqual([])
  })

  it("aucun snapshot → calcul et écriture", async () => {
    const res = await call()
    expect(res.status).toBe(200)
    expect(state.persisted).toEqual(["u1"])
  })

  it("5c-v1 de moins de 24 h → 429 + Retry-After, sans calcul ni écriture", async () => {
    state.latest = { model_version: "5c-v1", created_at: iso(2 * HOUR) }
    const res = await call()
    expect(res.status).toBe(429)
    const retry = Number(res.headers.get("Retry-After"))
    expect(retry).toBeGreaterThan(21 * 3600)
    expect(retry).toBeLessThanOrEqual(22 * 3600)
    const body = await res.json()
    expect(body.code).toBe("SCG_COOLDOWN")
    expect(body.retry_after_seconds).toBe(retry)
    expect(typeof body.next_allowed_at).toBe("string")
    expect(state.persisted).toEqual([])
    expect(state.aggregated).toEqual([])
  })

  it("5c-v1 de plus de 24 h → calcul autorisé", async () => {
    state.latest = { model_version: "5c-v1", created_at: iso(25 * HOUR) }
    expect((await call()).status).toBe(200)
    expect(state.persisted).toEqual(["u1"])
  })

  it("ancien calcul v1 récent (avant les 5C) → recalcul autorisé", async () => {
    state.latest = { model_version: null, created_at: iso(HOUR) }
    expect((await call()).status).toBe(200)
    expect(state.persisted).toEqual(["u1"])
  })

  it("`force: true` d'un non-admin est ignoré : le cooldown s'applique", async () => {
    state.latest = { model_version: "5c-v1", created_at: iso(HOUR) }
    const res = await call({ force: true })
    expect(res.status).toBe(429)
    expect(state.persisted).toEqual([])
  })

  it("lecture du dernier snapshot en échec → 500 et aucune écriture (échec fermé)", async () => {
    state.latestError = true
    expect((await call()).status).toBe(500)
    expect(state.persisted).toEqual([])
  })
})

describe("POST /api/scg/calculate — rate limit", () => {
  it("rate limit dépassé → 429 + Retry-After, sans écriture", async () => {
    state.rateOk = false
    state.rateResetAt = Date.now() + 1800_000
    const res = await call()
    expect(res.status).toBe(429)
    expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(1700)
    expect((await res.json()).code).toBe("SCG_RATE_LIMITED")
    expect(state.persisted).toEqual([])
    expect(state.rateCalls).toEqual(["SCG_CALCULATE:u1"])
  })

  it("la limite SCG_CALCULATE existe : 5 requêtes / heure", async () => {
    const { RATE_LIMITS } = await vi.importActual<typeof import("@/lib/security/rate-limiter")>("@/lib/security/rate-limiter")
    expect(RATE_LIMITS.SCG_CALCULATE).toEqual({ maxRequests: 5, windowMs: 3_600_000 })
  })
})

describe("POST /api/scg/calculate — chemin admin", () => {
  beforeEach(() => {
    state.isAdmin = true
  })

  it("admin avec force sur un autre profil dans le cooldown → calcul et écriture, sans rate limit", async () => {
    state.latest = { model_version: "5c-v1", created_at: iso(HOUR) }
    const res = await call({ userId: "target", force: true })
    expect(res.status).toBe(200)
    expect(state.persisted).toEqual(["target"])
    expect(state.rateCalls).toEqual([])
  })

  it("admin sans force : le cooldown s'applique aussi", async () => {
    state.latest = { model_version: "5c-v1", created_at: iso(HOUR) }
    const res = await call({ userId: "target" })
    expect(res.status).toBe(429)
    expect(state.persisted).toEqual([])
  })

  it("non-admin visant un autre userId → 403", async () => {
    state.isAdmin = false
    const res = await call({ userId: "target", force: true })
    expect(res.status).toBe(403)
    expect(state.persisted).toEqual([])
  })

  it("rôle admin illisible → 500 (pas d'élévation implicite)", async () => {
    state.adminRoleError = true
    expect((await call({ userId: "target", force: true })).status).toBe(500)
    expect(state.persisted).toEqual([])
  })
})

describe("page /scg — pas d'écriture au chargement si un 5c-v1 de moins de 24 h existe", () => {
  it("scgNextAllowedAt", async () => {
    const { scgNextAllowedAt, SCG_COOLDOWN_MS } = await import("@/lib/scg/cooldown")
    const now = Date.parse("2026-12-02T10:00:00Z")
    expect(scgNextAllowedAt(null, now)).toBeNull()
    expect(scgNextAllowedAt({ model_version: "5c-v1", created_at: "2026-12-02T09:00:00Z" }, now)).toBe(Date.parse("2026-12-02T09:00:00Z") + SCG_COOLDOWN_MS)
    expect(scgNextAllowedAt({ model_version: "5c-v1", created_at: "2026-12-01T09:00:00Z" }, now)).toBeNull()
    expect(scgNextAllowedAt({ model_version: "v1", created_at: "2026-12-02T09:00:00Z" }, now)).toBeNull()
    expect(scgNextAllowedAt({ model_version: "5c-v1", created_at: "n'importe quoi" }, now)).toBeNull()
  })

  it("le chargement n'envoie jamais `force`", async () => {
    const { readFileSync } = await import("node:fs")
    const src = readFileSync("app/scg/page.tsx", "utf8")
    expect(src).not.toMatch(/force/)
    expect(src).toMatch(/res\.status === 429/)
  })
})
