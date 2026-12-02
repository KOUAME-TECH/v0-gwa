import { readFileSync, readdirSync, statSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, describe, expect, it, vi } from "vitest"

/* eslint-disable @typescript-eslint/no-explicit-any */
// 087 : onesignal_player_id est hors liste blanche de GRANT SELECT → lecture/écriture par service_role uniquement
// (après contrôle de session, id = session, jamais le body). Aucun GRANT de la colonne à authenticated.

const ROOT = process.cwd()
const read = (p: string) => readFileSync(join(ROOT, p), "utf8")
function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(join(ROOT, dir))) {
    if (name === "node_modules" || name.startsWith(".")) continue
    const rel = `${dir}/${name}`
    if (statSync(join(ROOT, rel)).isDirectory()) walk(rel, out)
    else if (/\.(ts|tsx)$/.test(name)) out.push(rel)
  }
  return out
}

const state = {
  userId: null as string | null,
  sessionFromCalls: [] as string[],
  adminCalls: [] as { table: string; op: string; payload?: any; eq?: [string, string] }[],
  playerId: "player-abcdef-123" as string | null,
}

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: state.userId ? { id: state.userId } : null } }) },
    from: (t: string) => {
      state.sessionFromCalls.push(t)
      throw new Error("la session membre ne doit pas toucher profiles.onesignal_player_id")
    },
  }),
}))
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      const call: any = { table, op: "select" }
      state.adminCalls.push(call)
      const q: any = {
        update: (payload: any) => { call.op = "update"; call.payload = payload; return q },
        select: () => q,
        eq: (c: string, v: string) => { call.eq = [c, v]; return q },
        maybeSingle: async () => ({
          data: call.op === "update" ? { id: call.eq?.[1] } : { onesignal_player_id: state.playerId },
          error: null,
        }),
      }
      return q
    },
  }),
}))
vi.mock("@/lib/security/rate-limiter", () => ({ checkRateLimit: async () => ({ success: true }) }))

const same = { origin: "http://localhost:3000", host: "localhost:3000" }
const post = (url: string, body: unknown) =>
  new Request(url, { method: "POST", headers: { "content-type": "application/json", ...same }, body: JSON.stringify(body) })

describe("/api/onesignal/register — service_role pour l'utilisateur de session", () => {
  beforeEach(() => { state.userId = null; state.sessionFromCalls = []; state.adminCalls = [] })

  it("sans session → 401, aucune écriture", async () => {
    const { POST } = await import("@/app/api/onesignal/register/route")
    const res = await POST(post("http://localhost:3000/api/onesignal/register", { onesignal_player_id: "player-abcdef-123" }))
    expect(res.status).toBe(401)
    expect(state.adminCalls).toHaveLength(0)
  })

  it("avec session → écrit via service_role sur la ligne de la session (l'id du body est ignoré)", async () => {
    state.userId = "user-session"
    const { POST } = await import("@/app/api/onesignal/register/route")
    const res = await POST(
      post("http://localhost:3000/api/onesignal/register", { onesignal_player_id: "player-abcdef-123", id: "victim", user_id: "victim" }),
    )
    expect(res.status).toBe(200)
    expect(state.sessionFromCalls).toEqual([])
    expect(state.adminCalls).toHaveLength(1)
    const c = state.adminCalls[0]
    expect(c.table).toBe("profiles")
    expect(c.op).toBe("update")
    expect(c.payload.onesignal_player_id).toBe("player-abcdef-123")
    expect(c.eq).toEqual(["id", "user-session"])
  })

  it("identifiant invalide → 400, aucune écriture", async () => {
    state.userId = "user-session"
    const { POST } = await import("@/app/api/onesignal/register/route")
    const res = await POST(post("http://localhost:3000/api/onesignal/register", { onesignal_player_id: "x" }))
    expect(res.status).toBe(400)
    expect(state.adminCalls).toHaveLength(0)
  })
})

describe("/api/push/status", () => {
  beforeEach(() => { state.userId = null; state.sessionFromCalls = []; state.adminCalls = [] })

  it("GET sans session → 401, aucune lecture", async () => {
    const { GET } = await import("@/app/api/push/status/route")
    const res = await GET()
    expect(res.status).toBe(401)
    expect(state.adminCalls).toHaveLength(0)
  })

  it("GET avec session → lit SA ligne via service_role", async () => {
    state.userId = "user-session"
    const { GET } = await import("@/app/api/push/status/route")
    const res = await GET()
    expect(res.status).toBe(200)
    expect((await res.json()).playerId).toBe("player-abcdef-123")
    expect(state.sessionFromCalls).toEqual([])
    expect(state.adminCalls[0].eq).toEqual(["id", "user-session"])
  })
})

describe("sendPushToUser — lecture du destinataire par service_role", () => {
  it("n'utilise pas le client passé (session de l'expéditeur)", async () => {
    state.adminCalls = []
    const sessionClient = { from: () => { throw new Error("client de session utilisé") } }
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: "n1" }), { status: 200 }))
    vi.stubGlobal("fetch", fetchMock)
    vi.stubEnv("NEXT_PUBLIC_ONESIGNAL_APP_ID", "app-id")
    vi.stubEnv("ONESIGNAL_REST_API_KEY", "rest-key-test")
    const { sendPushToUser } = await import("@/lib/notifications/push")
    await sendPushToUser(sessionClient, "recipient-1", { title: "t", body: "b" })
    expect(state.adminCalls[0]).toMatchObject({ table: "profiles", eq: ["id", "recipient-1"] })
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })
})

describe("onesignal_player_id — garanties statiques", () => {
  it("aucun code navigateur ne sélectionne/écrit onesignal_player_id sur profiles", () => {
    const offenders: string[] = []
    for (const f of [...walk("app"), ...walk("components"), ...walk("hooks"), ...walk("lib")]) {
      const s = read(f)
      if (!/^\s*["']use client["']/m.test(s)) continue
      // lecture/écriture directe via supabase.from('profiles') ; l'envoi du jeton vers /api/onesignal/register (fetch) est autorisé
      for (const m of s.matchAll(/\.from\(\s*["']profiles["']\s*\)([\s\S]{0,400}?)(?:;|\n\s*\n)/g)) {
        if (/onesignal_player_id/.test(m[1])) offenders.push(f)
      }
    }
    expect(offenders).toEqual([])
  })

  it("côté serveur, tout accès à profiles.onesignal_player_id passe par createAdminClient (liste exhaustive)", () => {
    const allowed = [
      "app/api/onesignal/register/route.ts",
      "app/api/push/status/route.ts",
      "lib/notifications/push.ts",
      "lib/notifications/harmattan-digest.ts",
    ]
    const users = [...walk("app"), ...walk("lib")].filter((f) => {
      const s = read(f)
      return /\.from\(\s*["']profiles["']\s*\)/.test(s) && /select\([^)]*onesignal_player_id|update\(\{[^}]*onesignal_player_id|profileSelect/.test(s)
    })
    expect(users.sort()).toEqual([...allowed].sort())
    for (const f of allowed) expect(read(f)).toMatch(/createAdminClient|admin\b/)
    // les 3 chemins QA : jamais le client de session pour la colonne
    expect(read("app/api/onesignal/register/route.ts")).not.toMatch(/supabase\s*\n?\s*\.from\(["']profiles["']\)/)
    expect(read("app/api/push/status/route.ts")).not.toMatch(/supabase\s*\n?\s*\.from\(["']profiles["']\)/)
    expect(read("lib/notifications/push.ts")).not.toMatch(/\bsupabase\.from\(/)
  })

  it("087 : onesignal_player_id absent de tout GRANT SELECT, et du rollback de liste blanche", () => {
    const sql = read("scripts/schema/087_scg_exposure_lockdown.sql")
    const grant = sql.match(/GRANT SELECT \(([\s\S]*?)\) ON public\.profiles TO anon, authenticated;/)![1]
    expect(grant).not.toMatch(/onesignal_player_id/)
    expect(sql).not.toMatch(/GRANT[^;]*onesignal_player_id/i)
  })

  it("087 : en-tête = application STRICTEMENT APRÈS le déploiement de #71 et #73", () => {
    const head = read("scripts/schema/087_scg_exposure_lockdown.sql").split("\n").slice(0, 4).join("\n")
    expect(head).toContain("À appliquer STRICTEMENT APRÈS le déploiement de #71 et #73")
  })
})

describe("autres colonnes de profiles hors liste blanche — lectures de la session membre converties", () => {
  const own: [string, RegExp][] = [
    ["app/api/yelly/escalate/route.ts", /createAdminClient\(\)\s*\n?\s*\.from\("profiles"\)\s*\n?\s*\.select\("full_name, email"\)/],
    ["app/api/subscriptions/request/route.ts", /createAdminClient\(\)\s*\n?\s*\.from\("profiles"\)\s*\n?\s*\.select\("subscription_tier, user_type, full_name, phone"\)/],
    ["app/api/auth/link-email/route.ts", /createAdminClient\(\)\s*\n?\s*\.from\("profiles"\)\s*\n?\s*\.select\("phone, email, linked_email/],
    ["app/api/orders/[id]/pay/route.ts", /createAdminClient\(\)\s*\n?\s*\.from\("profiles"\)\s*\n?\s*\.select\("phone, full_name, email"\)/],
  ]
  for (const [f, re] of own) {
    it(`${f} : lecture service_role de la ligne de la session`, () => {
      const s = read(f)
      expect(s).toMatch(re)
      expect(s).toMatch(/\.eq\("id", user\.id\)/)
    })
  }
  it("pages navigateur (profil/lier, admin/layout) : profile_self() au lieu d'un select de colonnes PII", () => {
    for (const f of ["app/profil/lier/page.tsx", "app/admin/layout.tsx"]) {
      const s = read(f)
      expect(s).toContain('rpc("profile_self")')
      expect(s).not.toMatch(/\.from\(["']profiles["']\)\s*\n?\s*\.select\(/)
    }
  })
})
