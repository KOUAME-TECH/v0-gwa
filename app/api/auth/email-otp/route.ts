import { NextResponse } from "next/server"
import { createClient } from "@/lib/supabase/server"
import { checkRateLimit, rateLimit } from "@/lib/security/rate-limiter"
import { OTP_POLICY } from "@/lib/auth/otp-store"
import {
  EMAIL_OTP_SEND_FAILED,
  EMAIL_OTP_SENT,
  classifyEmailOtpError,
  emailOtpRequestOptions,
  normalizeEmail,
} from "@/lib/auth/email-otp"

const NO_STORE = { "Cache-Control": "private, no-store" }

function safeOrigin(request: Request): string {
  const origin = request.headers.get("origin")
  if (origin) {
    try {
      const u = new URL(origin)
      if (u.protocol === "https:" || u.hostname === "localhost") return u.origin
    } catch {
      /* fall through */
    }
  }
  return new URL(request.url).origin
}

function tooMany(resetAt: number) {
  const waitMin = Math.max(1, Math.ceil((resetAt - Date.now()) / 60000))
  return NextResponse.json(
    {
      error: `Trop de demandes. Réessayez dans ${waitMin} min.`,
      code: "EMAIL_OTP_RATE_LIMITED",
      retry_after: Math.max(0, Math.ceil((resetAt - Date.now()) / 1000)),
    },
    { status: 429, headers: NO_STORE },
  )
}

/**
 * POST /api/auth/email-otp — envoie un code de connexion par e-mail.
 *
 * - Rate limit existant (Upstash, mêmes variables KV_* / UPSTASH_*) :
 *   OTP_REQUEST par IP + e-mail, et 5 envois / heure / e-mail (OTP_POLICY).
 * - Anti-énumération : même réponse 200 que le compte existe ou non.
 * - Jamais de création de compte (shouldCreateUser: false).
 * - Si l'envoi échoue réellement (SMTP / Supabase), 503 réessayable :
 *   l'écran n'affiche l'étape « code » qu'après un 200.
 */
export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => ({}))
    const email = normalizeEmail((body as { email?: unknown }).email)
    if (!email) {
      return NextResponse.json(
        { error: "E-mail invalide", code: "EMAIL_INVALID" },
        { status: 400, headers: NO_STORE },
      )
    }

    const shortLimit = await checkRateLimit("OTP_REQUEST", `email:${email}`)
    if (!shortLimit.success) return tooMany(shortLimit.resetAt)
    const hourLimit = await rateLimit(`OTP_EMAIL_H:${email}`, OTP_POLICY.sendPerHour)
    if (!hourLimit.success) return tooMany(hourLimit.resetAt)

    const supabase = await createClient()
    const { error } = await supabase.auth.signInWithOtp({
      email,
      options: emailOtpRequestOptions(safeOrigin(request)),
    })

    if (error) {
      const kind = classifyEmailOtpError(error)
      if (kind !== "neutral") {
        // Log ops sans l'adresse (pas de PII dans les logs).
        console.error("[auth/email-otp]", kind, (error.code || error.message || "").slice(0, 80))
        return NextResponse.json(
          { error: EMAIL_OTP_SEND_FAILED, code: "EMAIL_OTP_SEND_FAILED", retryable: true },
          { status: 503, headers: NO_STORE },
        )
      }
    }

    return NextResponse.json(
      { success: true, channel: "email", message: EMAIL_OTP_SENT },
      { headers: NO_STORE },
    )
  } catch (err) {
    console.error("[auth/email-otp]", err instanceof Error ? err.message.slice(0, 80) : "error")
    return NextResponse.json(
      { error: EMAIL_OTP_SEND_FAILED, code: "EMAIL_OTP_SEND_FAILED", retryable: true },
      { status: 503, headers: NO_STORE },
    )
  }
}
