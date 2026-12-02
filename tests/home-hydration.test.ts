import { beforeEach, describe, expect, it, vi } from "vitest"
import { createElement } from "react"
import { renderToString } from "react-dom/server"
import { readFileSync } from "node:fs"

/**
 * React #418 sur la Preview #78 : la régénération ISR de l'accueil sur Vercel rend la route « / »
 * sous « /index » (charge utile Flight `c:["","index"]`). usePathname() valait « /index » dans le HTML
 * serveur (ni navigation, ni marge basse) et « / » dans le navigateur (navigation présente).
 */
const nav = { pathname: "/" as string | null }

vi.mock("next/navigation", () => ({
  usePathname: () => nav.pathname,
  useRouter: () => ({ push: () => {}, replace: () => {}, refresh: () => {}, prefetch: () => {} }),
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock("@/lib/supabase/client", () => ({ createClient: () => ({ auth: { getUser: async () => ({ data: { user: null } }) } }) }))

import { normalizeShellPathname, shouldShowBottomNav, shouldShowDesktopNav } from "@/lib/navigation/shell-routes"
import { AppShell } from "@/components/layout/app-shell"

describe("accueil régénéré par l'ISR : chemin « /index »", () => {
  it("normalizeShellPathname ramène « /index » à « / » et ne touche rien d'autre", () => {
    expect(normalizeShellPathname("/index")).toBe("/")
    expect(normalizeShellPathname("/")).toBe("/")
    expect(normalizeShellPathname("/marketplace")).toBe("/marketplace")
    expect(normalizeShellPathname("/indexation")).toBe("/indexation")
    expect(normalizeShellPathname(null)).toBeNull()
  })

  it("sans normalisation, « /index » n'est pas une page du shell (cause du #418)", () => {
    expect(shouldShowBottomNav("/index")).toBe(false)
    expect(shouldShowBottomNav(normalizeShellPathname("/index"))).toBe(true)
    expect(shouldShowDesktopNav(normalizeShellPathname("/index"))).toBe(true)
  })
})

describe("AppShell : même HTML serveur pour « / » et « /index »", () => {
  beforeEach(() => {
    nav.pathname = "/"
  })

  it("le rendu serveur sous « /index » est identique au rendu du navigateur sous « / »", () => {
    const children = createElement("div", null, "contenu")
    nav.pathname = "/"
    const browser = renderToString(createElement(AppShell, null, children))
    nav.pathname = "/index"
    const isrServer = renderToString(createElement(AppShell, null, children))
    expect(isrServer).toBe(browser)
    expect(browser).toContain("Navigation principale")
    expect(browser).toContain("Navigation bureau")
    expect(isrServer).toContain("pb-[calc(4.75rem+env(safe-area-inset-bottom))]")
  })
})

describe("garde-fous", () => {
  it("les composants du shell passent par useShellPathname, pas par usePathname direct", () => {
    for (const f of [
      "components/layout/app-shell.tsx",
      "components/bottom-nav.tsx",
      "components/navigation.tsx",
      "components/layout/admin-mode-banner.tsx",
      "components/dev/incomplete-route-banner.tsx",
      "components/yelly/yelly-provider.tsx",
      "components/yelly/yelly-panel.tsx",
      "hooks/use-hide-on-scroll.ts",
    ]) {
      const src = readFileSync(f, "utf8")
      expect(src, f).toContain("useShellPathname")
      expect(src, f).not.toMatch(/import\s*\{[^}]*\busePathname\b[^}]*\}\s*from\s*"next\/navigation"/)
    }
  })

  it("next/image : quality 60 (cartes, avatars) fait partie des qualités autorisées", () => {
    const cfg = readFileSync("next.config.mjs", "utf8")
    expect(cfg).toMatch(/qualities:\s*\[\s*60\s*,\s*75\s*\]/)
    for (const f of ["components/feed/home-first-card.tsx", "components/feed/optimized-avatar.tsx"]) {
      expect(readFileSync(f, "utf8")).toContain("quality={60}")
    }
  })
})
