import { describe, it, expect } from "vitest"
import { readFileSync } from "node:fs"
import { roleCanRequestFactoring } from "@/lib/factoring/eligibility"

/**
 * Gates de POST /api/factoring après B0 :
 *  - drapeau `factoring` (fail-closed) ;
 *  - rôle vendeur (producteur / coopérative) ;
 *  - PLUS de refus automatique sur le SCG : revue humaine (avis juridique du 25/11).
 * Comportement HTTP détaillé : tests/backoffice-b0.test.ts.
 */
describe("API factoring — gates (B0)", () => {
  it("acheteur refusé par le gate rôle, même avec un bon score", () => {
    expect(roleCanRequestFactoring("acheteur")).toBe(false)
  })

  it("producteur et coopérative passent le gate rôle, quel que soit le score", () => {
    expect(roleCanRequestFactoring("producteur")).toBe(true)
    expect(roleCanRequestFactoring("cooperative")).toBe(true)
  })

  it("la route n'applique plus de seuil SCG et vérifie le drapeau", () => {
    const src = readFileSync("app/api/factoring/route.ts", "utf8")
    expect(src).not.toMatch(/isFactoringEligible|SCG_NOT_ELIGIBLE/)
    expect(src).toMatch(/isFactoringEnabled\(\)/)
  })
})
