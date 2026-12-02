/**
 * En-têtes next.config : no-store sur les pages privées / de session, et
 * connect-src CSP (Sentry, GeniusPay). Vérifié aussi par curl sur `next start`.
 */
import { describe, it, expect } from "vitest"
import nextConfig, { PRIVATE_NO_STORE, PRIVATE_NO_STORE_PREFIXES } from "../next.config.mjs"

type HeaderRule = { source: string; headers: { key: string; value: string }[] }

async function rules(): Promise<HeaderRule[]> {
  const cfg = nextConfig as unknown as { headers: () => Promise<HeaderRule[]> }
  return cfg.headers()
}

function headerFor(all: HeaderRule[], source: string, key: string): string | undefined {
  const r = all.find((x) => x.source === source)
  return r?.headers.find((h) => h.key.toLowerCase() === key.toLowerCase())?.value
}

describe("Cache-Control private, no-store", () => {
  it("couvre les pages privées historiques (#58) et les ajouts QA Lot C", () => {
    for (const p of [
      "/profil",
      "/admin",
      "/dashboard",
      "/wallet",
      "/messages",
      "/panier",
      "/commandes",
      "/notifications",
      "/publier",
      "/favoris",
      "/auth",
    ]) {
      expect(PRIVATE_NO_STORE_PREFIXES).toContain(p)
    }
    expect(PRIVATE_NO_STORE).toBe("private, no-store")
  })

  it("pose l'en-tête sur la page et ses sous-chemins (dont /auth/login)", async () => {
    const all = await rules()
    for (const p of PRIVATE_NO_STORE_PREFIXES) {
      expect(headerFor(all, p, "Cache-Control"), p).toBe("private, no-store")
      expect(headerFor(all, `${p}/:path*`, "Cache-Control"), `${p}/:path*`).toBe("private, no-store")
    }
  })

  it("/payout (et /wallet) : private, no-store au lieu de public, max-age=0", async () => {
    const all = await rules()
    for (const p of ["/payout", "/payout/:path*", "/wallet", "/affacturage", "/facture/:path*"]) {
      expect(headerFor(all, p, "Cache-Control"), p).toBe("private, no-store")
    }
  })

  it("ne touche pas les pages publiques en cache (marketplace)", async () => {
    const all = await rules()
    expect(all.some((r) => r.source.startsWith("/marketplace"))).toBe(false)
  })
})

describe("CSP connect-src", () => {
  async function csp() {
    const all = await rules()
    return headerFor(all, "/(.*)", "Content-Security-Policy") || ""
  }
  function directive(policy: string, name: string): string[] {
    const d = policy.split(";").map((x) => x.trim()).find((x) => x.startsWith(name)) || ""
    return d.split(/\s+/).slice(1)
  }

  it("garde uniquement les domaines appelés par le navigateur", async () => {
    const sources = directive(await csp(), "connect-src")
    for (const s of [
      "'self'",
      "https://*.supabase.co",
      "wss://*.supabase.co",
      "https://onesignal.com",
      "https://*.onesignal.com",
      "https://api.onesignal.com",
      "https://*.sentry.io",
      "https://*.ingest.sentry.io",
    ]) {
      expect(sources).toContain(s)
    }
  })

  it("retire les domaines appelés seulement côté serveur ou trop larges", async () => {
    const sources = directive(await csp(), "connect-src")
    for (const s of [
      "https://api.openai.com",
      "https://api.groq.com",
      "https://*.vercel.app",
      "https://*.upstash.io",
      "https://api.open-meteo.com",
      "https://nominatim.openstreetmap.org",
      "https://*.geniuspay.ci",
    ]) {
      expect(sources).not.toContain(s)
    }
  })

  it("garde object-src none, sans unsafe-eval", async () => {
    const policy = await csp()
    expect(policy).toMatch(/object-src 'none'/)
    expect(policy).not.toMatch(/unsafe-eval/)
  })

  it("documente le maintien d'unsafe-inline (décision validée)", async () => {
    const policy = await csp()
    expect(directive(policy, "script-src")).toContain("'unsafe-inline'")
  })
})
