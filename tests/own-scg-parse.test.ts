import { describe, expect, it } from "vitest"
import {
  legacyParseOwnScgAfter74,
  ownScgFromProfileSelfRow,
  parseOwnScgPayload,
} from "@/lib/scg/own-score"

/**
 * Forme réaliste de GET /api/scg/me (handler /api/scg/[profileId]),
 * calée sur une ligne scg_scores 5c-v1 de prod (compte de test, sans PII) :
 * score_total integer 137, piliers smallint, created_at timestamptz.
 */
const PROD_LIKE_ME = {
  score: {
    profile_id: "a3559fee-0000-4000-8000-000000000000",
    score_total: 137,
    badge: "insuffisant",
    badge_label: "Insuffisant",
    bancable: false,
    calculated_at: "2026-12-02T09:52:00.000Z",
    dimensions: {
      character: 23,
      capacity: 4,
      capital: 0,
      collateral: 0,
      conditions: 46,
    },
    recommandation: "r",
  },
  history: [],
}

describe("parseOwnScgPayload — formes de /api/scg/me", () => {
  it("accepte la forme réelle de la route (score.score_total number + calculated_at ISO)", () => {
    const parsed = parseOwnScgPayload(PROD_LIKE_ME)
    expect(parsed).not.toBeNull()
    expect(parsed!.score_total).toBe(137)
    expect(parsed!.badge).toBe("insuffisant")
    expect(parsed!.bancable).toBe(false)
    expect(parsed!.calculated_at).toBe("2026-12-02T09:52:00.000Z")
    expect(parsed!.dimensions?.character).toBe(23)
  })

  it("RÉGRESSION #74 : un 200 sans calculated_at mais avec score_total 137 n'est plus « pas calculé »", () => {
    const body = { score: { score_total: 137, badge: "insuffisant", bancable: false, calculated_at: null, dimensions: null } }
    // L'ancien client exigeait calculated_at ET typeof score_total === "number" : null → « Pas encore calculé ».
    expect(legacyParseOwnScgAfter74(body)).toBeNull()
    const parsed = parseOwnScgPayload(body)
    expect(parsed?.score_total).toBe(137)
  })

  it("RÉGRESSION #74 : score_total en chaîne numérique (sinon typeof !== 'number')", () => {
    const body = { score: { score_total: "137", calculated_at: "2026-12-02T09:52:00Z", badge: "insuffisant" } }
    expect(legacyParseOwnScgAfter74(body)).toBeNull()
    expect(parseOwnScgPayload(body)?.score_total).toBe(137)
  })

  it("RÉGRESSION #74 : calculated_at Date puis ISO, ou objet score à la racine", () => {
    expect(parseOwnScgPayload({ score_total: 137, badge: "actif", bancable: true })?.score_total).toBe(137)
    const fromDate = parseOwnScgPayload({
      score: { score_total: 137, calculated_at: new Date("2026-12-02T09:52:00Z") },
    })
    expect(fromDate?.calculated_at).toBe("2026-12-02T09:52:00.000Z")
  })

  it("absence de score → null (vrai « Pas encore calculé »)", () => {
    expect(parseOwnScgPayload({ score: { calculated_at: null, score_total: null } })).toBeNull()
    expect(parseOwnScgPayload({ error: "Non authentifié" })).toBeNull()
    expect(parseOwnScgPayload(null)).toBeNull()
  })
})

describe("ownScgFromProfileSelfRow — ce que /profil jette depuis #48 jusqu'à #74", () => {
  it("extrait scg_* d'une ligne profile_self (score 137, 5C dans scg_criteria)", () => {
    const scg = ownScgFromProfileSelfRow({
      id: "u1",
      full_name: "Compte test",
      scg_score: 137,
      scg_badge: "insuffisant",
      scg_bancable: false,
      scg_calculated_at: "2026-12-02T09:52:35+00",
      scg_criteria: { model: "5c-v1", character: 23, capacity: 4, capital: 0, collateral: 0, conditions: 46 },
    })
    expect(scg?.score_total).toBe(137)
    expect(scg?.dimensions).toEqual({
      character: 23,
      capacity: 4,
      capital: 0,
      collateral: 0,
      conditions: 46,
    })
    expect(scg?.calculated_at).toContain("2026-12-02")
  })

  it("retourne null si la ligne n'a ni score ni date (repli liste blanche)", () => {
    expect(ownScgFromProfileSelfRow({ id: "u1", full_name: "X" })).toBeNull()
  })
})
