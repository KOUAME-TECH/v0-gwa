import { createHash } from "node:crypto"

// Helpers serveur uniquement (node:crypto, variables d'environnement) : ne pas importer côté client.

/**
 * Plancher de latence de POST /api/auth/email-otp : la réponse met toujours au moins ce temps,
 * que le compte existe, soit inconnu ou que la demande soit limitée (anti-énumération par le temps).
 * Surchargeable par EMAIL_OTP_MIN_LATENCY_MS (tests).
 */
export function emailOtpMinLatencyMs(): number {
  const n = Number(process.env.EMAIL_OTP_MIN_LATENCY_MS)
  return Number.isFinite(n) && n >= 0 ? n : 1500
}

/** Clé hachée d'un e-mail (jamais l'adresse en clair dans Redis ni dans les logs). */
export function hashEmailKey(email: string): string {
  return createHash("sha256").update(`gwa:email-otp:${email}`).digest("hex").slice(0, 32)
}

/** Origine publique de production, utilisée si NEXT_PUBLIC_SITE_URL est absente ou invalide. */
export const SITE_ORIGIN_FALLBACK = "https://mygwa.org"

/**
 * Origine des liens e-mail (emailRedirectTo, redirectTo) : uniquement une valeur serveur,
 * NEXT_PUBLIC_SITE_URL (http(s)) ou la constante de production. Jamais les en-têtes Origin, Host
 * ni l'URL de la requête (dérivée de Host).
 */
export function siteOrigin(): string {
  const configured = process.env.NEXT_PUBLIC_SITE_URL
  if (configured) {
    try {
      const u = new URL(configured)
      if (u.protocol === "https:" || u.protocol === "http:") return u.origin
    } catch {
      /* repli */
    }
  }
  return SITE_ORIGIN_FALLBACK
}
