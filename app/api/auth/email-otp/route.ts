import { NextResponse, after } from "next/server"
import { createClient } from "@/lib/supabase/server"
import { RATE_LIMITS, rateLimit } from "@/lib/security/rate-limiter"
import { resolveClientIp } from "@/lib/security/client-ip"
import { OTP_POLICY } from "@/lib/auth/otp-store"
import { markEmailOtpIssued } from "@/lib/auth/email-otp-state"
import {
  EMAIL_OTP_COOLDOWN_SECONDS,
  EMAIL_OTP_IP_SEND_LIMIT,
  EMAIL_OTP_SEND_FAILED,
  EMAIL_OTP_SENT,
  classifyEmailOtpError,
  emailOtpRequestOptions,
  normalizeEmail,
} from "@/lib/auth/email-otp"
import { emailOtpMinLatencyMs, hashEmailKey, siteOrigin } from "@/lib/auth/email-otp-server"

const NO_STORE = { "Cache-Control": "private, no-store" }
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

const NEUTRAL_BODY = { success: true, channel: "email", message: EMAIL_OTP_SENT, cooldown_seconds: EMAIL_OTP_COOLDOWN_SECONDS } as const
const neutral = () => NextResponse.json(NEUTRAL_BODY, { headers: NO_STORE })
const failed503 = () =>
  NextResponse.json(
    { error: EMAIL_OTP_SEND_FAILED, code: "EMAIL_OTP_SEND_FAILED", retryable: true },
    { status: 503, headers: NO_STORE },
  )

/** Journal serveur utile, sans e-mail ni code : type, statut, code et début du message. */
function logSendIssue(kind: string, err: { name?: string | null; status?: number | null; code?: string | null; message?: string | null }) {
  console.error(
    "[auth/email-otp]",
    JSON.stringify({
      kind,
      name: err.name ?? null,
      status: err.status ?? null,
      code: err.code ?? null,
      message: (err.message || "").slice(0, 120),
    }),
  )
}

/**
 * POST /api/auth/email-otp — envoie un code de connexion par e-mail.
 *
 * Anti-énumération (QA PR #89) :
 *  - délai de 60 s par e-mail (clé hachée) et 5 envois / h, identiques que le compte existe ou non ;
 *  - une demande limitée (60 s, heure, IP + e-mail) reçoit la MÊME réponse neutre 200 qu'un envoi ;
 *  - une panne d'envoi côté GoTrue (SMTP) est journalisée mais répond aussi la réponse neutre ;
 *  - seule une panne réseau (GoTrue injoignable, identique pour tous) donne un 503 ;
 *  - latence plancher constante (emailOtpMinLatencyMs) pour tous les cas ; l'envoi lent est
 *    abandonné côté réponse (il continue en arrière-plan) au lieu de rallonger la réponse.
 * Plafond par IP seule : 20 demandes / 15 min (429, indépendant du compte).
 * Jamais de création de compte (shouldCreateUser: false). Origine des liens : NEXT_PUBLIC_SITE_URL.
 */
export async function POST(request: Request) {
  const started = Date.now()
  const floor = emailOtpMinLatencyMs()
  const pad = async () => {
    const left = floor - (Date.now() - started)
    if (left > 0) await sleep(left)
  }
  try {
    const body = await request.json().catch(() => ({}))
    const email = normalizeEmail((body as { email?: unknown }).email)
    if (!email) {
      return NextResponse.json({ error: "E-mail invalide", code: "EMAIL_INVALID" }, { status: 400, headers: NO_STORE })
    }

    // Plafond par IP seule (ne dépend pas du compte).
    const ip = resolveClientIp(request.headers)
    const ipLimit = await rateLimit(`OTP_EMAIL_IP:${ip}`, EMAIL_OTP_IP_SEND_LIMIT)
    if (!ipLimit.success) {
      await pad()
      return NextResponse.json(
        { error: "Trop de demandes depuis cette connexion. Réessayez dans quelques minutes.", code: "EMAIL_OTP_RATE_LIMITED" },
        { status: 429, headers: NO_STORE },
      )
    }

    const h = hashEmailKey(email)
    // Tous les compteurs sont évalués, sans court-circuit : même travail dans tous les cas.
    const [cooldown, hourly, ipEmail] = await Promise.all([
      rateLimit(`OTP_EMAIL_COOLDOWN:${h}`, { maxRequests: 1, windowMs: EMAIL_OTP_COOLDOWN_SECONDS * 1000 }),
      rateLimit(`OTP_EMAIL_H:${h}`, OTP_POLICY.sendPerHour),
      rateLimit(`OTP_EMAIL_IPMAIL:${ip}:${h}`, RATE_LIMITS.OTP_REQUEST),
    ])
    if (!cooldown.success || !hourly.success || !ipEmail.success) {
      await pad()
      return neutral()
    }

    const supabase = await createClient()
    const pending = supabase.auth
      .signInWithOtp({ email, options: emailOtpRequestOptions(siteOrigin(request.url)) })
      .then(({ error }) => ({ error, timedOut: false as const }))
    const outcome = await Promise.race([pending, sleep(Math.max(0, floor - 100)).then(() => ({ error: null, timedOut: true as const }))])
    if (outcome.timedOut) {
      // Envoi lent : réponse inchangée (plancher), l'envoi se termine en arrière-plan et reste journalisé.
      try {
        after(async () => {
          const r = await pending.catch(() => null)
          if (r?.error) logSendIssue("slow_send_error", r.error)
        })
      } catch {
        void pending.catch(() => null)
      }
    } else if (outcome.error) {
      const kind = classifyEmailOtpError(outcome.error)
      if (kind === "network") {
        logSendIssue(kind, outcome.error)
        await pad()
        return failed503()
      }
      // neutral (compte inconnu), rate_limited ou send_failed (SMTP) : réponse identique, journal serveur.
      if (kind !== "neutral") logSendIssue(kind, outcome.error)
    }

    await markEmailOtpIssued(h)
    await pad()
    return neutral()
  } catch (err) {
    console.error("[auth/email-otp]", JSON.stringify({ kind: "exception", message: err instanceof Error ? err.message.slice(0, 120) : "error" }))
    await pad()
    return failed503()
  }
}
