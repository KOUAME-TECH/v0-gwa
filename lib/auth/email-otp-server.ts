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

/**
 * Origine des liens e-mail : NEXT_PUBLIC_SITE_URL (jamais l'en-tête Origin, falsifiable).
 * Repli : origine de l'URL de la requête (développement).
 */
export function siteOrigin(requestUrl: string): string {
  const configured = process.env.NEXT_PUBLIC_SITE_URL
  if (configured) {
    try {
      return new URL(configured).origin
    } catch {
      /* repli */
    }
  }
  return new URL(requestUrl).origin
}

