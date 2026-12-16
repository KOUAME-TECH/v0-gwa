import { createHash } from "node:crypto"

/**
 * Évaluateur des règles de drapeaux (099, lot A #104) — compatible OpenFeature
 * (contexte d'évaluation + ciblage par règles + seau déterministe).
 *
 * Même algorithme que la fonction SQL public.gwa_flag_enabled (099) ; la parité est testée
 * avec les vecteurs partagés scripts/schema/tests/fixtures/099_vectors.json (vitest + PGlite).
 * Module serveur (node:crypto) : ne pas importer dans le proxy.
 */

export type FlagAudience = "all" | "beta" | "internal" | "test" | "allowlist"

export type FlagContext = {
  user_id?: string | null
  country?: string | null
  user_type?: string | null
  admin_role?: string | null
  is_beta?: boolean
  is_test?: boolean
}

export type FlagRule = {
  id: number
  flag_key: string
  priority: number
  country_code: string | null
  user_types: string[] | null
  admin_roles: string[] | null
  audience: FlagAudience
  allowlist: string[] | null
  rollout_percent: number
  enabled: boolean
  valid_from: string
  valid_to: string | null
  status: "active" | "retired"
}

/** Drapeaux qu'aucune règle ne peut allumer (wallet = agrément BCEAO ; D7/D8 ; 093/094). */
export const LOCKED_FLAGS: readonly string[] = [
  "wallet",
  "internal_wallet",
  "factoring",
  "profile_deletion",
  "zero_loss_guard",
]

export function isLockedFlag(key: string): boolean {
  return LOCKED_FLAGS.includes(key)
}

/** Seau 0..99 : 4 premiers octets (big-endian) de sha256(key ':' user_id) modulo 100. */
export function flagBucket(key: string, userId: string): number {
  const h = createHash("sha256").update(key + ":" + userId, "utf8").digest()
  return h.readUInt32BE(0) % 100
}

function ruleMatches(rule: FlagRule, ctx: FlagContext): boolean {
  if (rule.country_code !== null && rule.country_code !== (ctx.country ?? null)) return false
  if (rule.user_types !== null && !(ctx.user_type && rule.user_types.includes(ctx.user_type))) return false
  if (rule.admin_roles !== null && !(ctx.admin_role && rule.admin_roles.includes(ctx.admin_role))) return false
  switch (rule.audience) {
    case "all":
      return true
    case "beta":
      return ctx.is_beta === true
    case "internal":
      return Boolean(ctx.admin_role)
    case "test":
      return ctx.is_test === true
    case "allowlist":
      return Boolean(ctx.user_id) && (rule.allowlist ?? []).includes(String(ctx.user_id))
    default:
      return false
  }
}

/**
 * Sans règle active à la date : valeur actuelle (feature_flags.is_active_public).
 * Avec règles : la première qui correspond (priority, id) décide ; aucune → false (fail-closed).
 */
export function evaluateFlag(input: {
  key: string
  legacy: boolean
  rules: FlagRule[]
  ctx?: FlagContext
  at?: Date
}): boolean {
  const ctx = input.ctx ?? {}
  if (isLockedFlag(input.key)) return input.legacy === true
  const at = (input.at ?? new Date()).getTime()
  const active = input.rules
    .filter(
      (r) =>
        r.flag_key === input.key &&
        r.status === "active" &&
        new Date(r.valid_from).getTime() <= at &&
        (r.valid_to === null || new Date(r.valid_to).getTime() > at),
    )
    .sort((a, b) => a.priority - b.priority || a.id - b.id)
  if (active.length === 0) return input.legacy === true
  for (const rule of active) {
    if (!ruleMatches(rule, ctx)) continue
    if (!rule.enabled) return false
    if (rule.rollout_percent >= 100) return true
    if (rule.rollout_percent <= 0 || !ctx.user_id) return false
    return flagBucket(input.key, String(ctx.user_id)) < rule.rollout_percent
  }
  return false
}
