/**
 * Registre de paramètres (099, lot A #104) — logique pure, sans dépendance serveur.
 *
 * resolveParam reproduit public.gwa_param : valeur « active » en vigueur à la date, la plus
 * spécifique (pays + portée → pays → global + portée → global), sinon défaut du catalogue.
 * validateParamValue reproduit public.gwa_config_validate (mêmes messages).
 * Parité testée avec scripts/schema/tests/fixtures/099_vectors.json (vitest + PGlite).
 */

export type ParamSensitivity = "normal" | "sensitive" | "regulated"

export type ParamValueRow = {
  key: string
  country_code: string | null
  scope: Record<string, unknown>
  value: unknown
  effective_from: string
  effective_to: string | null
  status: "active" | "retired"
}

export type ParamSchema = {
  type?: "number" | "integer" | "boolean" | "string"
  minimum?: number
  maximum?: number
  enum?: unknown[]
}

/** JSON canonique (clés triées) : égalité de portée identique à l'égalité jsonb. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]"
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>
    return "{" + Object.keys(o).sort().map((k) => JSON.stringify(k) + ":" + canonicalJson(o[k])).join(",") + "}"
  }
  return JSON.stringify(value)
}

const EMPTY = "{}"

export function resolveParam(input: {
  rows: ParamValueRow[]
  defaults: Record<string, unknown>
  key: string
  country?: string | null
  scope?: Record<string, unknown> | null
  at?: Date
}): unknown {
  const at = (input.at ?? new Date()).getTime()
  const scope = canonicalJson(input.scope ?? {})
  const candidates = input.rows.filter((v) => {
    if (v.key !== input.key || v.status !== "active") return false
    if (new Date(v.effective_from).getTime() > at) return false
    if (v.effective_to !== null && new Date(v.effective_to).getTime() <= at) return false
    if (v.country_code !== null && v.country_code !== (input.country ?? null)) return false
    const s = canonicalJson(v.scope ?? {})
    return s === EMPTY || s === scope
  })
  const rank = (v: ParamValueRow) =>
    (v.country_code !== null ? 2 : 0) + (canonicalJson(v.scope ?? {}) !== EMPTY ? 1 : 0)
  candidates.sort((a, b) => rank(b) - rank(a))
  if (candidates.length > 0) return candidates[0].value
  return Object.prototype.hasOwnProperty.call(input.defaults, input.key) ? input.defaults[input.key] : null
}

function deepEqual(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b)
}

export function validateParamValue(schema: ParamSchema, value: unknown): string | null {
  const t = schema.type
  if (t === "number" || t === "integer") {
    if (typeof value !== "number" || !Number.isFinite(value)) return "nombre attendu"
    if (t === "integer" && !Number.isInteger(value)) return "entier attendu"
    if (schema.minimum !== undefined && value < schema.minimum) return "valeur sous le minimum"
    if (schema.maximum !== undefined && value > schema.maximum) return "valeur au-dessus du maximum"
  } else if (t === "boolean") {
    if (typeof value !== "boolean") return "booléen attendu"
  } else if (t === "string") {
    if (typeof value !== "string") return "texte attendu"
  } else if (t !== undefined) {
    return "type de schéma non géré"
  }
  if (schema.enum && !schema.enum.some((e) => deepEqual(e, value))) return "valeur hors liste"
  return null
}
