import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  EMAIL_OTP_LENGTH,
  EMAIL_OTP_SENT,
  classifyEmailOtpError,
  emailOtpRequestOptions,
  isEmailOtpLengthValid,
  isSmsDeliveryFailure,
  normalizeEmail,
} from "@/lib/auth/email-otp"
import { readFileSync } from "node:fs"
import path from "node:path"

vi.mock("server-only", () => ({}))

// Aucun envoi réel : Supabase Auth et le rate limiter sont simulés.
const state = {
  otpError: null as null | { message?: string; code?: string; status?: number },
  otpThrows: false,
  otpCalls: [] as { email: string; options: Record<string, unknown> }[],
  rateOk: true,
  hourOk: true,
  rateKeys: [] as string[],
}

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    auth: {
      signInWithOtp: async (args: { email: string; options: Record<string, unknown> }) => {
        if (state.otpThrows) throw new Error("network down")
        state.otpCalls.push(args)
        return { data: {}, error: state.otpError }
      },
    },
  }),
}))
vi.mock("@/lib/security/rate-limiter", () => ({
  checkRateLimit: async (endpoint: string, key?: string) => {
    state.rateKeys.push(`${endpoint}:${key}`)
    return { success: state.rateOk, remaining: 0, resetAt: Date.now() + 60_000, blocked: !state.rateOk }
  },
  rateLimit: async (key: string) => {
    state.rateKeys.push(key)
    return { success: state.hourOk, remaining: 0, resetAt: Date.now() + 60_000, blocked: false }
  },
}))

async function post(body: unknown) {
  const { POST } = await import("@/app/api/auth/email-otp/route")
  const res = await POST(
    new Request("https://mygwa.org/api/auth/email-otp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://mygwa.org" },
      body: JSON.stringify(body),
    }),
  )
  return { status: res.status, body: await res.json(), cache: res.headers.get("cache-control") }
}

beforeEach(() => {
  state.otpError = null
  state.otpThrows = false
  state.otpCalls = []
  state.rateOk = true
  state.hourOk = true
  state.rateKeys = []
})

describe("helpers OTP e-mail", () => {
  it("ne crée pas de compte et redirige le lien vers /auth/callback", () => {
    const opts = emailOtpRequestOptions("https://mygwa.org/")
    expect(opts.shouldCreateUser).toBe(false)
    expect(opts.emailRedirectTo).toBe("https://mygwa.org/auth/callback")
  })

  it("valide exactement la longueur de code configurée", () => {
    expect(EMAIL_OTP_LENGTH).toBe(6)
    expect(isEmailOtpLengthValid("123456")).toBe(true)
    expect(isEmailOtpLengthValid("12345")).toBe(false)
    expect(isEmailOtpLengthValid("12 34")).toBe(false)
    expect(isEmailOtpLengthValid("abcdef")).toBe(false)
  })

  it("normalise l'e-mail et rejette les valeurs invalides", () => {
    expect(normalizeEmail("  Ama@Example.COM ")).toBe("ama@example.com")
    expect(normalizeEmail("pas-un-email")).toBeNull()
    expect(normalizeEmail(42)).toBeNull()
  })

  it("reconnaît les échecs de livraison SMS de /api/auth/send-otp", () => {
    expect(isSmsDeliveryFailure(503, "SMS_UNAVAILABLE")).toBe(true)
    expect(isSmsDeliveryFailure(502, "AT_SENDER")).toBe(true)
    expect(isSmsDeliveryFailure(502, "INCONNU")).toBe(true)
    expect(isSmsDeliveryFailure(400, undefined)).toBe(false)
    expect(isSmsDeliveryFailure(429, undefined)).toBe(false)
    expect(isSmsDeliveryFailure(409, "PHONE_ON_OTHER_ACCOUNT")).toBe(false)
  })

  it("classe les erreurs Supabase (compte inconnu = neutre)", () => {
    expect(classifyEmailOtpError({ code: "otp_disabled", message: "Signups not allowed for otp" })).toBe("neutral")
    expect(classifyEmailOtpError({ message: "User not found" })).toBe("neutral")
    expect(classifyEmailOtpError({ code: "over_email_send_rate_limit", status: 429 })).toBe("rate_limited")
    expect(classifyEmailOtpError({ message: "Error sending magic link email", status: 500 })).toBe("send_failed")
  })
})

describe("POST /api/auth/email-otp", () => {
  it("envoie le code (shouldCreateUser=false) et répond 200 neutre, no-store", async () => {
    const r = await post({ email: "Ama@Example.com" })
    expect(r.status).toBe(200)
    expect(r.body).toEqual({ success: true, channel: "email", message: EMAIL_OTP_SENT })
    expect(r.cache).toBe("private, no-store")
    expect(state.otpCalls).toHaveLength(1)
    expect(state.otpCalls[0].email).toBe("ama@example.com")
    expect(state.otpCalls[0].options).toMatchObject({ shouldCreateUser: false })
  })

  it("anti-énumération : compte inconnu → exactement la même réponse", async () => {
    const known = await post({ email: "connu@example.com" })
    state.otpError = { code: "otp_disabled", message: "Signups not allowed for otp", status: 422 }
    const unknown = await post({ email: "inconnu@example.com" })
    expect(unknown.status).toBe(known.status)
    expect(unknown.body).toEqual(known.body)
  })

  it("panne d'envoi réelle → 503 réessayable, l'écran ne passe pas à l'étape code", async () => {
    state.otpError = { message: "Error sending magic link email", status: 500 }
    const r = await post({ email: "ama@example.com" })
    expect(r.status).toBe(503)
    expect(r.body.code).toBe("EMAIL_OTP_SEND_FAILED")
    expect(r.body.retryable).toBe(true)
    expect(r.body.success).toBeUndefined()
  })

  it("exception réseau → 503 sans fuite de détail", async () => {
    state.otpThrows = true
    const r = await post({ email: "ama@example.com" })
    expect(r.status).toBe(503)
    expect(JSON.stringify(r.body)).not.toContain("network down")
  })

  it("garde le rate limit existant (OTP_REQUEST + 5/h par e-mail) avant tout envoi", async () => {
    await post({ email: "ama@example.com" })
    expect(state.rateKeys).toEqual(["OTP_REQUEST:email:ama@example.com", "OTP_EMAIL_H:ama@example.com"])

    state.rateOk = false
    const r = await post({ email: "ama@example.com" })
    expect(r.status).toBe(429)
    expect(state.otpCalls).toHaveLength(1)

    state.rateOk = true
    state.hourOk = false
    const h = await post({ email: "ama@example.com" })
    expect(h.status).toBe(429)
    expect(state.otpCalls).toHaveLength(1)
  })

  it("e-mail invalide → 400 sans appel Supabase", async () => {
    const r = await post({ email: "nope" })
    expect(r.status).toBe(400)
    expect(state.otpCalls).toHaveLength(0)
  })
})

describe("écran de connexion (source)", () => {
  const src = readFileSync(path.resolve(__dirname, "../app/auth/login/page.tsx"), "utf8")

  it("l'onglet Email propose le code e-mail en plus du mot de passe", () => {
    expect(src).toContain("Recevoir un code par e-mail")
    expect(src).toContain("signInWithPassword")
    expect(src).toContain('"/api/auth/email-otp"')
  })

  it("n'affiche l'étape de saisie du code qu'après un envoi réussi", () => {
    // Le seul passage à « otp-verify » suit un res.ok de /api/auth/email-otp.
    const occurrences = src.split('setEmailStep("otp-verify")').length - 1
    expect(occurrences).toBe(1)
    const send = src.slice(src.indexOf("const sendEmailOtp"), src.indexOf("const handleVerifyEmailOtp"))
    expect(send.indexOf("if (!res.ok)")).toBeGreaterThan(-1)
    expect(send.indexOf("if (!res.ok)")).toBeLessThan(send.indexOf('setEmailStep("otp-verify")'))
    // L'échec SMS ne bascule plus directement sur l'étape code.
    const sms = src.slice(src.indexOf("const handleSendOtp"), src.indexOf("// Compte à rebours"))
    expect(sms).not.toContain('setEmailStep("otp-verify")')
    expect(sms).toContain("isSmsDeliveryFailure")
  })

  it("n'appelle plus signInWithOtp côté client (rate limit serveur contourné sinon)", () => {
    expect(src).not.toContain("signInWithOtp")
  })
})
