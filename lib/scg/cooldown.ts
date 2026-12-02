import { SCG_MODEL_VERSION } from "@/lib/scg/five-c"

/** Un snapshot 5C de moins de 24 h bloque tout nouveau calcul (sauf admin avec `force`). */
export const SCG_COOLDOWN_MS = 24 * 60 * 60 * 1000

/**
 * Date à partir de laquelle un nouveau calcul est permis, ou null s'il l'est déjà.
 * Seul un dernier snapshot du modèle courant (5c-v1) déclenche le cooldown : un ancien calcul
 * (avant les 5C) doit pouvoir être recalculé immédiatement.
 */
export function scgNextAllowedAt(
  latest: { model_version?: string | null; created_at?: string | null } | null | undefined,
  now: number = Date.now(),
): number | null {
  if (!latest || latest.model_version !== SCG_MODEL_VERSION || !latest.created_at) return null
  const created = Date.parse(String(latest.created_at))
  if (!Number.isFinite(created)) return null
  const next = created + SCG_COOLDOWN_MS
  return next > now ? next : null
}
