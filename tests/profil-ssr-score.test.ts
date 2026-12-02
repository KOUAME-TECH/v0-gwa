import { describe, expect, it, vi } from "vitest"
import { createElement } from "react"
import { renderToString } from "react-dom/server"

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => {}, replace: () => {}, refresh: () => {} }),
  usePathname: () => "/profil",
}))
vi.mock("@/lib/supabase/client", () => ({ createClient: () => ({}) }))
vi.mock("@/hooks/use-feature-flag", () => ({ useFeatureFlag: () => ({ enabled: false, loading: false }) }))

import ProfilScreen from "@/app/profil/profil-screen"
import AffacturageScreen from "@/app/affacturage/affacturage-screen"
import { scgBadgeLabel } from "@/lib/scg/badge-labels"
import { ownScgFromProfileSelfRow } from "@/lib/scg/own-score"

const profile = {
  id: "u1",
  full_name: "Test Membre",
  avatar_url: null,
  bio: null,
  user_type: "buyer",
  city: "Abidjan",
  country: "CI",
  is_verified: false,
}
const scg = ownScgFromProfileSelfRow({ scg_score: 137, scg_badge: "insuffisant", scg_calculated_at: "2026-12-02T09:52:00Z" })

describe("Badge SCG : une seule source (base / API), pas de libellé recalculé depuis le score", () => {
  it("scgBadgeLabel : libellés de la base, repli « Insuffisant » sans badge", () => {
    expect(scgBadgeLabel("insuffisant")).toBe("Insuffisant")
    expect(scgBadgeLabel("debutant")).toBe("Débutant")
    expect(scgBadgeLabel("excellence")).toBe("Excellence")
    expect(scgBadgeLabel(null)).toBe("Insuffisant")
  })

  it("/profil, score 137 + badge « insuffisant » : affiche « Insuffisant », jamais « Débutant »", () => {
    const html = renderToString(createElement(ProfilScreen, { profile, partial: false, initialScg: scg }))
    expect(html).toContain("137 / 1000")
    expect(html).toContain("Insuffisant")
    expect(html).not.toContain("Débutant")
  })

  it("/profil affiche le badge de la base même s'il diffère du palier du score", () => {
    const other = ownScgFromProfileSelfRow({ scg_score: 137, scg_badge: "actif", scg_calculated_at: "2026-12-02T09:52:00Z" })
    const html = renderToString(createElement(ProfilScreen, { profile, partial: false, initialScg: other }))
    expect(html).toContain("Actif")
  })
})

describe("Rendu serveur : le score est dans le HTML du composant (pas d'attente côté client)", () => {
  it("/profil : score et carte dès renderToString", () => {
    const html = renderToString(createElement(ProfilScreen, { profile, partial: false, initialScg: scg }))
    expect(html).toContain('data-testid="scg-card"')
    expect(html).toContain("137 / 1000")
  })

  it("/affacturage : carte de score dès renderToString (libellé « Votre score »)", () => {
    const html = renderToString(createElement(AffacturageScreen, { initialScg: scg }))
    expect(html).toContain("Votre score")
    expect(html).toContain("137 / 1000")
    expect(html).not.toContain("Votre éligibilité")
  })

  it("/affacturage drapeau éteint : « Service indisponible », pas de formulaire", () => {
    const html = renderToString(createElement(AffacturageScreen, { initialScg: scg, serviceDisabled: true }))
    expect(html).toContain("Service indisponible")
    expect(html).toContain('data-testid="affacturage-indisponible"')
    expect(html).not.toContain("Votre score")
  })

  it("profil jamais calculé : « Pas encore calculé », jamais « 0 / 1000 »", () => {
    const html = renderToString(
      createElement(ProfilScreen, { profile, partial: false, initialScg: ownScgFromProfileSelfRow({ scg_score: 0, scg_calculated_at: null }) }),
    )
    expect(html).toContain("Pas encore calculé")
    expect(html).not.toContain("0 / 1000")
  })
})
