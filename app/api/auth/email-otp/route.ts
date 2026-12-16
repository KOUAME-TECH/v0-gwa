import { NextResponse, after } from "next/server"
import { createClient } from "@/lib/supabase/server"
import { RATE_LIMITS, rateLimit } from "@/lib/security/rate-limiter"
import { resolveRateLimitClientIp } from "@/lib/security/client-ip"
import { OTP_POLICY } from "@/lib/auth/otp-store"
import { emailOtpStorageReady, markEmailOtpIssued, releaseEmailOtpCooldown, reserveEmailOtpCooldown } from "@/lib/auth/email-otp-state"
import {
  EMAIL_OTP_COOLDOWN_SECONDS,
  EMAIL_OTP_IP_SEND_LIMIT,
  EMAIL_OTP_SENT,
  classifyEmailOtpError,
  emailOtpRequestOptions,
  normalizeEmail,
} from "@/lib/auth/email-otp"
import { emailOtpMinLatencyMs, hashEmailKey, siteOrigin } from "@/lib/auth/email-otp-server"

const NO_STORE = { "Cache-Control": "private, no-store" }
const retryAfter = (resetAt: number) => String(Math.max(1, Math.ceil((resetAt - Date.now()) / 1000)))
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

const NEUTRAL_BODY = { success: true, channel: "email", message: EMAIL_OTP_SENT, cooldown_seconds: EMAIL_OTP_COOLDOWN_SECONDS } as const
const neutral = () => NextResponse.json(NEUTRAL_BODY, { headers: NO_STORE })
type SendError = { name?: string | null; status?: number | null; code?: string | null; message?: string | null }
type SendOutcome = { error: SendError | null }
const TIMED_OUT = { timedOut: true } as const

/**
 * Issue d'un envoi (au premier plan ou en arrière-plan). Jamais visible dans la réponse HTTP :
 *  - succès : horodatage d'émission (seule une émission confirmée ouvre la vérification, durée ≤ 600 s) ;
 *  - compte inconnu (neutral) : horodatage posé comme pour une émission confirmée, délai de 60 s gardé.
 *    La vérification appelle alors GoTrue de la même façon pour un compte connu et un compte inconnu (P1-B) ;
 *  - échec propre au compte (5xx SMTP, 429 GoTrue) : journal serveur, ancien horodatage conservé,
 *    délai de 60 s GARDÉ, exactement comme pour un compte inconnu (P1-A : le libérer permettait un réessai
 *    qui rappelait GoTrue et reposait le cookie PKCE pour un compte connu seulement) ;
 *  - GoTrue injoignable (erreur réseau réelle, statut 0) : indépendant du compte → délai libéré pour
 *    permettre une vraie nouvelle tentative.
 */
async function settle(hash: string, outcome: SendOutcome): Promise<void> {
  try {
    if (!outcome.error) {
      await markEmailOtpIssued(hash)
      return
    }
    const kind = classifyEmailOtpError(outcome.error)
    if (kind === "neutral") {
      await markEmailOtpIssued(hash)
      return
    }
    logSendIssue(kind, outcome.error)
    if (isGoTrueUnreachable(outcome.error)) await releaseEmailOtpCooldown(hash)
  } catch (err) {
    console.error("[auth/email-otp]", JSON.stringify({ kind: "settle_exception", message: err instanceof Error ? err.message.slice(0, 120) : "error" }))
  }
}

/**
 * GoTrue injoignable : aucune réponse HTTP reçue (statut 0 : fetch en échec, DNS, connexion refusée).
 * auth-js renvoie aussi AuthRetryableFetchError pour les réponses 5xx de GoTrue, mais avec leur statut
 * (500-599) : ce n'est PAS une panne réseau, et ces réponses ne touchent que les comptes existants.
 */
function isGoTrueUnreachable(err: SendError): boolean {
  return err.status === 0
}

/** Journal serveur utile, sans e-mail ni code : type, statut, code et début du message. */
function logSendIssue(kind: string, err: SendError) {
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
 *  - toute panne d'envoi (SMTP, limite Supabase, réseau, exception) est journalisée côté serveur et
 *    reçoit la MÊME réponse neutre 200 : plus aucun 503 sur ce point d'entrée (Sentinelle 1) ;
 *  - le délai de 60 s est réservé et gardé de la même façon pour un compte connu et un compte inconnu,
 *    y compris après un échec d'envoi (P1-A) ; il n'est libéré que si GoTrue est injoignable ;
 *  - même statut, même corps, mêmes en-têtes ; latence plancher constante (emailOtpMinLatencyMs),
 *    le temps déjà écoulé est déduit ; un envoi plus lent se termine en arrière-plan.
 * Seules réponses différentes, indépendantes du compte, décidées avant toute opération liée à l'adresse :
 * 400 (e-mail mal formé), 503 + Retry-After (stockage Upstash absent en production, aucun envoi) et
 * 429 + Retry-After (plafond par IP seule : 20 demandes / 15 min).
 * Jamais de création de compte (shouldCreateUser: false). Lien : NEXT_PUBLIC_SITE_URL ou constante (Sentinelle 2).
 */
export async function POST(request: Request) {
  const started = Date.now()
  const floor = emailOtpMinLatencyMs()
  const pad = async () => {
    const left = floor - (Date.now() - started)
    if (left > 0) await sleep(left)
  }
  const respondNeutral = async () => {
    await pad()
    return neutral()
  }
  try {
    const body = await request.json().catch(() => ({}))
    const email = normalizeEmail((body as { email?: unknown }).email)
    if (!email) {
      return NextResponse.json({ error: "E-mail invalide", code: "EMAIL_INVALID" }, { status: 400, headers: NO_STORE })
    }

    // Stockage indisponible (prod sans Upstash) : refus identique pour tous, AVANT tout envoi.
    if (!emailOtpStorageReady()) {
      console.error("[auth/email-otp]", JSON.stringify({ kind: "storage_not_configured" }))
      await pad()
      return NextResponse.json(
        { error: "Connexion par e-mail momentanément indisponible. Réessayez plus tard.", code: "EMAIL_OTP_UNAVAILABLE", retryable: true },
        { status: 503, headers: { ...NO_STORE, "Retry-After": "60" } },
      )
    }

    // Plafond par IP seule (ne dépend pas du compte).
    const ip = resolveRateLimitClientIp(request.headers)
    const ipLimit = await rateLimit(`OTP_EMAIL_IP:${ip}`, EMAIL_OTP_IP_SEND_LIMIT)
    if (!ipLimit.success) {
      await pad()
      return NextResponse.json(
        { error: "Trop de demandes depuis cette connexion. Réessayez dans quelques minutes.", code: "EMAIL_OTP_RATE_LIMITED" },
        { status: 429, headers: { ...NO_STORE, "Retry-After": retryAfter(ipLimit.resetAt) } },
      )
    }

    const h = hashEmailKey(email)
    // Tous les compteurs sont évalués, sans court-circuit : même travail dans tous les cas.
    const [hourly, ipEmail] = await Promise.all([
      rateLimit(`OTP_EMAIL_H:${h}`, OTP_POLICY.sendPerHour),
      rateLimit(`OTP_EMAIL_IPMAIL:${ip}:${h}`, RATE_LIMITS.OTP_REQUEST),
    ])
    const reserved = hourly.success && ipEmail.success ? await reserveEmailOtpCooldown(h) : false
    if (!reserved) return await respondNeutral()

    const supabase = await createClient()
    const pending: Promise<SendOutcome> = supabase.auth
      .signInWithOtp({ email, options: emailOtpRequestOptions(siteOrigin()) })
      .then(({ error }) => ({ error }))
      .catch((err: unknown) => ({ error: { name: "Exception", message: err instanceof Error ? err.message : "error", status: 0 } }))
    // Budget restant jusqu'au plancher (le temps déjà passé dans Redis est déduit).
    const budget = Math.max(0, floor - (Date.now() - started) - 25)
    const outcome = await Promise.race<SendOutcome | typeof TIMED_OUT>([pending, sleep(budget).then(() => TIMED_OUT)])
    if ("timedOut" in outcome) {
      // Envoi lent : réponse inchangée ; l'issue est traitée en arrière-plan (horodatage ou libération du délai).
      const finish = async () => settle(h, await pending)
      try {
        after(finish)
      } catch {
        void finish()
      }
    } else {
      await settle(h, outcome)
    }
    return await respondNeutral()
  } catch (err) {
    console.error("[auth/email-otp]", JSON.stringify({ kind: "exception", message: err instanceof Error ? err.message.slice(0, 120) : "error" }))
    return await respondNeutral()
  }
}
