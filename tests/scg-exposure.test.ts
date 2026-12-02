import { readFileSync, readdirSync, statSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, describe, expect, it, vi } from "vitest"

const ROOT = process.cwd()
const read = (p: string) => readFileSync(join(ROOT, p), "utf8")
const SCG_COLS = ["scg_score", "scg_badge", "scg_bancable", "scg_calculated_at", "scg_criteria"]

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(join(ROOT, dir))) {
    if (name === "node_modules" || name.startsWith(".")) continue
    const rel = `${dir}/${name}`
    const st = statSync(join(ROOT, rel))
    if (st.isDirectory()) walk(rel, out)
    else if (/\.(ts|tsx)$/.test(name)) out.push(rel)
  }
  return out
}

describe("087 — exposition du score (SQL)", () => {
  const sql = read("scripts/schema/087_scg_exposure_lockdown.sql")
  const grant = sql.match(/GRANT SELECT \(([\s\S]*?)\) ON public\.profiles TO anon, authenticated;/)
  it("liste blanche de colonnes sans scg_*, identique à la fixture prod", () => {
    expect(grant).toBeTruthy()
    const cols = grant![1].split(",").map((c) => c.trim()).filter(Boolean)
    for (const c of SCG_COLS) expect(cols).not.toContain(c)
    const fixture = JSON.parse(read("scripts/schema/tests/fixtures/profiles_select_columns_prod_2026-12-02.json"))
    expect([...cols].sort()).toEqual([...fixture.profiles_select_columns_safe].sort())
  })
  it("REVOKE SELECT au niveau table avant le GRANT par colonnes", () => {
    expect(sql.indexOf("REVOKE SELECT ON TABLE public.profiles FROM PUBLIC, anon, authenticated")).toBeGreaterThan(-1)
    expect(sql.indexOf("REVOKE SELECT ON TABLE")).toBeLessThan(sql.indexOf("GRANT SELECT ("))
  })
  it("profiles_public : security_invoker et aucune colonne scg", () => {
    const view = sql.match(/CREATE VIEW public\.profiles_public[\s\S]*?FROM public\.profiles;/)![0]
    expect(view).toContain("security_invoker = true")
    expect(view).not.toMatch(/scg/)
  })
  it("scg_scores / scg_history : anon sans accès, policies SELECT en rôle authenticated", () => {
    expect(sql).toMatch(/REVOKE ALL ON public\.scg_scores, public\.scg_history FROM PUBLIC, anon/)
    expect(sql).toMatch(/scg_scores_select_own ON public\.scg_scores FOR SELECT TO authenticated/)
    expect(sql).toMatch(/scg_history_owner ON public\.scg_history FOR SELECT TO authenticated/)
  })
  it("rollback fourni et restaure les colonnes scg_*", () => {
    const rb = read("scripts/schema/087_scg_exposure_lockdown.rollback.sql")
    for (const c of SCG_COLS) expect(rb).toContain(c)
    expect(rb).toMatch(/TO public USING/)
  })
})

describe("087 — code : le score n'est lu que côté serveur / propriétaire", () => {
  it("/api/profiles/[id] ne sélectionne pas scg_* pour les non-propriétaires", () => {
    const src = read("app/api/profiles/[id]/route.ts")
    const pub = src.match(/const PUBLIC_FIELDS =\s*"([^"]+)"/)![1]
    expect(pub).not.toMatch(/scg/)
  })
  it("la page publique /profil/[id] ne contient aucune référence au SCG", () => {
    const src = read("app/profil/[id]/page.tsx")
    expect(src).not.toMatch(/scg/i)
  })
  it("/api/auth/me, dashboards farmer et cooperative lisent par profile_self()", () => {
    expect(read("app/api/auth/me/route.ts")).toContain('rpc("profile_self")')
    expect(read("app/dashboard/farmer/page.tsx")).toContain('rpc("profile_self")')
    expect(read("app/dashboard/cooperative/page.tsx")).toContain("rpc('profile_self')")
  })
  it("aucun select('*') ni select() sur profiles dans app, lib, components, hooks", () => {
    const bad: string[] = []
    for (const dir of ["app", "lib", "components", "hooks"]) {
      for (const f of walk(dir)) {
        const src = readFileSync(join(ROOT, f), "utf8")
        if (/from\(\s*["']profiles["']\s*\)\s*\.select\(\s*(\)|["'`]\*)/.test(src)) bad.push(f)
        if (/profiles(?:![a-z_]+)?\s*\(\s*\*/.test(src)) bad.push(f + " (embed *)")
      }
    }
    expect(bad).toEqual([])
  })
  it("aucun code client (navigateur) ne sélectionne scg_* sur profiles", () => {
    const bad: string[] = []
    for (const dir of ["app", "components", "hooks"]) {
      for (const f of walk(dir)) {
        const src = readFileSync(join(ROOT, f), "utf8")
        if (!/^\s*["']use client["']/m.test(src)) continue
        const re = /from\(\s*["']profiles["']\s*\)\s*\.select\(\s*[`"']([^`"']*)[`"']/g
        for (const m of src.matchAll(re)) if (/scg_/.test(m[1])) bad.push(f)
      }
    }
    expect(bad).toEqual([])
  })
})

// ---- /api/scg/[profileId] : 401 / 403 / 200 ----
const state = { userId: null as string | null, isAdmin: false }
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: state.userId ? { id: state.userId } : null } }) } }),
}))
vi.mock("@/lib/supabase/admin", () => {
  const chain = (table: string): any => {
    const q: any = {
      select: () => q, eq: () => q, gte: () => q, order: () => q, limit: () => q,
      maybeSingle: async () => {
        if (table === "admin_roles") return { data: state.isAdmin ? { id: "r1" } : null }
        if (table === "profiles") return { data: { id: "p", full_name: "Awa", sub_type: null, scg_score: 640, scg_badge: "actif", scg_bancable: true, scg_calculated_at: null } }
        return { data: null }
      },
      then: (res: any) => res({ data: [], error: null }),
    }
    return q
  }
  return { createAdminClient: () => ({ from: (t: string) => chain(t) }) }
})

describe("/api/scg/[profileId] — contrôle d'accès", () => {
  beforeEach(() => { state.userId = null; state.isAdmin = false })
  const call = async (id: string) => {
    const { GET } = await import("@/app/api/scg/[profileId]/route")
    return GET(new Request("http://x/api/scg/" + id), { params: Promise.resolve({ profileId: id }) })
  }
  it("anonyme → 401, sans score", async () => {
    const res = await call("p")
    expect(res.status).toBe(401)
    expect(JSON.stringify(await res.json())).not.toMatch(/score_total|bancable/)
  })
  it("membre connecté lisant le score d'un autre → 403", async () => {
    state.userId = "other"
    const res = await call("p")
    expect(res.status).toBe(403)
    expect(JSON.stringify(await res.json())).not.toMatch(/score_total|bancable/)
  })
  it("propriétaire → 200", async () => {
    state.userId = "p"
    const res = await call("p")
    expect(res.status).toBe(200)
    expect((await res.json()).score.score_total).toBe(640)
  })
  it("admin actif → 200", async () => {
    state.userId = "admin"; state.isAdmin = true
    expect((await call("p")).status).toBe(200)
  })
})
