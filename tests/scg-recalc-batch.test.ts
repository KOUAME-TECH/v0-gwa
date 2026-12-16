import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
import { buildRecalcPlan, exclusionReasons, wouldExcludeActive, type RecalcProfile } from "@/lib/scg/recalc-batch"
import type { SCGResult } from "@/lib/scg/engine"

vi.mock("server-only", () => ({}))

const now = Date.parse("2026-12-16T12:00:00Z")
const P = (o: Partial<RecalcProfile> = {}): RecalcProfile => ({
  id: "aaaaaaaa-0000-4000-8000-000000000001", user_type: "producteur", is_suspended: false, seller_orders: 1,
  scg_score: 600, scg_badge: "confirme", scg_bancable: true, latest: null, ...o,
})
const R = (score: number, badge: string, bancable: boolean) => ({ score_total: score, badge, bancable } as SCGResult)

describe("D2 — logique pure", () => {
  it("exclusions : cooldown, suspendu, acheteur sans vente", () => {
    expect(exclusionReasons(P({ latest: { model_version: "5c-v1", created_at: new Date(now - 3600e3).toISOString() } }), now)).toEqual(["cooldown"])
    expect(exclusionReasons(P({ is_suspended: true }), now)).toEqual(["suspended"])
    expect(exclusionReasons(P({ user_type: "acheteur", seller_orders: 0 }), now)).toEqual(["buyer_without_sale"])
    expect(exclusionReasons(P(), now)).toEqual([])
  })
  it("critère d'éviction", () => {
    expect(wouldExcludeActive({ bancable: true, badge: "confirme" }, { bancable: false, badge: "actif" })).toBe(true)
    expect(wouldExcludeActive({ bancable: false, badge: "actif" }, { bancable: false, badge: "insuffisant" })).toBe(true)
    expect(wouldExcludeActive({ bancable: false, badge: "debut" }, { bancable: false, badge: "insuffisant" })).toBe(false)
    expect(wouldExcludeActive({ bancable: true, badge: "confirme" }, { bancable: true, badge: "confirme" })).toBe(false)
  })
  it("plan : diff sans PII, blocage global", () => {
    const ok = buildRecalcPlan([{ profile: P(), result: R(650, "confirme", true) }], now)
    expect(ok.canApply).toBe(true)
    expect(ok.rows[0]).toMatchObject({ ref: "aaaaaaaa", delta: 50 })
    expect(JSON.stringify(ok)).not.toContain("0000-4000")
    const ko = buildRecalcPlan([{ profile: P(), result: R(450, "actif", false) }, { profile: P({ is_suspended: true }), result: null }], now)
    expect(ko.canApply).toBe(false)
    expect(ko.summary).toMatchObject({ total: 2, computed: 1, excluded: 1, blocking: 1 })
  })
})

const state = { gate: null as any, flag: true, inserts: [] as unknown[], persisted: 0, result: R(650, "confirme", true) }
vi.mock("@/lib/auth/require-admin", () => ({ requireSuperAdmin: async () => state.gate }))
vi.mock("@/lib/feature-flags/server", () => ({ getFeatureFlag: async () => state.flag }))
vi.mock("@/lib/security/rate-limiter", () => ({ checkRateLimit: async () => ({ success: true }) }))
vi.mock("@/lib/scg/aggregate", () => ({ aggregateProducerData: async (id: string) => ({ user_id: id }) }))
vi.mock("@/lib/scg/engine", () => ({ calculateSCG: () => state.result }))
vi.mock("@/lib/scg/persist", () => ({ persistScgResult: async () => { state.persisted++ } }))

function q(rows: unknown[]): any {
  const c: any = { select: () => c, order: () => c, limit: () => c, in: () => c, then: (r: (v: unknown) => unknown) => r({ data: rows, error: null }) }
  return c
}
const admin = {
  from: (t: string) => {
    if (t === "audit_logs") return { insert: async (row: unknown) => { state.inserts.push(row); return { error: null } } }
    if (t === "profiles") return q([{ id: "aaaaaaaa-0000-4000-8000-000000000001", user_type: "producteur", is_suspended: false, scg_score: 600, scg_badge: "confirme", scg_bancable: true }])
    return q([])
  },
}
const req = (body: unknown) => new NextRequest("http://localhost/api/admin/scg/recalculate", { method: "POST", body: JSON.stringify(body), headers: { origin: "http://localhost", host: "localhost", "content-type": "application/json" } })

describe("D2 — route", () => {
  beforeEach(() => {
    state.gate = { isAdmin: true, user: { id: "u1" }, admin, role: { role: "super_admin" }, error: null }
    state.flag = true; state.inserts = []; state.persisted = 0; state.result = R(650, "confirme", true)
  })
  it("non super_admin → 403", async () => {
    state.gate = { isAdmin: false, user: { id: "u1" }, error: "Super administrateur requis" }
    const { POST } = await import("@/app/api/admin/scg/recalculate/route")
    expect((await POST(req({}))).status).toBe(403)
  })
  it("drapeau éteint → 404", async () => {
    state.flag = false
    const { POST } = await import("@/app/api/admin/scg/recalculate/route")
    expect((await POST(req({}))).status).toBe(404)
  })
  it("dry-run par défaut : aucune écriture", async () => {
    const { POST } = await import("@/app/api/admin/scg/recalculate/route")
    const res = await POST(req({}))
    expect(res.status).toBe(200)
    expect((await res.json()).mode).toBe("dry_run")
    expect(state.persisted).toBe(0)
    expect(state.inserts).toHaveLength(0)
  })
  it("apply sans confirmation → 400 ; producteur écarté → 409 sans écriture ; sinon audit puis écriture", async () => {
    const { POST } = await import("@/app/api/admin/scg/recalculate/route")
    expect((await POST(req({ mode: "apply" }))).status).toBe(400)
    state.result = R(450, "actif", false)
    expect((await POST(req({ mode: "apply", confirm: "RECALCULER", reason: "recalcul test D2" }))).status).toBe(409)
    expect(state.persisted).toBe(0)
    state.result = R(650, "confirme", true)
    const ok = await POST(req({ mode: "apply", confirm: "RECALCULER", reason: "recalcul test D2" }))
    expect(ok.status).toBe(200)
    expect(state.inserts).toHaveLength(1)
    expect(state.persisted).toBe(1)
  })
})
