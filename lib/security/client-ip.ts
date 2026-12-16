/**
 * IP du client, lue dans un en-tête que le visiteur ne peut pas forger.
 *
 * Sur Vercel, `x-vercel-forwarded-for` et `x-real-ip` sont posés par la plateforme.
 * `x-forwarded-for` peut contenir des entrées ajoutées par le client : sa
 * PREMIÈRE entrée est donc falsifiable. En dernier recours seulement, on prend
 * sa DERNIÈRE entrée, celle ajoutée par le proxy le plus proche.
 */
type HeaderGetter = { get(name: string): string | null }

const MAX_IP_LENGTH = 45 // IPv6 la plus longue

function clean(value: string | null | undefined): string | null {
  const v = (value || "").trim()
  if (!v || v.length > MAX_IP_LENGTH || /[\s"'<>]/.test(v)) return null
  return v
}

function firstEntry(value: string | null): string | null {
  return clean(value?.split(",")[0])
}

function lastEntry(value: string | null): string | null {
  const parts = (value || "").split(",").map((p) => p.trim()).filter(Boolean)
  return clean(parts[parts.length - 1])
}

export function resolveClientIp(headers: HeaderGetter): string {
  return (
    firstEntry(headers.get("x-vercel-forwarded-for")) ||
    clean(headers.get("x-real-ip")) ||
    lastEntry(headers.get("x-forwarded-for")) ||
    "unknown"
  )
}

/** Même règle, `null` si aucune IP fiable (colonnes d'audit nullable). */
export function resolveClientIpOrNull(headers: HeaderGetter): string | null {
  const ip = resolveClientIp(headers)
  return ip === "unknown" ? null : ip
}

/**
 * IP du client pour les plafonds par IP de l'OTP e-mail (QA PR #89 @52b0070).
 * Les en-têtes x-real-ip et x-forwarded-for ne sont fiables que si un proxy de confiance les réécrit :
 *  - sur Vercel (VERCEL=1 ou VERCEL_ENV défini) : règle habituelle (x-vercel-forwarded-for, x-real-ip, dernière entrée XFF) ;
 *  - derrière un proxy de confiance déclaré (TRUSTED_PROXY_HEADERS=true) : même règle ;
 *  - sinon : aucune IP fiable → un seul seau commun « untrusted ». Les plafonds restent appliqués, sans
 *    qu'un client puisse les contourner en faisant tourner un en-tête.
 */
export function trustedProxyHeaders(): boolean {
  if (process.env.VERCEL === "1" || process.env.VERCEL_ENV) return true
  return process.env.TRUSTED_PROXY_HEADERS === "true"
}

export const UNTRUSTED_CLIENT_IP = "untrusted"

export function resolveRateLimitClientIp(headers: HeaderGetter): string {
  return trustedProxyHeaders() ? resolveClientIp(headers) : UNTRUSTED_CLIENT_IP
}
