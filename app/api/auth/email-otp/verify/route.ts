import { NextResponse } from "next/server"
import { createClient } from "@/lib/supabase/server"
import { rateLimit } from "@/lib/security/rate-limiter"
import { resolveClientIp } from "@/lib/security/client-ip"
import { clearEmailOtpIssued, getEmailOtpIssuedAt } from "@/lib/auth/email-otp-state"
import {
  EMAIL_OTP_INVALID,
  EMAIL_OTP_IP_VERIFY_LIMIT,
  EMAIL_OTP_LOCKED,
  EMAIL_OTP_MAX_VERIFY_ATTEMPTS,
  EMAIL_OTP_TTL_SECONDS,
  isEmailOtpLengthValid,
  normalizeEmail,
} from "@/lib/auth/email-otp"
import { hashEmailKey } from "@/lib/auth/email-otp-server"

const NO_STORE = { "Cache-Control": "private, no-store" }

const invalid = (code: "EMAIL_OTP_INVALID" | "EMAIL_OTP_EXPIRED", remaining: number) =>
  NextResponse.json(
    { error: EMAIL_OTP_INVALID, code, attempts_remaining: remaining },
    { status: 400, headers: NO_STORE },
  )

/**
 * POST /api/auth/email-otp/verify — vérifie le code e-mail CÔTÉ SERVEUR (QA PR #89, ADR-017).
 *  - plafond par IP seule ;
 *  - 5 essais par e-mail (clé hachée) et par fenêtre de 600 s, puis blocage 10 min (429) ;
 *  - expiration applicative ≤ 600 s depuis l'émission, quel que soit le réglage Supabase ;
 *  - réponses identiques pour un compte connu ou inconnu (aucun oracle) ;
 *  - la session est posée par le client Supabase serveur (cookies SSR) seulement si le code est bon.
 */
export async function POST(request: Request) {
  try {
    const body = (await request.json().catch(() => ({}))) as { email?: unknown; code?: unknown }
    const email = normalizeEmail(body.email)
    const code = typeof body.code === "string" ? body.code.trim() : ""
    if (!email || !isEmailOtpLengthValid(code)) {
      return NextResponse.json({ error: "Requête invalide", code: "EMAIL_OTP_BAD_REQUEST" }, { status: 400, headers: NO_STORE })
    }

    const ip = resolveClientIp(request.headers)
    const ipLimit = await rateLimit(`OTP_EMAIL_VERIFY_IP:${ip}`, EMAIL_OTP_IP_VERIFY_LIMIT)
    if (!ipLimit.success) {
      return NextResponse.json(
        { error: "Trop de tentatives depuis cette connexion. Réessayez dans quelques minutes.", code: "EMAIL_OTP_RATE_LIMITED" },
        { status: 429, headers: NO_STORE },
      )
    }

    const h = hashEmailKey(email)
    const attempts = await rateLimit(`OTP_EMAIL_VERIFY:${h}`, {
      maxRequests: EMAIL_OTP_MAX_VERIFY_ATTEMPTS,
      windowMs: EMAIL_OTP_TTL_SECONDS * 1000,
      blockDurationMs: EMAIL_OTP_TTL_SECONDS * 1000,
    })
    if (!attempts.success) {
      return NextResponse.json(
        { error: EMAIL_OTP_LOCKED, code: "EMAIL_OTP_LOCKED", retry_after: Math.max(0, Math.ceil((attempts.resetAt - Date.now()) / 1000)) },
        { status: 429, headers: NO_STORE },
      )
    }

    const issuedAt = await getEmailOtpIssuedAt(h)
    if (issuedAt == null || Date.now() - issuedAt > EMAIL_OTP_TTL_SECONDS * 1000) {
      return invalid("EMAIL_OTP_EXPIRED", attempts.remaining)
    }

    const supabase = await createClient()
    const { data, error } = await supabase.auth.verifyOtp({ email, token: code, type: "email" })
    if (error || !data?.user) {
      if (error && (error.status === 0 || error.name === "AuthRetryableFetchError")) {
        console.error("[auth/email-otp/verify]", JSON.stringify({ kind: "network", name: error.name ?? null, status: error.status ?? null }))
        return NextResponse.json({ error: "Vérification impossible pour le moment. Réessayez.", code: "EMAIL_OTP_VERIFY_UNAVAILABLE", retryable: true }, { status: 503, headers: NO_STORE })
      }
      return invalid("EMAIL_OTP_INVALID", attempts.remaining)
    }

    await clearEmailOtpIssued(h)
    return NextResponse.json({ success: true }, { headers: NO_STORE })
  } catch (err) {
    console.error("[auth/email-otp/verify]", JSON.stringify({ kind: "exception", message: err instanceof Error ? err.message.slice(0, 120) : "error" }))
    return NextResponse.json({ error: "Vérification impossible pour le moment. Réessayez.", code: "EMAIL_OTP_VERIFY_UNAVAILABLE", retryable: true }, { status: 503, headers: NO_STORE })
  }
}
