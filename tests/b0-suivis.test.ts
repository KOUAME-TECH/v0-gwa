import { describe, expect, it } from "vitest"
import { readFileSync, readdirSync, statSync } from "node:fs"
import { join } from "node:path"
import nextConfig, { PRIVATE_NO_STORE } from "../next.config.mjs"
import { adminJson, denyAdminAccess, ADMIN_NO_STORE_VALUE } from "@/lib/auth/admin-response"

type HeaderRule = { source: string; headers: { key: string; value: string }[] }

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f)
    return statSync(p).isDirectory() ? walk(p) : [p]
  })
}

describe("adminJson / denyAdminAccess — Cache-Control private, no-store", () => {
  it("401, 403 et 200 portent private, no-store (plus de public, max-age=0)", () => {
    expect(ADMIN_NO_STORE_VALUE).toBe("private, no-store")
    const a = adminJson({ error: "x" }, 401)
    const b = denyAdminAccess({ user: null, error: "Non authentifié" })
    const c = denyAdminAccess({ user: { id: "u1" }, error: "Accès refusé" })
    const d = adminJson({ ok: true }, 200)
    expect(a.status).toBe(401)
    expect(b.status).toBe(401)
    expect(c.status).toBe(403)
    expect(d.status).toBe(200)
    for (const res of [a, b, c, d]) {
      expect(res.headers.get("Cache-Control")).toBe("private, no-store")
    }
  })

  it("toutes les réponses 401/403 des routes /api/admin passent par le helper (ou posent déjà no-store)", () => {
    const files = walk("app/api/admin").filter((f) => /route\.tsx?$/.test(f))
    expect(files.length).toBeGreaterThan(10)
    for (const f of files) {
      const src = readFileSync(f, "utf8")
      // Toute réponse 401/403 construite ici doit passer par adminJson / denyAdminAccess.
      expect(src, f).not.toMatch(/NextResponse\.json\([\s\S]{0,300}status:\s*40[13](?![\s\S]{0,80}no-store)/)
      // Les routes de suppression de profils (#90) ont leur propre helper json() basé sur NO_STORE (private, no-store).
      expect(src, f).toMatch(/denyAdminAccess|adminJson|NO_STORE/)
    }
  })

  it("le proxy pose private, no-store sur les 401/403 /api/admin", () => {
    const src = readFileSync("proxy.ts", "utf8")
    expect(src).toMatch(/pathname\.startsWith\("\/api\/"\)[\s\S]{0,400}status: 401, headers: \{ "Cache-Control": PRIVATE_NO_STORE \}/)
    expect(src).toMatch(/status: 403, headers: \{ "Cache-Control": PRIVATE_NO_STORE \}/)
    expect(src).toMatch(/pathname\.startsWith\("\/api\/admin"\)[\s\S]{0,200}Cache-Control", PRIVATE_NO_STORE/)
  })

  it("next.config pose private, no-store sur /api/admin et ses sous-chemins", async () => {
    const cfg = nextConfig as unknown as { headers: () => Promise<HeaderRule[]> }
    const all = await cfg.headers()
    const headerFor = (source: string) =>
      all.find((x) => x.source === source)?.headers.find((h) => h.key === "Cache-Control")?.value
    expect(PRIVATE_NO_STORE).toBe("private, no-store")
    expect(headerFor("/api/admin")).toBe("private, no-store")
    expect(headerFor("/api/admin/:path*")).toBe("private, no-store")
  })
})

describe("POST /api/scg/calculate — ordre du contrôle force", () => {
  it("le source examine `force` avant le cooldown", () => {
    const src = readFileSync("app/api/scg/calculate/route.ts", "utf8")
    const body = src.slice(src.indexOf("export async function POST"))
    const forceAt = body.indexOf("if (body?.force === true)")
    const cooldownAt = body.indexOf("scgNextAllowedAt(")
    expect(forceAt).toBeGreaterThan(0)
    expect(cooldownAt).toBeGreaterThan(forceAt)
  })
})
