import { afterEach, describe, expect, it, vi } from "vitest"
import robots from "@/app/robots"
import sitemap from "@/app/sitemap"
import { PUBLIC_SITEMAP_PATHS, ROBOTS_DISALLOW, SITE_URL } from "@/lib/seo/site"
import { PRIVATE_ROUTE_PREFIXES } from "@/lib/routes/private-prefixes.mjs"
import { pageMetadata } from "@/lib/seo/metadata"
import { translate, DEFAULT_LOCALE } from "@/lib/i18n/dictionaries"

describe("robots et sitemap", () => {
  it("robots : base mygwa.org, sitemap annoncé, pages privées et API interdites", () => {
    const r = robots()
    expect(r.sitemap).toBe(`${SITE_URL}/sitemap.xml`)
    const rule = Array.isArray(r.rules) ? r.rules[0] : r.rules
    for (const p of PRIVATE_ROUTE_PREFIXES.filter((x) => x !== "/auth")) expect(rule.disallow).toContain(p)
    expect(rule.disallow).not.toContain("/auth") // noindex doit rester lisible
    expect(rule.disallow).toContain("/api/")
  })

  afterEach(() => vi.unstubAllEnvs())

  it("sitemap : seulement des pages publiques en https://mygwa.org", async () => {
    // Test hermétique : sans variables Supabase, aucune requête réseau (pages statiques seulement).
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "")
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "")
    const entries = await sitemap()
    expect(entries.length).toBeGreaterThanOrEqual(PUBLIC_SITEMAP_PATHS.length)
    for (const e of entries) {
      expect(e.url.startsWith(`${SITE_URL}/`) || e.url === `${SITE_URL}/`).toBe(true)
      expect(ROBOTS_DISALLOW.some((d) => d.endsWith("/") ? new URL(e.url).pathname.startsWith(d) : new URL(e.url).pathname === d)).toBe(false)
    }
  })
})

describe("métadonnées", () => {
  it("canonical, Open Graph et Twitter pour une page publique", () => {
    const m = pageMetadata({ title: "Aide", description: "d", path: "/aide" })
    expect(m.alternates?.canonical).toBe("/aide")
    expect(m.openGraph).toMatchObject({ url: "/aide", siteName: "GWA" })
    expect(m.twitter).toMatchObject({ card: "summary_large_image" })
  })
  it("noindex pour les pages d'authentification", () => {
    const m = pageMetadata({ title: "Connexion", noindex: true })
    expect(m.robots).toMatchObject({ index: false, follow: false })
    expect(m.alternates).toBeUndefined()
  })
})

describe("i18n FR/EN", () => {
  it("français par défaut, anglais traduit, repli sur le français", () => {
    expect(DEFAULT_LOCALE).toBe("fr")
    expect(translate("fr", "home.buy")).toBe("Acheter")
    expect(translate("en", "home.buy")).toBe("Buy")
    expect(translate("en", "lang.fr")).toBe("Français")
    expect(translate("en", "home.buyAria", { name: "Piment" })).toBe("Buy Piment")
  })
})
