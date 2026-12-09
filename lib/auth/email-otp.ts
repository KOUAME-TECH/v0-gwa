/**
 * Fallback de connexion par code e-mail (OTP Supabase Auth) tant que le SMS
 * Africa's Talking n'est pas opérationnel (Sender ID en attente).
 *
 * L'envoi passe par POST /api/auth/email-otp et la vérification par
 * POST /api/auth/email-otp/verify (compteur d'essais, expiration, limites Upstash) ;
 * réponses identiques que le compte existe ou non. La session est posée côté serveur (cookies SSR).
 */

/** Durée de vie du code e-mail côté appli (≤ 600 s, ADR-017 : 5 min pour le SMS). */
export const EMAIL_OTP_TTL_SECONDS = 600
/** Essais de vérification par e-mail et par fenêtre de 600 s (ADR-017), puis blocage. */
export const EMAIL_OTP_MAX_VERIFY_ATTEMPTS = 5
/** Délai minimal entre deux envois pour un même e-mail (clé hachée), identique connu / inconnu. */
export const EMAIL_OTP_COOLDOWN_SECONDS = 60
/** Plafond par IP seule (en plus de celui par e-mail) : envois, puis vérifications. */
export const EMAIL_OTP_IP_SEND_LIMIT = { maxRequests: 20, windowMs: 15 * 60 * 1000 } as const
export const EMAIL_OTP_IP_VERIFY_LIMIT = { maxRequests: 30, windowMs: 15 * 60 * 1000 } as const

/** Longueur du code e-mail : doit correspondre au réglage « Email OTP length » de Supabase Auth. */
export const EMAIL_OTP_LENGTH = 6

export const EMAIL_OTP_HINT =
  "SMS indisponible pour le moment. Recevez plutôt un code par e-mail (ou utilisez votre mot de passe)."

/** Réponse neutre : identique que le compte existe ou non (anti-énumération). */
export const EMAIL_OTP_INVALID = "Code incorrect ou expiré. Vérifiez le code ou demandez-en un nouveau."
export const EMAIL_OTP_LOCKED = "Trop d'essais. Patientez 10 minutes puis demandez un nouveau code."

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
  "OTP_STORAGE_NOT_CONFIGURED",
])

export function isSmsDeliveryFailure(status: number, code: unknown): boolean {
  if (typeof code === "string" && SMS_FAILURE_CODES.has(code)) return true
  // 502 = fournisseur SMS en échec (send-otp), quel que soit le code mappé.
  return status === 502
}

export type EmailOtpErrorClass = "neutral" | "rate_limited" | "send_failed" | "network"

/**
 * Classe une erreur Supabase de signInWithOtp.
 * - neutral : compte inconnu / inscription OTP interdite (shouldCreateUser=false)
 *   → on répond comme un succès pour ne pas révéler l'existence du compte ;
 * - rate_limited : limite d'envoi Supabase ;
 * - send_failed : panne SMTP / serveur côté GoTrue (propre au compte) → réponse neutre + log serveur ;
 * - network : GoTrue injoignable (même panne pour tous) → 503 identique pour tous.
 */
export function classifyEmailOtpError(err: {
  name?: string | null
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
  // Panne réseau / GoTrue injoignable : indépendante du compte → identique pour tous (503).
  if (err.name === "AuthRetryableFetchError" || err.status === 0 || /fetch failed|network/.test(msg)) {
    return "network"
  }
  if (code.includes("rate_limit") || err.status === 429 || msg.includes("rate limit")) {
    return "rate_limited"
  }
  return "send_failed"
}
