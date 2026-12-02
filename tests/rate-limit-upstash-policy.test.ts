import { beforeEach, describe, expect, it, vi } from "vitest"

const upstash = vi.hoisted(() => ({
  configured: false,
  incr: vi.fn(async (): Promise<number | null> => 1),
  blocked: vi.fn(async (): Promise<number | null> => null),
}))
const sentry = vi.hoisted(() => ({ captureMessage: vi.fn() }))

vi.mock("next/headers", () => ({ headers: async () => new Headers() }))
vi.mock("@sentry/nextjs", () => ({ captureMessage: sentry.captureMessage }))
vi.mock("@/lib/security/upstash", () => ({
  hasUpstash: () => upstash.configured,
  upstashIncr: upstash.incr,
  upstashGetBlocked: upstash.blocked,
  upstashSetBlocked: vi.fn(async () => {}),
}))

const CFG = { maxRequests: 2, windowMs: 60_000 }

async function load() {
  return import("@/lib/security/rate-limiter")
}

describe("rate limit : politique Upstash (production vs dev/test)", () => {
  beforeEach(async () => {
    vi.unstubAllEnvs()
    upstash.configured = false
    upstash.incr.mockReset().mockResolvedValue(1)
    upstash.blocked.mockReset().mockResolvedValue(null)
    sentry.captureMessage.mockReset()
    vi.spyOn(console, "error").mockImplementation(() => {})
    ;(await load()).__resetRateLimitReportForTests()
  })

  it("production, Upstash configuré mais en erreur → refus (fail-closed)", async () => {
    vi.stubEnv("NODE_ENV", "production")
    upstash.configured = true
    upstash.incr.mockRejectedValue(new Error("redis down"))
    const { rateLimit } = await load()
    const r = await rateLimit("k-err", CFG)
    expect(r.success).toBe(false)
    expect(r.blocked).toBe(true)
  })

  it("production, Upstash configuré mais réponse null → refus (fail-closed)", async () => {
    vi.stubEnv("NODE_ENV", "production")
    upstash.configured = true
    upstash.incr.mockResolvedValue(null)
    const { rateLimit } = await load()
    expect((await rateLimit("k-null", CFG)).success).toBe(false)
  })

  it("production, Upstash configuré et sain → compteur Redis", async () => {
    vi.stubEnv("NODE_ENV", "production")
    upstash.configured = true
    upstash.incr.mockResolvedValue(1)
    const { rateLimit } = await load()
    const r = await rateLimit("k-ok", CFG)
    expect(r.success).toBe(true)
    expect(sentry.captureMessage).not.toHaveBeenCalled()
  })

  it("production, Upstash ABSENT → repli mémoire (n'empêche pas l'OTP) et un seul signalement par instance", async () => {
    vi.stubEnv("NODE_ENV", "production")
    upstash.configured = false
    const { rateLimit } = await load()
    expect((await rateLimit("k-mem-1", CFG)).success).toBe(true)
    expect((await rateLimit("k-mem-2", CFG)).success).toBe(true)
    expect((await rateLimit("k-mem-2", CFG)).success).toBe(true)
    expect((await rateLimit("k-mem-2", CFG)).success).toBe(false) // le repli limite bien, par instance
    expect(sentry.captureMessage).toHaveBeenCalledTimes(1)
    const [msg, level] = sentry.captureMessage.mock.calls[0]
    expect(level).toBe("error")
    expect(String(msg)).not.toMatch(/k-mem|@|\+\d{6,}/) // aucune clé ni donnée personnelle
    const logged = (console.error as unknown as ReturnType<typeof vi.fn>).mock.calls.filter((c) =>
      String(c[0]).includes("Upstash absent en production"),
    )
    expect(logged).toHaveLength(1)
  })

  it("dev et test : repli mémoire sans signalement, même si Upstash est en erreur", async () => {
    vi.stubEnv("NODE_ENV", "test")
    upstash.configured = true
    upstash.incr.mockRejectedValue(new Error("redis down"))
    const { rateLimit } = await load()
    expect((await rateLimit("k-dev", CFG)).success).toBe(true)
    vi.stubEnv("NODE_ENV", "development")
    upstash.configured = false
    expect((await rateLimit("k-dev2", CFG)).success).toBe(true)
    expect(sentry.captureMessage).not.toHaveBeenCalled()
  })
})
