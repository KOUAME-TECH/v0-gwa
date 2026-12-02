import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { join } from "node:path"

vi.mock("server-only", () => ({}))

/**
 * PR B0 — correctifs sécurité / cohérence du back-office (audit du 2/12).
 * 1. /api/factoring gelée derrière le drapeau `factoring`, sans refus automatique SCG.
 * 2. Routes /api/admin/migrations/039|040 et /api/admin/bootstrap supprimées.
 * 3. (recalcul SCG forcé : tests/scg-calculate-cooldown.test.ts + lib/scg/force ci-dessous)
 * 4. Statistiques, Produits, Coopératives : API admin (rôle + service role).
 */

type Row = Record<string, unknown>
const state = {
  flag: false,
  userId: "u1" as string | null,
  adminRole: null as Row | null,
  profile: null as Row | null,
  inserts: [] as { table: string; row: unknown }[],
  updates: [] as { table: string; row: unknown }[],
  selects: [] as { table: string; cols: string }[],
  filters: [] as string[],
  tableData: {} as Record<string, unknown>,
  gate: { isAdmin: true, user: { id: "a1" } as { id: string } | null, error: null as string | null, role: "super_admin" },
}

function chain(table: string): any {
  const q: any = {
    select: (cols: string) => {
      state.selects.push({ table, cols })
      return q
    },
    insert: (row: unknown) => {
      state.inserts.push({ table, row })
      const res = { data: { id: "new", ...(row as Row) }, error: null }
      const p: any = Promise.resolve({ error: null })
      p.select = () => ({ single: async () => res })
      return p
    },
    update: (row: unknown) => {
      state.updates.push({ table, row })
      return q
    },
    eq: (c: string, v: unknown) => {
      state.filters.push(`${table}.${c}=${v}`)
      return q
    },
    in: () => q,
    gte: () => q,
    lt: () => q,
    ilike: (c: string, v: string) => {
      state.filters.push(`${table}.${c}~${v}`)
      return q
    },
    order: () => q,
    limit: () => q,
    range: (a: number, b: number) => {
      state.filters.push(`${table}.range=${a}-${b}`)
      return q
    },
    maybeSingle: async () => {
      if (table === "admin_roles") return { data: state.adminRole, error: null }
      if (table === "profiles") return { data: state.profile, error: null }
      if (table === "factoring_requests") return { data: { id: "f1", requester_id: "u2", amount_fcfa: 1000, status: "pending" }, error: null }
      if (table === "cooperatives") return { data: state.tableData.coop ?? null, error: null }
      return { data: null, error: null }
    },
    single: async () => ({ data: { id: "x", status: "rejected", is_verified: true, validation_status: "qualified" }, error: null }),
    then: (resolve: (v: unknown) => unknown) =>
      resolve({ data: (state.tableData[table] as unknown[]) ?? [], count: 3, error: null }),
  }
  return q
}
const adminClient = { from: (t: string) => chain(t) }

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => adminClient }))
vi.mock("@/lib/feature-flags/server", () => ({ getFeatureFlag: async (k: string) => (k === "factoring" ? state.flag : false) }))
vi.mock("@/lib/security/rate-limiter", () => ({ checkRateLimit: async () => ({ success: true, remaining: 1, resetAt: 0 }) }))
vi.mock("@/lib/auth/require-admin", () => ({
  requireUser: async () => (state.userId ? { user: { id: state.userId }, error: null } : { user: null, error: "Non authentifié" }),
  requireAdminSection: async (section: string) => {
    state.filters.push(`section=${section}`)
    if (!state.gate.user) return { user: null, isAdmin: false, error: "Non authentifié" }
    if (!state.gate.isAdmin) return { user: state.gate.user, isAdmin: false, error: "Accès section refusé" }
    return { user: state.gate.user, isAdmin: true, admin: adminClient, role: { role: state.gate.role }, error: null }
  },
  requireAdminAction: async () => ({ user: { id: "a1" }, isAdmin: true, admin: adminClient, role: { role: "super_admin" }, error: null }),
}))

const H = { "content-type": "application/json", origin: "http://localhost", host: "localhost" }
const post = (url: string, body: unknown, method = "POST") =>
  new NextRequest(`http://localhost${url}`, { method, headers: H, body: JSON.stringify(body) })
const get = (url: string) => new NextRequest(`http://localhost${url}`)

beforeEach(() => {
  Object.assign(state, {
    flag: false,
    userId: "u1",
    adminRole: null,
    profile: { id: "u1", user_type: "producteur", scg_score: 120, scg_badge: "nouveau", scg_bancable: false, subscription_tier: null, coop_id: null },
    inserts: [],
    updates: [],
    selects: [],
    filters: [],
    tableData: {},
    gate: { isAdmin: true, user: { id: "a1" }, error: null, role: "super_admin" },
  })
})

describe("B0.1 — /api/factoring derrière le drapeau `factoring`", () => {
  it("drapeau éteint : POST → 503 FACTORING_DISABLED, no-store, aucune écriture", async () => {
    const { POST } = await import("@/app/api/factoring/route")
    const res = await POST(post("/api/factoring", { amount_fcfa: 100000 }))
    expect(res.status).toBe(503)
    expect(res.headers.get("Cache-Control")).toBe("private, no-store")
    expect((await res.json()).code).toBe("FACTORING_DISABLED")
    expect(state.inserts).toEqual([])
  })

  it("drapeau éteint : GET membre → 503 FACTORING_DISABLED, no-store", async () => {
    const { GET } = await import("@/app/api/factoring/route")
    const res = await GET(get("/api/factoring"))
    expect(res.status).toBe(503)
    expect(res.headers.get("Cache-Control")).toBe("private, no-store")
    expect((await res.json()).code).toBe("FACTORING_DISABLED")
  })

  it("drapeau éteint : un non-admin ne contourne pas avec scope=all", async () => {
    const { GET } = await import("@/app/api/factoring/route")
    const res = await GET(get("/api/factoring?scope=all"))
    expect(res.status).toBe(503)
  })

  it("drapeau éteint : la file admin (scope=all) reste lisible, factoring_enabled=false", async () => {
    state.adminRole = { id: "r1" }
    state.tableData.factoring_requests = [{ id: "f1", created_at: "2026-12-01T00:00:00Z" }]
    const { GET } = await import("@/app/api/factoring/route")
    const res = await GET(get("/api/factoring?scope=all"))
    expect(res.status).toBe(200)
    expect(res.headers.get("Cache-Control")).toBe("private, no-store")
    const body = await res.json()
    expect(body.factoring_enabled).toBe(false)
    expect(body.requests).toHaveLength(1)
  })

  it("anonyme → 401 (no-store)", async () => {
    state.userId = null
    const { GET } = await import("@/app/api/factoring/route")
    const res = await GET(get("/api/factoring"))
    expect(res.status).toBe(401)
    expect(res.headers.get("Cache-Control")).toBe("private, no-store")
  })

  it("drapeau allumé : producteur NON bancable → 201 pending (revue humaine, pas de refus SCG)", async () => {
    state.flag = true
    const { POST } = await import("@/app/api/factoring/route")
    const res = await POST(post("/api/factoring", { amount_fcfa: 100000 }))
    expect(res.status).toBe(201)
    expect(res.headers.get("Cache-Control")).toBe("private, no-store")
    const ins = state.inserts.find((i) => i.table === "factoring_requests")
    expect(ins?.row).toMatchObject({ status: "pending", scg_score_snapshot: 120, amount_fcfa: 100000 })
  })

  it("drapeau allumé : score absent → snapshot null, demande acceptée en revue", async () => {
    state.flag = true
    state.profile = { ...state.profile!, scg_score: null, scg_bancable: null }
    const { POST } = await import("@/app/api/factoring/route")
    const res = await POST(post("/api/factoring", { amount_fcfa: 5000 }))
    expect(res.status).toBe(201)
    expect(state.inserts.find((i) => i.table === "factoring_requests")?.row).toMatchObject({ scg_score_snapshot: null })
  })

  it("drapeau allumé : le contrôle de rôle reste (acheteur → 403 ROLE_NOT_ELIGIBLE)", async () => {
    state.flag = true
    state.profile = { ...state.profile!, user_type: "acheteur", scg_bancable: true, scg_score: 900 }
    const { POST } = await import("@/app/api/factoring/route")
    const res = await POST(post("/api/factoring", { amount_fcfa: 5000 }))
    expect(res.status).toBe(403)
    expect((await res.json()).code).toBe("ROLE_NOT_ELIGIBLE")
  })

  it("le code de la route ne contient plus de refus automatique SCG", () => {
    const src = readFileSync("app/api/factoring/route.ts", "utf8")
    expect(src).not.toMatch(/SCG_NOT_ELIGIBLE/)
    expect(src).not.toMatch(/isFactoringEligible/)
    expect(src).not.toMatch(/FACTORING_MIN_SCORE/)
    expect(src).toMatch(/isFactoringEnabled/)
  })

  it("admin : approve / disburse → 503 si drapeau éteint ; reject reste possible", async () => {
    const { PATCH } = await import("@/app/api/admin/factoring/[id]/route")
    const ctx = { params: Promise.resolve({ id: "f1" }) }
    for (const action of ["approve", "disburse"]) {
      const res = await PATCH(post("/api/admin/factoring/f1", { action }, "PATCH"), ctx)
      expect(res.status).toBe(503)
      expect((await res.json()).code).toBe("FACTORING_DISABLED")
    }
    expect(state.updates).toEqual([])
    const res = await PATCH(post("/api/admin/factoring/f1", { action: "reject", notes: "gel" }, "PATCH"), ctx)
    expect(res.status).toBe(200)
    expect(state.updates[0]?.row).toMatchObject({ status: "rejected" })
  })

  it("UI /affacturage : drapeau lu côté serveur, écran « Service indisponible », plus de gate SCG", () => {
    const page = readFileSync("app/affacturage/page.tsx", "utf8")
    const screen = readFileSync("app/affacturage/affacturage-screen.tsx", "utf8")
    expect(page).toMatch(/isFactoringEnabled\(\)/)
    expect(page).toContain("serviceDisabled")
    expect(screen).toContain("Service indisponible")
    expect(screen).toContain('data-testid="affacturage-indisponible"')
    expect(screen).toMatch(/status === 503/)
    expect(screen).not.toMatch(/isFactoringEligible/)
    expect(screen).not.toContain("Non éligible")
  })
})

describe("B0.2 — routes à risque supprimées", () => {
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((f) => {
      const p = join(dir, f)
      return statSync(p).isDirectory() ? walk(p) : [p]
    })

  it("/api/admin/migrations/039, /040 et /api/admin/bootstrap n'existent plus (Next répond 404)", () => {
    for (const d of ["app/api/admin/migrations", "app/api/admin/bootstrap"]) {
      expect(existsSync(d)).toBe(false)
    }
    const routes = walk("app/api").filter((f) => /route\.tsx?$/.test(f))
    expect(routes.some((f) => /admin[\\/](migrations|bootstrap)/.test(f))).toBe(false)
  })

  it("aucun appel restant vers ces routes dans app/, lib/, components/, hooks/", () => {
    const files = ["app", "lib", "components", "hooks"].filter(existsSync).flatMap(walk).filter((f) => /\.(t|j)sx?$/.test(f))
    for (const f of files) {
      const s = readFileSync(f, "utf8")
      expect(s, f).not.toMatch(/\/api\/admin\/(bootstrap|migrations)/)
    }
  })

  it("aucune route n'auto-promeut l'appelant super_admin", () => {
    const routes = walk("app/api").filter((f) => /route\.tsx?$/.test(f))
    for (const f of routes) {
      const s = readFileSync(f, "utf8")
      expect(s, f).not.toMatch(/bootstrap_first_admin/)
      expect(s, f).not.toMatch(/user_id:\s*user\.id,\s*\n\s*role:\s*["']super_admin["']/)
    }
  })
})

describe("B0.3 — règles du recalcul forcé", () => {
  it("motif normalisé, ≥ 10 caractères, tronqué à 500 ; super_admin seul", async () => {
    const { normalizeForceReason, canForceScgRecalc } = await import("@/lib/scg/force")
    expect(normalizeForceReason("  a  b  c  d  e  f ")).toBe("a b c d e f")
    expect(normalizeForceReason("123456789")).toBeNull()
    expect(normalizeForceReason(undefined)).toBeNull()
    expect(normalizeForceReason("x".repeat(900))).toHaveLength(500)
    expect(canForceScgRecalc("super_admin")).toBe(true)
    for (const r of ["admin", "support", "finance_admin", "moderator", null]) expect(canForceScgRecalc(r)).toBe(false)
  })
})

describe("B0.4 — Statistiques, Produits, Coopératives via API admin", () => {
  it("pages : plus de client Supabase navigateur, appel des API admin", () => {
    for (const [f, api] of [
      ["app/admin/analytics/page.tsx", "/api/admin/analytics"],
      ["app/admin/products/page.tsx", "/api/admin/products"],
      ["app/admin/cooperatives/page.tsx", "/api/admin/cooperatives"],
    ]) {
      const s = readFileSync(f, "utf8")
      expect(s, f).not.toContain("@/lib/supabase/client")
      expect(s, f).not.toMatch(/\.from\(\s*["']/)
      expect(s, f).toContain(api)
    }
  })

  for (const [name, path, section] of [
    ["analytics", "@/app/api/admin/analytics/route", "analytics"],
    ["products", "@/app/api/admin/products/route", "products"],
    ["cooperatives", "@/app/api/admin/cooperatives/route", "cooperatives"],
  ] as const) {
    it(`GET /api/admin/${name} : 401 anonyme, 403 sans section, 200 admin (section « ${section} », no-store)`, async () => {
      const mod = (await import(path)) as { GET: (r: NextRequest) => Promise<Response> }
      state.gate.user = null
      expect((await mod.GET(get(`/api/admin/${name}`))).status).toBe(401)
      state.gate.user = { id: "a1" }
      state.gate.isAdmin = false
      expect((await mod.GET(get(`/api/admin/${name}`))).status).toBe(403)
      state.gate.isAdmin = true
      const res = await mod.GET(get(`/api/admin/${name}`))
      expect(res.status).toBe(200)
      expect(res.headers.get("Cache-Control")).toBe("private, no-store")
      expect(state.filters).toContain(`section=${section}`)
    })
  }

  it("GET /api/admin/analytics : agrégats seulement, période validée", async () => {
    state.tableData.orders = [{ status: "paid", total_amount: 1000 }, { status: "paid", total_amount: 500 }]
    state.tableData.profiles = [{ user_type: "producteur", country: "CI" }]
    const { GET } = await import("@/app/api/admin/analytics/route")
    const res = await GET(get("/api/admin/analytics?period=n'importe"))
    const body = await res.json()
    expect(body.period).toBe("month")
    expect(body.data.totalRevenue).toBe(1500)
    expect(body.data.totalOrders).toBe(3)
    expect(body.data.usersByType).toEqual([{ type: "producteur", count: 1 }])
    expect(state.selects.filter((s) => s.table === "profiles").every((s) => !/email|phone/.test(s.cols))).toBe(true)
  })

  it("GET /api/admin/products : filtres validés, recherche nettoyée, vendeur sans email ni téléphone", async () => {
    const { GET } = await import("@/app/api/admin/products/route")
    await GET(get("/api/admin/products?status=pending&type=agriculture&page=2"))
    expect(state.filters).toContain("products.moderation_status=pending")
    expect(state.filters).toContain("products.product_type=agriculture")
    expect(state.filters).toContain("products.range=40-59")
    state.filters = []
    await GET(get("/api/admin/products?q=ma%25s,(or)&status=pending.or(x)"))
    expect(state.filters).toContain("products.name~%ma s or%")
    expect(state.filters.some((f) => f.startsWith("products.moderation_status"))).toBe(false)
    const sel = state.selects.find((s) => s.table === "products")!.cols
    expect(sel).not.toMatch(/email|phone/)
  })

  it("PATCH /api/admin/cooperatives/[id] qualify : écrit en service role + audit_logs + admin_logs", async () => {
    state.tableData.coop = { id: "11111111-2222-4333-8444-555555555555", is_verified: false, validation_status: "pending" }
    const { PATCH } = await import("@/app/api/admin/cooperatives/[id]/route")
    const id = "11111111-2222-4333-8444-555555555555"
    const res = await PATCH(post(`/api/admin/cooperatives/${id}`, { action: "qualify" }, "PATCH"), { params: Promise.resolve({ id }) })
    expect(res.status).toBe(200)
    expect(state.updates[0]).toMatchObject({ table: "cooperatives", row: { is_verified: true, validation_status: "qualified" } })
    expect(state.inserts.map((i) => i.table).sort()).toEqual(["admin_logs", "audit_logs"])
    expect(state.inserts.find((i) => i.table === "audit_logs")?.row).toMatchObject({ action: "cooperative_qualify", user_id: "a1", target_id: id })
  })

  it("PATCH coopérative : action inconnue → 400 ; id invalide → 400 ; non-admin → 403 ; cross-site → 403", async () => {
    const { PATCH } = await import("@/app/api/admin/cooperatives/[id]/route")
    const id = "11111111-2222-4333-8444-555555555555"
    const ctx = { params: Promise.resolve({ id }) }
    expect((await PATCH(post(`/api/admin/cooperatives/${id}`, { action: "delete" }, "PATCH"), ctx)).status).toBe(400)
    expect((await PATCH(post(`/api/admin/cooperatives/x`, { action: "qualify" }, "PATCH"), { params: Promise.resolve({ id: "x" }) })).status).toBe(400)
    state.gate.isAdmin = false
    expect((await PATCH(post(`/api/admin/cooperatives/${id}`, { action: "qualify" }, "PATCH"), ctx)).status).toBe(403)
    const cross = new NextRequest(`http://localhost/api/admin/cooperatives/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", origin: "https://evil.example", host: "localhost" },
      body: JSON.stringify({ action: "qualify" }),
    })
    expect((await PATCH(cross, ctx)).status).toBe(403)
    expect(state.updates).toEqual([])
  })
})
