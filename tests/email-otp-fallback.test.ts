import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { readFileSync } from "node:fs"
import path from "node:path"
import ts from "typescript"
import {
  EMAIL_OTP_LENGTH,
  EMAIL_OTP_MAX_VERIFY_ATTEMPTS,
  EMAIL_OTP_SENT,
  EMAIL_OTP_TTL_SECONDS,
  classifyEmailOtpError,
  emailOtpRequestOptions,
  isEmailOtpLengthValid,
  isSmsDeliveryFailure,
  normalizeEmail,
} from "@/lib/auth/email-otp"
import { SITE_ORIGIN_FALLBACK, hashEmailKey, siteOrigin } from "@/lib/auth/email-otp-server"

vi.mock("server-only", () => ({}))

// Aucun envoi réel : Supabase Auth est simulé. Le limiteur et le magasin d'état sont les vrais (repli mémoire).
const FLOOR = 300
process.env.EMAIL_OTP_MIN_LATENCY_MS = String(FLOOR)

const state = {
  otpError: null as null | { name?: string; message?: string; code?: string; status?: number },
  otpThrows: false,
  otpDelayMs: 0,
  otpCalls: [] as { email: string; options: Record<string, unknown> }[],
  verifyCalls: [] as { email: string; token: string; type: string }[],
  goodCode: "123456",
  verifyError: null as null | { name?: string; message?: string; status?: number },
  issued: new Set<string>(),
}

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    auth: {
      signInWithOtp: async (args: { email: string; options: Record<string, unknown> }) => {
        if (state.otpThrows) throw new Error("network down")
        if (state.otpDelayMs) await new Promise((r) => setTimeout(r, state.otpDelayMs))
        state.otpCalls.push(args)
        if (!state.otpError) state.issued.add(args.email)
        return { data: {}, error: state.otpError }
      },
      verifyOtp: async (args: { email: string; token: string; type: string }) => {
        state.verifyCalls.push(args)
        if (state.verifyError) return { data: { user: null }, error: state.verifyError }
        // Comme GoTrue : un code n'est bon que s'il a été émis pour cette adresse.
        return args.token === state.goodCode && state.issued.has(args.email)
          ? { data: { user: { id: "u1" }, session: {} }, error: null }
          : { data: { user: null }, error: { name: "AuthApiError", message: "Token has expired or is invalid", status: 403 } }
      },
    },
  }),
}))

// Client sans cookies (P1-C) : même GoTrue simulé que le client SSR, sans aucune écriture de cookie.
vi.mock("@/lib/supabase/no-cookie-client", () => ({
  createNoCookieClient: () => ({
    auth: {
      verifyOtp: async (args: { email: string; token: string; type: string }) => {
        state.verifyCalls.push(args)
        if (state.verifyError) return { data: { user: null }, error: state.verifyError }
        return args.token === state.goodCode && state.issued.has(args.email)
          ? { data: { user: { id: "u1" }, session: {} }, error: null }
          : { data: { user: null }, error: { name: "AuthApiError", message: "Token has expired or is invalid", status: 403 } }
      },
    },
  }),
}))

let seq = 0
const uniq = () => `${Date.now().toString(36)}${(seq++).toString(36)}`
const newEmail = () => `user-${uniq()}@example.com`
const newIp = () => `10.${(seq >> 8) & 255}.${seq & 255}.${Math.floor(Math.random() * 250)}`

async function post(body: unknown, opts: { ip?: string; headers?: Record<string, string>; url?: string } = {}) {
  const { POST } = await import("@/app/api/auth/email-otp/route")
  const t0 = Date.now()
  const res = await POST(
    new Request(opts.url ?? "https://mygwa.org/api/auth/email-otp", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-vercel-forwarded-for": opts.ip ?? newIp(), ...(opts.headers ?? {}) },
      body: JSON.stringify(body),
    }),
  )
  return {
    status: res.status,
    body: await res.json(),
    cache: res.headers.get("cache-control"),
    headers: JSON.stringify([...res.headers.entries()].sort()),
    retryAfter: res.headers.get("retry-after"),
    ms: Date.now() - t0,
  }
}

async function verify(body: unknown, ip = newIp()) {
  const { POST } = await import("@/app/api/auth/email-otp/verify/route")
  const res = await POST(
    new Request("https://mygwa.org/api/auth/email-otp/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-vercel-forwarded-for": ip },
      body: JSON.stringify(body),
    }),
  )
  return { status: res.status, body: await res.json(), cache: res.headers.get("cache-control"), retryAfter: res.headers.get("retry-after") }
}

beforeEach(() => {
  state.otpError = null
  state.otpThrows = false
  state.otpDelayMs = 0
  state.otpCalls = []
  state.verifyCalls = []
  state.verifyError = null
  state.issued = new Set()
  delete process.env.NEXT_PUBLIC_SITE_URL
  // Les tests de plafond par IP supposent les en-têtes de proxy fiables (comme sur Vercel).
  vi.stubEnv("VERCEL", "1")
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.useRealTimers()
  vi.restoreAllMocks()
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
    expect(isEmailOtpLengthValid("abcdef")).toBe(false)
  })

  it("normalise l'e-mail ; la clé de limite est hachée (jamais l'adresse)", () => {
    expect(normalizeEmail("  Ama@Example.COM ")).toBe("ama@example.com")
    expect(normalizeEmail("pas-un-email")).toBeNull()
    expect(hashEmailKey("ama@example.com")).toMatch(/^[0-9a-f]{32}$/)
    expect(hashEmailKey("ama@example.com")).not.toContain("ama")
  })

  it("reconnaît les échecs de livraison SMS, y compris OTP_STORAGE_NOT_CONFIGURED", () => {
    expect(isSmsDeliveryFailure(503, "SMS_UNAVAILABLE")).toBe(true)
    expect(isSmsDeliveryFailure(503, "OTP_STORAGE_NOT_CONFIGURED")).toBe(true)
    expect(isSmsDeliveryFailure(502, "INCONNU")).toBe(true)
    expect(isSmsDeliveryFailure(400, undefined)).toBe(false)
    expect(isSmsDeliveryFailure(429, undefined)).toBe(false)
  })

  it("classe les erreurs Supabase", () => {
    expect(classifyEmailOtpError({ code: "otp_disabled", message: "Signups not allowed for otp" })).toBe("neutral")
    expect(classifyEmailOtpError({ message: "User not found" })).toBe("neutral")
    expect(classifyEmailOtpError({ code: "over_email_send_rate_limit", status: 429 })).toBe("rate_limited")
    expect(classifyEmailOtpError({ message: "Error sending magic link email", status: 500 })).toBe("send_failed")
    expect(classifyEmailOtpError({ name: "AuthRetryableFetchError", message: "fetch failed", status: 0 })).toBe("network")
  })

  it("origine des liens : NEXT_PUBLIC_SITE_URL ou constante, jamais une valeur de la requête", () => {
    process.env.NEXT_PUBLIC_SITE_URL = "https://mygwa.org/"
    expect(siteOrigin()).toBe("https://mygwa.org")
    process.env.NEXT_PUBLIC_SITE_URL = "javascript:alert(1)"
    expect(siteOrigin()).toBe(SITE_ORIGIN_FALLBACK)
    delete process.env.NEXT_PUBLIC_SITE_URL
    expect(siteOrigin()).toBe("https://mygwa.org")
    expect(siteOrigin.length).toBe(0) // aucune entrée possible depuis la requête
  })

})

describe("POST /api/auth/email-otp — envoi", () => {
  it("envoie le code (shouldCreateUser=false), 200 neutre, no-store", async () => {
    const email = newEmail()
    const r = await post({ email: email.toUpperCase() })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ success: true, channel: "email", message: EMAIL_OTP_SENT })
    expect(r.cache).toBe("private, no-store")
    expect(state.otpCalls).toHaveLength(1)
    expect(state.otpCalls[0].email).toBe(email)
    expect(state.otpCalls[0].options).toMatchObject({ shouldCreateUser: false })
  })

  it("e-mail invalide → 400 sans appel", async () => {
    expect((await post({ email: "x" })).status).toBe(400)
    expect((await post({ email: 42 })).status).toBe(400)
    expect(state.otpCalls).toHaveLength(0)
  })

  it("liens : NEXT_PUBLIC_SITE_URL même si un Origin étranger est envoyé", async () => {
    process.env.NEXT_PUBLIC_SITE_URL = "https://mygwa.org"
    await post({ email: newEmail() }, { headers: { Origin: "https://evil.example", Authorization: "Bearer x" } })
    expect(state.otpCalls[0].options.emailRedirectTo).toBe("https://mygwa.org/auth/callback")
  })

  it("liens : sans NEXT_PUBLIC_SITE_URL, constante de prod même si Host / Origin / URL sont étrangers", async () => {
    await post(
      { email: newEmail() },
      { url: "https://evil.example/api/auth/email-otp", headers: { Origin: "https://evil.example", Host: "evil.example", "X-Forwarded-Host": "evil.example" } },
    )
    expect(state.otpCalls[0].options.emailRedirectTo).toBe("https://mygwa.org/auth/callback")
  })

  it("forgot-password : redirectTo construit depuis la valeur serveur uniquement", () => {
    const src = readFileSync(path.join(__dirname, "..", "app", "api", "auth", "forgot-password", "route.ts"), "utf8")
    expect(src).toContain("siteOrigin()")
    expect(src).not.toMatch(/request\.url|headers\.get\(["'](origin|host)/i)
  })

  it("connu / inconnu / SMTP / limite Supabase / réseau / exception / délai 60 s : statut, corps, en-têtes et plancher identiques", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const ip = newIp()
    const runs: Awaited<ReturnType<typeof post>>[] = []
    runs.push(await post({ email: newEmail() }, { ip })) // compte connu, envoi OK
    state.otpError = { code: "otp_disabled", message: "Signups not allowed for otp", status: 422 }
    runs.push(await post({ email: newEmail() }, { ip })) // compte inconnu
    state.otpError = { name: "AuthApiError", message: "Error sending magic link email", status: 500 }
    runs.push(await post({ email: newEmail() }, { ip })) // SMTP
    state.otpError = { code: "over_email_send_rate_limit", status: 429, message: "rate limit" }
    runs.push(await post({ email: newEmail() }, { ip })) // limite Supabase
    state.otpError = { name: "AuthRetryableFetchError", message: "fetch failed", status: 0 }
    runs.push(await post({ email: newEmail() }, { ip })) // GoTrue injoignable : plus de 503
    state.otpError = null
    state.otpThrows = true
    runs.push(await post({ email: newEmail() }, { ip })) // exception
    state.otpThrows = false
    const e = newEmail()
    await post({ email: e }, { ip })
    runs.push(await post({ email: e }, { ip })) // 2e demande < 60 s
    for (const r of runs) {
      expect(r.status).toBe(200)
      expect(r.body).toEqual(runs[0].body)
      expect(r.headers).toBe(runs[0].headers)
      expect(r.ms).toBeGreaterThanOrEqual(FLOOR - 20)
    }
    const times = runs.map((r) => r.ms)
    expect(Math.max(...times) - Math.min(...times)).toBeLessThan(200)
  })

  it("GoTrue en 500 (panne SMTP, AuthRetryableFetchError côté auth-js) : compte connu = même 200 qu'un inconnu", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const ip = newIp()
    state.otpError = { name: "AuthRetryableFetchError", message: "Error sending magic link email", status: 500 }
    const known = await post({ email: newEmail() }, { ip })
    state.otpError = { code: "otp_disabled", message: "Signups not allowed for otp", status: 422 }
    const unknown = await post({ email: newEmail() }, { ip })
    expect(known.status).toBe(200)
    expect([known.status, known.body, known.headers]).toEqual([unknown.status, unknown.body, unknown.headers])
  })

  it("Upstash absent en production : 503 identique pour tous + Retry-After, détecté AVANT tout envoi", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    vi.stubEnv("VERCEL_ENV", "production")
    try {
      const a = await post({ email: newEmail() })
      state.otpError = { code: "user_not_found", message: "User not found", status: 400 }
      const b = await post({ email: newEmail() })
      expect(a.status).toBe(503)
      expect([b.status, b.body, b.headers]).toEqual([a.status, a.body, a.headers])
      expect(a.retryAfter).toBe("60")
      expect(state.otpCalls).toHaveLength(0)
      const v = await verify({ email: newEmail(), code: "123456" })
      expect(v.status).toBe(503)
      expect(state.verifyCalls).toHaveLength(0)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("SMTP lent (plus long que le plancher) : même latence, l'envoi continue en arrière-plan", async () => {
    state.otpDelayMs = FLOOR * 3
    const slow = await post({ email: newEmail() })
    state.otpDelayMs = 0
    const fast = await post({ email: newEmail() })
    expect(slow.status).toBe(200)
    expect(slow.body).toEqual(fast.body)
    expect(slow.ms).toBeLessThan(FLOOR + 150)
  })

  it("une panne d'envoi côté GoTrue ne donne PAS de réponse différente et laisse un log serveur utile sans e-mail", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {})
    state.otpError = { name: "AuthApiError", message: "Error sending magic link email", status: 500, code: "unexpected_failure" }
    const email = newEmail()
    const r = await post({ email })
    expect(r.status).toBe(200)
    const logged = spy.mock.calls.map((c) => c.join(" ")).join("\n")
    expect(logged).toContain("send_failed")
    expect(logged).toContain("unexpected_failure")
    expect(logged).toContain("500")
    expect(logged).not.toContain(email)
  })

  it("délai de 60 s par e-mail : 2e demande = même réponse, aucun nouvel envoi ; inconnu identique", async () => {
    const ip = newIp()
    const known = newEmail()
    const a1 = await post({ email: known }, { ip })
    const a2 = await post({ email: known }, { ip })
    expect(a2).toMatchObject({ status: a1.status, body: a1.body })
    expect(state.otpCalls.filter((c) => c.email === known)).toHaveLength(1)
    state.otpError = { code: "user_not_found", message: "User not found", status: 400 }
    const unknown = newEmail()
    const b1 = await post({ email: unknown }, { ip })
    const b2 = await post({ email: unknown }, { ip })
    expect([b1.status, b1.body]).toEqual([a1.status, a1.body])
    expect([b2.status, b2.body]).toEqual([a2.status, a2.body])
  })

  it("GoTrue injoignable (réseau, statut 0) : le délai de 60 s est libéré (vraie nouvelle tentative), réponse inchangée", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const ip = newIp()
    const known = newEmail()
    state.otpError = { name: "AuthRetryableFetchError", message: "fetch failed", status: 0 }
    const a1 = await post({ email: known }, { ip })
    state.otpError = null
    const a2 = await post({ email: known }, { ip })
    expect(state.otpCalls.filter((c) => c.email === known)).toHaveLength(2)
    for (const r of [a2]) expect([r.status, r.body, r.headers]).toEqual([a1.status, a1.body, a1.headers])
  })

  it("P1-A : échec GoTrue (500, 502, 503, 429) puis réessai immédiat < 60 s : connu et inconnu indiscernables (même réponse, même nombre d'appels GoTrue)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const failures = [
      { name: "AuthRetryableFetchError", message: "Error sending magic link email", status: 500 },
      { name: "AuthRetryableFetchError", message: "HTTP 502", status: 502 },
      { name: "AuthRetryableFetchError", message: "HTTP 503", status: 503 },
      { code: "over_email_send_rate_limit", message: "rate limit", status: 429 },
    ]
    for (const failure of failures) {
      const ip = newIp()
      const known = newEmail()
      const unknown = newEmail()
      const seq: Record<string, unknown[]> = {}
      for (const [label, email] of [["known", known], ["unknown", unknown]] as const) {
        const before = state.otpCalls.filter((c) => c.email === email).length
        const rs = []
        const counts = []
        for (let i = 0; i < 3; i++) {
          state.otpError = label === "known" ? failure : { code: "user_not_found", message: "User not found", status: 400 }
          if (label === "known" && i > 0) state.otpError = null // la panne est passée au réessai : un rappel de GoTrue serait visible
          const r = await post({ email }, { ip })
          rs.push([r.status, r.body, r.headers])
          counts.push(state.otpCalls.filter((c) => c.email === email).length - before)
        }
        seq[label] = [rs, counts]
      }
      expect(seq.known, JSON.stringify(failure)).toEqual(seq.unknown)
      expect((seq.known as [unknown, number[]])[1]).toEqual([1, 1, 1])
    }
  }, 30000)

  it("P2 : hors Vercel et sans proxy de confiance, x-real-ip / x-forwarded-for ne permettent pas de contourner le plafond par IP", async () => {
    vi.stubEnv("VERCEL", "")
    vi.stubEnv("VERCEL_ENV", "")
    vi.stubEnv("TRUSTED_PROXY_HEADERS", "")
    const statuses: number[] = []
    for (let i = 0; i < 22; i++) {
      const r = await post({ email: newEmail() }, { headers: { "x-vercel-forwarded-for": "", "x-real-ip": `198.51.100.${i}`, "x-forwarded-for": `203.0.113.${i}` } })
      statuses.push(r.status)
    }
    expect(statuses[20]).toBe(429)
    expect(statuses[21]).toBe(429)
  }, 30000)

  it("après 60 s l'envoi est de nouveau possible ; 5 envois par heure puis réponse neutre sans envoi", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-12-09T10:00:00Z"))
    const ip = newIp()
    const email = newEmail()
    for (let i = 0; i < 6; i++) {
      const r = await post({ email }, { ip: `${ip.split(".").slice(0, 3).join(".")}.${i + 1}` })
      expect(r.status).toBe(200)
      vi.setSystemTime(Date.now() + 61_000)
    }
    expect(state.otpCalls.filter((c) => c.email === email)).toHaveLength(5)
  })

  it("plafond par IP seule : 20 e-mails distincts passent, le 21e = 429 ; une autre IP n'est pas touchée", async () => {
    const ip = newIp()
    for (let i = 0; i < 20; i++) expect((await post({ email: newEmail() }, { ip })).status).toBe(200)
    const r = await post({ email: newEmail() }, { ip })
    expect(r.status).toBe(429)
    expect(r.body.code).toBe("EMAIL_OTP_RATE_LIMITED")
    expect(Number(r.retryAfter)).toBeGreaterThan(0)
    expect(Number(r.retryAfter)).toBeLessThanOrEqual(15 * 60)
    expect(state.otpCalls).toHaveLength(20)
    expect((await post({ email: newEmail() }, { ip: newIp() })).status).toBe(200)
  }, 30_000)
})

describe("POST /api/auth/email-otp/verify — vérification serveur", () => {
  it("code correct après envoi → 200, session posée côté serveur, no-store", async () => {
    const email = newEmail()
    await post({ email })
    const r = await verify({ email, code: "123456" })
    expect(r.status).toBe(200)
    expect(r.body).toEqual({ success: true })
    expect(r.cache).toBe("private, no-store")
    expect(state.verifyCalls).toEqual([{ email, token: "123456", type: "email" }])
  })

  it("code mal formé → 400 sans consommer d'essai ni appeler Supabase", async () => {
    const email = newEmail()
    await post({ email })
    expect((await verify({ email, code: "12ab" })).status).toBe(400)
    expect((await verify({ email: "x", code: "123456" })).status).toBe(400)
    expect(state.verifyCalls).toHaveLength(0)
  })

  it("5 essais puis blocage : le 6e est refusé (429) même avec le bon code", async () => {
    const email = newEmail()
    await post({ email })
    for (let i = 0; i < EMAIL_OTP_MAX_VERIFY_ATTEMPTS; i++) {
      const r = await verify({ email, code: "000000" })
      expect(r.status).toBe(400)
      expect(r.body.code).toBe("EMAIL_OTP_INVALID")
    }
    const locked = await verify({ email, code: state.goodCode })
    expect(locked.status).toBe(429)
    expect(locked.body.code).toBe("EMAIL_OTP_LOCKED")
    expect(Number(locked.retryAfter)).toBeGreaterThan(0)
    expect(Number(locked.retryAfter)).toBeLessThanOrEqual(EMAIL_OTP_TTL_SECONDS)
    expect(state.verifyCalls).toHaveLength(EMAIL_OTP_MAX_VERIFY_ATTEMPTS)
  })

  it("expiration : au-delà de 600 s le code est refusé (appel GoTrue factice, résultat ignoré)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-12-09T11:00:00Z"))
    const email = newEmail()
    await post({ email })
    vi.setSystemTime(Date.now() + (EMAIL_OTP_TTL_SECONDS + 1) * 1000)
    const r = await verify({ email, code: state.goodCode })
    expect(r.status).toBe(400)
    expect(r.body.code).toBe("EMAIL_OTP_INVALID")
    expect(state.verifyCalls).toEqual([{ email, token: "000000", type: "email" }]) // appel factice : le bon code n'est pas transmis
  })

  it("un renvoi refusé par Supabase ne prolonge pas l'ancien code (horodatage conservé)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-12-09T13:00:00Z"))
    const email = newEmail()
    await post({ email }) // émission confirmée à T0
    vi.setSystemTime(Date.now() + 120_000)
    state.otpError = { code: "over_email_send_rate_limit", status: 429, message: "rate limit" }
    await post({ email }) // renvoi refusé à T0 + 120 s
    state.otpError = null
    vi.setSystemTime(Date.now() + (EMAIL_OTP_TTL_SECONDS - 120 + 1) * 1000) // T0 + 601 s
    const r = await verify({ email, code: state.goodCode })
    expect(r.status).toBe(400)
    expect(state.verifyCalls).toEqual([{ email, token: "000000", type: "email" }]) // appel factice, résultat ignoré
  })

  it("compte inconnu : horodatage posé comme pour un compte connu, GoTrue appelé, réponse « mauvais code »", async () => {
    state.otpError = { code: "user_not_found", message: "User not found", status: 400 }
    const unknown = newEmail()
    await post({ email: unknown })
    const r = await verify({ email: unknown, code: "123456" })
    expect(r.status).toBe(400)
    expect(r.body.code).toBe("EMAIL_OTP_INVALID")
    expect(state.verifyCalls).toEqual([{ email: unknown, token: "123456", type: "email" }])
  })

  it("juste avant 600 s le code est encore accepté", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-12-09T12:00:00Z"))
    const email = newEmail()
    await post({ email })
    vi.setSystemTime(Date.now() + (EMAIL_OTP_TTL_SECONDS - 5) * 1000)
    expect((await verify({ email, code: state.goodCode })).status).toBe(200)
  })

  it("aucun oracle : e-mail jamais demandé / compte inconnu / mauvais code = même réponse", async () => {
    const never = await verify({ email: newEmail(), code: "123456" })
    state.otpError = { code: "user_not_found", message: "User not found", status: 400 }
    const unknown = newEmail()
    await post({ email: unknown })
    const wrong = await verify({ email: unknown, code: "000000" })
    expect(never.status).toBe(400)
    expect(wrong.status).toBe(400)
    expect(never.body).toEqual(wrong.body)
  })

  it("P1-B : GoTrue en 500 sur la vérification : compte connu et compte inconnu = même réponse (statut, corps, en-têtes)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const known = newEmail()
    await post({ email: known })
    state.otpError = { code: "user_not_found", message: "User not found", status: 400 }
    const unknown = newEmail()
    await post({ email: unknown })
    state.verifyError = { name: "AuthRetryableFetchError", message: "HTTP 500", status: 500 }
    const snap = async (email: string) => {
      const { POST } = await import("@/app/api/auth/email-otp/verify/route")
      const res = await POST(new Request("https://mygwa.org/api/auth/email-otp/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-vercel-forwarded-for": newIp() },
        body: JSON.stringify({ email, code: "654321" }),
      }))
      return { status: res.status, body: await res.json(), headers: JSON.stringify([...res.headers.entries()].sort()) }
    }
    const a = await snap(known)
    const b = await snap(unknown)
    expect(a.status).toBe(400)
    expect(a.body.code).toBe("EMAIL_OTP_INVALID")
    expect(a).toEqual(b)
    // jamais émis : même réponse aussi
    expect(await snap(newEmail())).toEqual(a)
  })

  it("P1-B : plancher de latence constant sur la vérification (connu, inconnu, jamais émis, code bon)", async () => {
    const known = newEmail()
    await post({ email: known })
    state.otpError = { code: "user_not_found", message: "User not found", status: 400 }
    const unknown = newEmail()
    await post({ email: unknown })
    state.otpError = null
    const timed = async (body: unknown) => {
      const { POST } = await import("@/app/api/auth/email-otp/verify/route")
      const t0 = Date.now()
      const res = await POST(new Request("https://mygwa.org/api/auth/email-otp/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-vercel-forwarded-for": newIp() },
        body: JSON.stringify(body),
      }))
      return { status: res.status, ms: Date.now() - t0 }
    }
    const rs = [
      await timed({ email: known, code: "654321" }),
      await timed({ email: unknown, code: "654321" }),
      await timed({ email: newEmail(), code: "654321" }),
      await timed({ email: known, code: state.goodCode }),
    ]
    expect(rs.map((r) => r.status)).toEqual([400, 400, 400, 200])
    for (const r of rs) expect(r.ms).toBeGreaterThanOrEqual(FLOOR - 5)
    expect(state.verifyCalls).toHaveLength(4) // GoTrue appelé dans tous les cas
  })

  it("plafond par IP seule sur la vérification : 30 puis 429", async () => {
    const ip = newIp()
    for (let i = 0; i < 30; i++) expect((await verify({ email: newEmail(), code: "000000" }, ip)).status).toBe(400)
    const r = await verify({ email: newEmail(), code: "000000" }, ip)
    expect(r.status).toBe(429)
    expect(Number(r.retryAfter)).toBeGreaterThan(0)
  }, 30000)
})

describe("écran de connexion (analyse du code source par AST)", () => {
  const file = path.join(__dirname, "..", "app", "auth", "login", "page.tsx")
  const src = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)

  const calls: { text: string; callee: string; fn: string | null; node: ts.CallExpression }[] = []
  const visit = (node: ts.Node, fn: string | null) => {
    let current = fn
    if (ts.isVariableDeclaration(node) && node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)) && ts.isIdentifier(node.name)) {
      current = node.name.text
    }
    if (ts.isCallExpression(node)) calls.push({ text: node.getText(src), callee: node.expression.getText(src), fn: current, node })
    ts.forEachChild(node, (c) => visit(c, current))
  }
  visit(src, null)

  it("n'appelle jamais signInWithOtp ni verifyOtp côté client", () => {
    expect(calls.filter((c) => /signInWithOtp|verifyOtp/.test(c.callee))).toEqual([])
  })

  it("envoi et vérification passent par les routes serveur", () => {
    const urls = calls.filter((c) => c.callee === "fetch").map((c) => c.text)
    expect(urls.some((t) => t.includes('"/api/auth/email-otp"'))).toBe(true)
    expect(urls.some((t) => t.includes('"/api/auth/email-otp/verify"'))).toBe(true)
  })

  it("l'étape « code » n'est affichée qu'après une réponse OK, uniquement depuis sendEmailOtp", () => {
    const verifySteps = calls.filter((c) => c.callee === "setEmailStep" && c.text.includes('"otp-verify"'))
    expect(verifySteps).toHaveLength(1)
    expect(verifySteps[0].fn).toBe("sendEmailOtp")
    // Elle suit un « if (!res.ok) { … return } ».
    const fnSrc = calls.find((c) => c.fn === "sendEmailOtp")!
    const body = fnSrc.node.getSourceFile().text
    const start = body.indexOf("const sendEmailOtp")
    const seg = body.slice(start, body.indexOf("const handleVerifyEmailOtp"))
    expect(seg.indexOf("if (!res.ok)")).toBeGreaterThan(-1)
    expect(seg.indexOf("if (!res.ok)")).toBeLessThan(seg.indexOf('setEmailStep("otp-verify")'))
  })

  it("un renvoi qui échoue ne quitte pas l'étape code : setEmailStep(otp-request) est conditionné à !inVerifyStep", () => {
    const requestSteps = calls.filter((c) => c.fn === "sendEmailOtp" && c.callee === "setEmailStep" && c.text.includes('"otp-request"'))
    expect(requestSteps.length).toBeGreaterThanOrEqual(3)
    for (const c of requestSteps) {
      const parent = c.node.parent?.parent
      expect(parent && ts.isIfStatement(parent) ? parent.expression.getText(src) : "").toBe("!inVerifyStep")
    }
  })

  it("la vérification et le renvoi portent sur l'adresse réellement utilisée lors de l'envoi", () => {
    const text = src.text
    const seg = text.slice(text.indexOf("const handleVerifyEmailOtp"), text.indexOf("const handleSendOtp"))
    expect(seg).toContain("const target = emailOtpTarget || normalizeEmail(email)")
    expect(calls.some((c) => c.fn === "sendEmailOtp" && c.text === "setEmailOtpTarget(target)")).toBe(true)
    expect(text).toContain("sendEmailOtp(emailOtpTarget || email)")
  })

  it("champ e-mail en lecture seule pendant l'envoi (le code part vers l'adresse affichée)", () => {
    const text = src.text
    const form = text.slice(text.indexOf('data-testid="email-otp-request"'))
    const input = form.slice(form.indexOf("<Input"), form.indexOf("/>", form.indexOf("<Input")))
    expect(input).toContain("readOnly={isLoading}")
    expect(input).toContain('data-testid="email-otp-request-email"')
  })

  it("l'échec SMS bascule vers l'e-mail via isSmsDeliveryFailure sans passer directement à l'étape code", () => {
    const sms = calls.filter((c) => c.fn === "handleSendOtp")
    expect(sms.some((c) => c.callee === "isSmsDeliveryFailure")).toBe(true)
    expect(sms.some((c) => c.callee === "setEmailStep" && c.text.includes('"otp-verify"'))).toBe(false)
  })
})

describe("IP client pour les plafonds OTP e-mail (P2)", () => {
  it("Vercel ou proxy de confiance : en-têtes utilisés ; sinon seau commun, en-têtes ignorés", async () => {
    const { resolveRateLimitClientIp } = await import("@/lib/security/client-ip")
    const h = new Headers({ "x-real-ip": "198.51.100.7", "x-forwarded-for": "203.0.113.9" })
    vi.stubEnv("VERCEL", "1")
    expect(resolveRateLimitClientIp(h)).toBe("198.51.100.7")
    vi.stubEnv("VERCEL", "")
    vi.stubEnv("VERCEL_ENV", "")
    vi.stubEnv("TRUSTED_PROXY_HEADERS", "")
    expect(resolveRateLimitClientIp(h)).toBe("untrusted")
    expect(resolveRateLimitClientIp(new Headers({ "x-real-ip": "198.51.100.8" }))).toBe("untrusted")
    vi.stubEnv("TRUSTED_PROXY_HEADERS", "true")
    expect(resolveRateLimitClientIp(h)).toBe("198.51.100.7")
  })
})

describe("points non revérifiés par QA @e7d951c (P1-C non concerné)", () => {
  const clearProxy = () => {
    vi.stubEnv("VERCEL", "")
    vi.stubEnv("VERCEL_ENV", "")
  }

  it("TRUSTED_PROXY_HEADERS=true hors Vercel : plafond verify par IP (30 puis 429), une autre IP n'est pas touchée", async () => {
    clearProxy()
    vi.stubEnv("TRUSTED_PROXY_HEADERS", "true")
    const a = newIp()
    for (let i = 0; i < 30; i++) expect((await verify({ email: newEmail(), code: "111111" }, a)).status).toBe(400)
    const blocked = await verify({ email: newEmail(), code: "111111" }, a)
    expect(blocked.status).toBe(429)
    expect((await verify({ email: newEmail(), code: "111111" }, newIp())).status).toBe(400)
  }, 30000)

  it("TRUSTED_PROXY_HEADERS=true hors Vercel : des IP tournantes ne partagent pas le seau verify", async () => {
    clearProxy()
    vi.stubEnv("TRUSTED_PROXY_HEADERS", "true")
    for (let i = 0; i < 35; i++) expect((await verify({ email: newEmail(), code: "111111" }, `198.51.100.${i + 1}`)).status).toBe(400)
  }, 30000)

  it("VERCEL=1 : plafond verify par IP via x-vercel-forwarded-for, malgré x-real-ip et XFF tournants ; autre IP Vercel libre", async () => {
    vi.stubEnv("VERCEL", "1")
    const { POST } = await import("@/app/api/auth/email-otp/verify/route")
    const hit = async (vercelIp: string, i: number) => {
      const res = await POST(
        new Request("https://mygwa.org/api/auth/email-otp/verify", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-vercel-forwarded-for": vercelIp,
            "x-real-ip": `203.0.113.${i + 1}`,
            "x-forwarded-for": `192.0.2.${i + 1}`,
          },
          body: JSON.stringify({ email: newEmail(), code: "111111" }),
        }),
      )
      return res.status
    }
    const fixed = newIp()
    const st: number[] = []
    for (let i = 0; i < 31; i++) st.push(await hit(fixed, i))
    expect(st.slice(0, 30).every((s) => s === 400)).toBe(true)
    expect(st[30]).toBe(429)
    expect(await hit(newIp(), 99)).toBe(400)
  }, 30000)

  it("VERCEL=1 sans x-vercel-forwarded-for : x-real-ip fixe, XFF tournant → 31e vérification = 429", async () => {
    vi.stubEnv("VERCEL", "1")
    const { POST } = await import("@/app/api/auth/email-otp/verify/route")
    const real = newIp()
    const st: number[] = []
    for (let i = 0; i < 31; i++) {
      const res = await POST(
        new Request("https://mygwa.org/api/auth/email-otp/verify", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-vercel-forwarded-for": "", "x-real-ip": real, "x-forwarded-for": `192.0.2.${i + 1}` },
          body: JSON.stringify({ email: newEmail(), code: "111111" }),
        }),
      )
      st.push(res.status)
    }
    expect(st.slice(0, 30).every((s) => s === 400)).toBe(true)
    expect(st[30]).toBe(429)
  }, 30000)
})
