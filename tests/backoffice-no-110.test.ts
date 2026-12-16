import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

vi.mock("server-only", () => ({}))

/**
 * #113 déployée alors que 110 n'est pas appliquée : colonne admin_roles.mfa_grace_until absente et
 * lignes des drapeaux du lot B absentes de feature_flags. Rien ne doit casser, les admins ne doivent
 * pas être bloqués, et aucune requête ne doit lire mfa_grace_until tant que admin_mfa_required est éteint.
 */
const state = {
  flagRows: [] as { is_active_public?: boolean }[],
  flagHttpOk: true,
  flagThrows: false,
  selects: [] as string[],
  updates: [] as unknown[],
  user: { id: "a1" } as { id: string } | null,
}

vi.stubGlobal("fetch", async () => {
  if (state.flagThrows) throw new Error("réseau")
  return { ok: state.flagHttpOk, json: async () => state.flagRows } as unknown as Response
})
process.env.NEXT_PUBLIC_SUPABASE_URL = "https://placeholder.supabase.co"
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "placeholder-anon-key"

const mfaCalls: string[] = []
const sessionClient = {
  auth: {
    getUser: async () => ({ data: { user: state.user }, error: null }),
    mfa: {
      getAuthenticatorAssuranceLevel: async () => { mfaCalls.push("aal"); return { data: { currentLevel: "aal1" }, error: null } },
      listFactors: async () => { mfaCalls.push("factors"); return { data: { totp: [] }, error: null } },
    },
  },
}

/** Simule la base sans 110 : toute lecture ou écriture de mfa_grace_until échoue (42703). */
function table(name: string): any {
  const missing = { data: null, error: { code: "42703", message: "column admin_roles.mfa_grace_until does not exist" } }
  const q: any = {
    cols: "",
    select: (cols: string) => { q.cols = cols; state.selects.push(`${name}:${cols}`); return q },
    update: (row: unknown) => { state.updates.push(row); return q },
    eq: () => q,
    is: () => q,
    maybeSingle: async () => {
      if (q.cols.includes("mfa_grace_until")) return missing
      if (name === "admin_roles") return { data: { id: "r1", role: "super_admin", is_active: true }, error: null }
      return { data: null, error: null }
    },
    then: (r: (v: unknown) => unknown) =>
      r(JSON.stringify(state.updates).includes("mfa_grace_until") ? missing : { data: null, error: null }),
  }
  return q
}
const adminClient = { from: (t: string) => table(t) }

vi.mock("@/lib/supabase/server", () => ({ createClient: async () => sessionClient }))
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => adminClient }))

const touchedGrace = () => state.selects.some((s) => s.includes("mfa_grace_until")) || JSON.stringify(state.updates).includes("mfa_grace_until")

beforeEach(async () => {
  state.flagRows = []; state.flagHttpOk = true; state.flagThrows = false
  state.selects = []; state.updates = []; state.user = { id: "a1" }
  mfaCalls.length = 0
  const { clearFeatureFlagCache } = await import("@/lib/feature-flags/core")
  clearFeatureFlagCache()
})

describe("#113 sans migration 110 (colonne et drapeaux absents)", () => {
  it("drapeaux absents = éteints (ligne absente, erreur HTTP, panne réseau)", async () => {
    const { getBackofficeFlags } = await import("@/lib/feature-flags/backoffice-server")
    const { clearFeatureFlagCache } = await import("@/lib/feature-flags/core")
    expect(Object.values(await getBackofficeFlags()).every((v) => v === false)).toBe(true)
    clearFeatureFlagCache(); state.flagHttpOk = false
    expect(Object.values(await getBackofficeFlags()).every((v) => v === false)).toBe(true)
    clearFeatureFlagCache(); state.flagThrows = true
    expect(Object.values(await getBackofficeFlags()).every((v) => v === false)).toBe(true)
  })

  it("requireAdmin : admin accepté, aucune lecture de mfa_grace_until, aucun appel MFA", async () => {
    const { requireAdmin, requireAdminSection, requireSuperAdmin } = await import("@/lib/auth/require-admin")
    const g = await requireAdmin()
    expect(g.isAdmin).toBe(true)
    expect((await requireAdminSection("users")).isAdmin).toBe(true)
    expect((await requireSuperAdmin()).isAdmin).toBe(true)
    expect(touchedGrace()).toBe(false)
    expect(mfaCalls).toEqual([])
    expect(state.selects.every((s) => !s.startsWith("admin_roles:") || !s.includes("mfa_grace_until"))).toBe(true)
  })

  it("/api/auth/admin-status : 200, drapeaux tous éteints, MFA non requise, sans lire mfa_grace_until", async () => {
    const { GET } = await import("@/app/api/auth/admin-status/route")
    const res = await GET()
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.isAdmin).toBe(true)
    expect(Object.values(body.backoffice).every((v) => v === false)).toBe(true)
    expect(body.mfa).toMatchObject({ status: "not_required", blocked: false })
    expect(touchedGrace()).toBe(false)
    expect(mfaCalls).toEqual([])
  })

  it("routes du lot B : PII non masquées, révélation / santé / recalcul indisponibles (404), transition inchangée", async () => {
    const reveal = await import("@/app/api/admin/pii/reveal/route")
    const r1 = await reveal.POST(new NextRequest("http://localhost/api/admin/pii/reveal", { method: "POST", body: "{}", headers: { origin: "http://localhost", host: "localhost" } }))
    expect(r1.status).toBe(404)
    const health = await import("@/app/api/admin/health/route")
    expect((await health.GET()).status).toBe(404)
    const recalc = await import("@/app/api/admin/scg/recalculate/route")
    const r2 = await recalc.POST(new NextRequest("http://localhost/api/admin/scg/recalculate", { method: "POST", body: "{}", headers: { origin: "http://localhost", host: "localhost" } }))
    expect(r2.status).toBe(404)
    expect(touchedGrace()).toBe(false)
  })

  it("admin_mfa_required allumé SANS 110 : échec fermé documenté (bloqué), d'où l'ordre 110 avant le drapeau", async () => {
    state.flagRows = [{ is_active_public: true }]
    const { requireAdmin } = await import("@/lib/auth/require-admin")
    const g = await requireAdmin()
    expect(g.isAdmin).toBe(false)
  })
})
