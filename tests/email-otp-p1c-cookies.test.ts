import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

// P1-C : vrais clients Supabase (SSR et sans cookies), GoTrue simulé par fetch.
// Les cookies écrits par le client SSR via next/headers sont ceux que Next pose en Set-Cookie sur la réponse.
const FLOOR = 300
process.env.EMAIL_OTP_MIN_LATENCY_MS = String(FLOOR)
process.env.NEXT_PUBLIC_SUPABASE_URL = "https://gotrue.test"
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon-test-key"

const jar = new Map<string, string>()
const writes: string[] = []
vi.mock("next/headers", () => ({
  cookies: async () => ({
    getAll: () => [...jar.entries()].map(([name, value]) => ({ name, value })),
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name) } : undefined),
    set: (name: string, value: string) => {
      writes.push(name)
      jar.set(name, value)
    },
    delete: (name: string) => jar.delete(name),
  }),
  headers: async () => new Headers(),
}))

const gotrue = { acceptDummy: false, verifyBodies: [] as { email?: string; token?: string; type?: string }[] }
const realFetch = globalThis.fetch

function session() {
  const exp = Math.floor(Date.now() / 1000) + 3600
  return {
    access_token: "header.payload.sig",
    token_type: "bearer",
    expires_in: 3600,
    expires_at: exp,
    refresh_token: "refresh-test",
    user: { id: "00000000-0000-4000-8000-000000000001", aud: "authenticated", role: "authenticated", email: "x@example.com", app_metadata: {}, user_metadata: {}, created_at: new Date().toISOString() },
  }
}

let seq = 0
const newEmail = () => `p1c-${Date.now().toString(36)}-${seq++}@example.com`
const newIp = () => `10.200.${(seq >> 8) & 255}.${(seq++ % 250) + 1}`

async function call(path: string, body: unknown) {
  const mod = path.endsWith("verify") ? await import("@/app/api/auth/email-otp/verify/route") : await import("@/app/api/auth/email-otp/route")
  const t0 = Date.now()
  const res = await mod.POST(
    new Request(`https://mygwa.org${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-vercel-forwarded-for": newIp() },
      body: JSON.stringify(body),
    }),
  )
  return { status: res.status, body: await res.json(), setCookie: res.headers.getSetCookie(), ms: Date.now() - t0 }
}
const send = (email: string) => call("/api/auth/email-otp", { email })
const verify = (email: string, code: string) => call("/api/auth/email-otp/verify", { email, code })
// Cookies de SESSION seulement (les cookies PKCE « code-verifier » viennent de l'envoi, pas d'une session).
const authCookies = () => writes.filter((n) => /^sb-.*auth-token(\.\d+)?$/.test(n))

beforeEach(() => {
  jar.clear()
  writes.length = 0
  gotrue.acceptDummy = false
  gotrue.verifyBodies = []
  vi.stubEnv("VERCEL", "1")
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    if (url.includes("/auth/v1/otp")) return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
    if (url.includes("/auth/v1/verify")) {
      const b = JSON.parse(String(init?.body ?? "{}"))
      gotrue.verifyBodies.push(b)
      if (b.token === "123456" || (gotrue.acceptDummy && b.token === "000000")) {
        return new Response(JSON.stringify(session()), { status: 200, headers: { "content-type": "application/json" } })
      }
      return new Response(JSON.stringify({ code: 403, error_code: "otp_expired", msg: "Token has expired or is invalid" }), {
        status: 403,
        headers: { "content-type": "application/json" },
      })
    }
    throw new Error(`unexpected fetch ${url}`)
  }) as typeof fetch
})
afterEach(() => {
  globalThis.fetch = realFetch
  vi.unstubAllEnvs()
})

describe("P1-C — appel factice du verify sans cookie de session (vrais clients Supabase)", () => {
  it("contrôle : marqueur valide + bon code → 200 et cookie de session écrit par le client SSR", async () => {
    const email = newEmail()
    expect((await send(email)).status).toBe(200)
    writes.length = 0
    const r = await verify(email, "123456")
    expect(r.status).toBe(200)
    expect(authCookies().length).toBeGreaterThan(0)
  })

  it("marqueur absent, GoTrue accepte 000000 → 400 et aucun cookie d'auth", async () => {
    gotrue.acceptDummy = true
    const email = newEmail()
    const r = await verify(email, "111111")
    expect(r.status).toBe(400)
    expect(r.body).toMatchObject({ code: "EMAIL_OTP_INVALID" })
    expect(gotrue.verifyBodies).toMatchObject([{ email, token: "000000", type: "email" }])
    expect(authCookies()).toEqual([])
    expect(r.setCookie.filter((c) => c.includes("auth-token"))).toEqual([])
  })

  it("marqueur expiré, bon code soumis, GoTrue accepte 000000 → 400 et aucun cookie d'auth", async () => {
    const email = newEmail()
    expect((await send(email)).status).toBe(200)
    const { EMAIL_OTP_TTL_SECONDS } = await import("@/lib/auth/email-otp")
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + (EMAIL_OTP_TTL_SECONDS + 5) * 1000 })
    try {
      gotrue.acceptDummy = true
      writes.length = 0
      const r = await verify(email, "123456")
      expect(r.status).toBe(400)
      expect(gotrue.verifyBodies.at(-1)).toMatchObject({ email, token: "000000", type: "email" })
      expect(authCookies()).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it("marqueur valide + mauvais code, GoTrue accepte 000000 → 400, aucun cookie (le vrai code est envoyé)", async () => {
    const email = newEmail()
    expect((await send(email)).status).toBe(200)
    gotrue.acceptDummy = true
    writes.length = 0
    const r = await verify(email, "654321")
    expect(r.status).toBe(400)
    expect(gotrue.verifyBodies.at(-1)?.token).toBe("654321")
    expect(authCookies()).toEqual([])
  })

  it("même forme et même plancher de latence que le cas réel (mauvais code, marqueur valide)", async () => {
    const known = newEmail()
    expect((await send(known)).status).toBe(200)
    const real = await verify(known, "654321")
    gotrue.acceptDummy = true
    const dummy = await verify(newEmail(), "654321")
    expect(dummy.status).toBe(real.status)
    expect(Object.keys(dummy.body).sort()).toEqual(Object.keys(real.body).sort())
    expect(dummy.body.code).toBe(real.body.code)
    expect(real.ms).toBeGreaterThanOrEqual(FLOOR - 5)
    expect(dummy.ms).toBeGreaterThanOrEqual(FLOOR - 5)
    expect(authCookies()).toEqual([])
  })
})
