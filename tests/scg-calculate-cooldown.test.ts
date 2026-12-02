import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

vi.mock("server-only", () => ({}))

const state = {
  userId: "u1" as string | null,
  isAdmin: false,
  adminRole: "super_admin" as string,
  adminRoleError: false,
  audits: [] as Record<string, unknown>[],
  auditError: false,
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
      insert: async (row: Record<string, unknown>) => {
        if (table !== "audit_logs") return { error: null }
        if (state.auditError) return { error: { message: "boom" } }
        state.audits.push(row)
        return { error: null }
      },
      select: () => q,
      eq: () => q,
      order: () => q,
      limit: () => q,
      maybeSingle: async () => {
        if (table === "admin_roles") {
          return state.adminRoleError
            ? { data: null, error: { message: "boom" } }
            : { data: state.isAdmin ? { id: "r1", role: state.adminRole } : null, error: null }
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
const TARGET = "11111111-2222-4333-8444-555555555555"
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
    adminRole: "super_admin",
    adminRoleError: false,
    audits: [],
    auditError: false,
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

  it("`force: true` d'un non-super_admin pendant le cooldown → 403, sans écriture ni audit", async () => {
    state.latest = { model_version: "5c-v1", created_at: iso(HOUR) }
    const res = await call({ force: true, reason: "Motif suffisamment long" })
    expect(res.status).toBe(403)
    expect((await res.json()).code).toBe("SCG_FORCE_FORBIDDEN")
    expect(state.persisted).toEqual([])
    expect(state.aggregated).toEqual([])
    expect(state.audits).toEqual([])
    expect(state.rateCalls).toEqual([])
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

  it("super_admin avec force + motif sur un autre profil dans le cooldown → journal puis calcul, sans rate limit", async () => {
    state.latest = { model_version: "5c-v1", created_at: iso(HOUR) }
    const res = await call({ userId: TARGET, force: true, reason: "  Correction après litige   clos  " })
    expect(res.status).toBe(200)
    expect(state.persisted).toEqual([TARGET])
    expect(state.rateCalls).toEqual([])
    expect(state.audits).toHaveLength(1)
    expect(state.audits[0]).toMatchObject({
      action: "scg_force_recalculate",
      user_id: "u1",
      target_id: TARGET,
      target_type: "profile",
      severity: "warning",
      metadata: { reason: "Correction après litige clos", role: "super_admin" },
    })
  })

  it("force par un admin non super_admin (admin, support) → 403, ni journal ni écriture", async () => {
    state.latest = { model_version: "5c-v1", created_at: iso(HOUR) }
    for (const role of ["admin", "support", "finance_admin", "moderator"]) {
      state.adminRole = role
      const res = await call({ userId: TARGET, force: true, reason: "Motif suffisamment long" })
      expect(res.status).toBe(403)
      expect((await res.json()).code).toBe("SCG_FORCE_FORBIDDEN")
    }
    expect(state.persisted).toEqual([])
    expect(state.audits).toEqual([])
  })

  it("force sans motif ou motif < 10 caractères → 400, ni journal ni écriture", async () => {
    for (const reason of [undefined, "", "   court  ", "123456789", 42]) {
      const res = await call({ userId: TARGET, force: true, reason })
      expect(res.status).toBe(400)
      expect((await res.json()).code).toBe("SCG_FORCE_REASON_REQUIRED")
    }
    expect(state.persisted).toEqual([])
    expect(state.audits).toEqual([])
  })

  it("journal en échec → 500 et aucun recalcul (échec fermé)", async () => {
    state.auditError = true
    const res = await call({ userId: TARGET, force: true, reason: "Motif suffisamment long" })
    expect(res.status).toBe(500)
    expect(state.persisted).toEqual([])
    expect(state.aggregated).toEqual([])
  })

  it("profil cible qui n'est pas un UUID → 400", async () => {
    const res = await call({ userId: "target", force: true, reason: "Motif suffisamment long" })
    expect(res.status).toBe(400)
    expect(state.persisted).toEqual([])
  })

  it("admin sans force : le cooldown s'applique aussi", async () => {
    state.latest = { model_version: "5c-v1", created_at: iso(HOUR) }
    const res = await call({ userId: TARGET })
    expect(res.status).toBe(429)
    expect(state.persisted).toEqual([])
  })

  it("non-admin visant un autre userId avec force → 403 SCG_FORCE_FORBIDDEN (avant le cooldown)", async () => {
    state.isAdmin = false
    state.latest = { model_version: "5c-v1", created_at: iso(HOUR) }
    const res = await call({ userId: TARGET, force: true, reason: "Motif suffisamment long" })
    expect(res.status).toBe(403)
    expect((await res.json()).code).toBe("SCG_FORCE_FORBIDDEN")
    expect(state.persisted).toEqual([])
    expect(state.audits).toEqual([])
  })

  it("rôle admin illisible → 500 (pas d'élévation implicite)", async () => {
    state.adminRoleError = true
    expect((await call({ userId: TARGET, force: true, reason: "Motif suffisamment long" })).status).toBe(500)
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
