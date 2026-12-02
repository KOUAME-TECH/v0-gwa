import { clampScg } from "@/lib/scg/scale"
import type { SCGDimensions } from "@/lib/scg/engine"
import { dimensionsFromRow } from "@/lib/scg/row"

/** Score du compte connecté, prêt pour l'affichage (/profil, /affacturage). */
export type OwnScgScore = {
  score_total: number
  badge: string
  bancable: boolean
  calculated_at: string | null
  dimensions: SCGDimensions | null
}

/** Nombre fini, y compris une chaîne numérique (sérialisation parfois en string). */
export function finiteScore(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value)
    if (Number.isFinite(n)) return n
  }
  return null
}

export function isoDateOrNull(value: unknown): string | null {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString()
  if (typeof value === "string" && value.trim()) return value.trim()
  return null
}

/**
 * Un profil jamais calculé a score_total = 0 ET aucune date de calcul : on affiche
 * « Pas encore calculé » et non « 0 / 1000 ». Un 0 réellement calculé a une date.
 */
export function isScgCalculated(score: Pick<OwnScgScore, "score_total" | "calculated_at"> | null | undefined): boolean {
  return !!score && (score.score_total > 0 || score.calculated_at != null)
}

function dimensionsFromUnknown(value: unknown): SCGDimensions | null {
  if (!value || typeof value !== "object") return null
  const d = value as Record<string, unknown>
  // Forme API : { character, capacity, ... } ou ligne SQL / scg_criteria.
  if (finiteScore(d.character) != null) {
    return {
      character: finiteScore(d.character) ?? 0,
      capacity: finiteScore(d.capacity) ?? 0,
      capital: finiteScore(d.capital) ?? 0,
      collateral: finiteScore(d.collateral) ?? 0,
      conditions: finiteScore(d.conditions) ?? 0,
    }
  }
  return dimensionsFromRow(d)
}

/**
 * Parse le JSON de GET /api/scg/me (et formes proches).
 * Un score existe dès que `score_total` (ou `scg_score`) est un nombre fini :
 * on n'exige PAS `calculated_at`. L'exiger affichait « Pas encore calculé »
 * alors que le score était présent (régression du client de #74).
 */
export function parseOwnScgPayload(body: unknown): OwnScgScore | null {
  if (!body || typeof body !== "object") return null
  const root = body as Record<string, unknown>
  const nested =
    root.score && typeof root.score === "object"
      ? (root.score as Record<string, unknown>)
      : root.data && typeof root.data === "object" && (root.data as Record<string, unknown>).score
        ? ((root.data as Record<string, unknown>).score as Record<string, unknown>)
        : root
  const total = finiteScore(nested.score_total ?? nested.scg_score)
  if (total == null) return null
  return {
    score_total: clampScg(total),
    badge: typeof nested.badge === "string" ? nested.badge : typeof nested.scg_badge === "string" ? nested.scg_badge : "insuffisant",
    bancable: nested.bancable === true || nested.scg_bancable === true,
    calculated_at: isoDateOrNull(nested.calculated_at ?? nested.scg_calculated_at),
    dimensions: dimensionsFromUnknown(nested.dimensions) ?? dimensionsFromUnknown(nested),
  }
}

/**
 * Logique du client #74 (profil-screen) : exiger calculated_at ET un score_total
 * de type number. Conservée pour le test de régression — ne plus l'utiliser en prod.
 */
export function legacyParseOwnScgAfter74(body: unknown): number | null {
  const score = body && typeof body === "object" ? (body as { score?: { score_total?: unknown; calculated_at?: unknown } }).score : undefined
  const calculated = !!score?.calculated_at && typeof score.score_total === "number"
  return calculated ? (score!.score_total as number) : null
}

/**
 * Extrait le score d'une ligne `profile_self()` (SECURITY DEFINER, colonnes scg_*
 * incluses). Ces colonnes ne sont pas copiées dans DisplayedProfile.
 */
export function ownScgFromProfileSelfRow(row: Record<string, unknown> | null | undefined): OwnScgScore | null {
  if (!row) return null
  const total = finiteScore(row.scg_score)
  const calculatedAt = isoDateOrNull(row.scg_calculated_at)
  if (total == null && !calculatedAt) return null
  const criteria = row.scg_criteria && typeof row.scg_criteria === "object" ? (row.scg_criteria as Record<string, unknown>) : null
  return {
    score_total: clampScg(total ?? 0),
    badge: typeof row.scg_badge === "string" ? row.scg_badge : "insuffisant",
    bancable: row.scg_bancable === true,
    calculated_at: calculatedAt,
    dimensions: dimensionsFromUnknown(criteria) ?? dimensionsFromUnknown(row),
  }
}
