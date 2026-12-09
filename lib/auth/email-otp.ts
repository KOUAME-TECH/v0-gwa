/**
 * Fallback de connexion par code e-mail (OTP Supabase Auth) tant que le SMS
 * Africa's Talking n'est pas opérationnel (Sender ID en attente).
 *
 * L'envoi passe par POST /api/auth/email-otp (rate limit Upstash existant,
 * réponse identique que le compte existe ou non). La vérification du code se
 * fait côté client avec supabase.auth.verifyOtp (session cookie SSR standard).
 */

/** Longueur du code e-mail : doit correspondre au réglage « Email OTP length » de Supabase Auth. */
export const EMAIL_OTP_LENGTH = 6

export const EMAIL_OTP_HINT =
  "SMS indisponible pour le moment. Recevez plutôt un code par e-mail (ou utilisez votre mot de passe)."

/** Réponse neutre : identique que le compte existe ou non (anti-énumération). */
export const EMAIL_OTP_SENT =
  "Si un compte existe pour cet e-mail, un code vient d'être envoyé. Pensez à vérifier vos spams."

export const EMAIL_OTP_SEND_FAILED =
  "L'envoi du code e-mail a échoué. Réessayez dans un instant, ou connectez-vous avec votre mot de passe."

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  const email = raw.trim().toLowerCase()
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) return null
  return email
}

export function emailOtpRequestOptions(origin: string) {
  const base = origin.replace(/\/$/, "")
  return {
    // Connexion seulement : jamais de création de compte par ce chemin.
    shouldCreateUser: false,
    emailRedirectTo: `${base}/auth/callback`,
  }
}

export function isEmailOtpLengthValid(code: string): boolean {
  return new RegExp(`^\\d{${EMAIL_OTP_LENGTH}}$`).test(code.trim())
}

/**
 * Codes d'erreur de POST /api/auth/send-otp qui signifient « le SMS n'est pas
 * parti » (fournisseur absent, refus AT, crédits, réseau…). Dans ce cas l'écran
 * propose le code e-mail. Les 400 (numéro invalide), 409 et 429 n'en font pas partie.
 */
const SMS_FAILURE_CODES = new Set([
  "SMS_SEND_FAILED",
  "SMS_UNAVAILABLE",
  "SMS_UNCONFIGURED",
  "SMS_PROVIDER_REJECTED",
  "SMS_CREDITS",
  "SMS_NETWORK",
  "SMS_REJECTED",
  "AT_SANDBOX",
  "AT_SENDER",
])

export function isSmsDeliveryFailure(status: number, code: unknown): boolean {
  if (typeof code === "string" && SMS_FAILURE_CODES.has(code)) return true
  // 502 = fournisseur SMS en échec (send-otp), quel que soit le code mappé.
  return status === 502
}

export type EmailOtpErrorClass = "neutral" | "rate_limited" | "send_failed"

/**
 * Classe une erreur Supabase de signInWithOtp.
 * - neutral : compte inconnu / inscription OTP interdite (shouldCreateUser=false)
 *   → on répond comme un succès pour ne pas révéler l'existence du compte ;
 * - rate_limited : limite d'envoi Supabase ;
 * - send_failed : panne SMTP / serveur → erreur claire, réessayable.
 */
export function classifyEmailOtpError(err: {
  message?: string | null
  code?: string | null
  status?: number | null
}): EmailOtpErrorClass {
  const code = (err.code || "").toLowerCase()
  const msg = (err.message || "").toLowerCase()
  if (
    code === "otp_disabled" ||
    code === "signup_disabled" ||
    code === "user_not_found" ||
    msg.includes("signups not allowed") ||
    msg.includes("user not found")
  ) {
    return "neutral"
  }
  if (code.includes("rate_limit") || err.status === 429 || msg.includes("rate limit")) {
    return "rate_limited"
  }
  return "send_failed"
}
