import { beforeEach, describe, expect, it, vi } from "vitest"
import { readFileSync, readdirSync, statSync } from "node:fs"
import path from "node:path"
import { NextRequest, NextResponse } from "next/server"

vi.mock("server-only", () => ({}))

// ─── état simulé (aucun appel réseau) ───────────────────────────────────────
const state = {
  role: "support" as string,
  userId: "11111111-1111-1111-1111-111111111111",
  flag: false,
  schema: true,
  table: true,
  hasAccounting: false,
  blockers: [] as string[],
  graceUntil: "2026-01-01T00:00:00.000Z" as string | null,
  banError: null as null | { message: string },
  deleteUserError: null as null | { message?: string; status?: number; code?: string },
  profileStillThere: false,
  calls: [] as string[],
  selects: [] as string[],
  ors: [] as string[],
  updates: [] as { table: string; values: Record<string, unknown> }[],
  audits: [] as Record<string, unknown>[],
  request: null as null | Record<string, unknown>,
}

function chain(table: string) {
  let isUpdate = false
  const q: any = {
    select: (cols?: string) => {
      state.selects.push(`${table}:${cols ?? ""}`)
      return q
    },
    eq: () => q,
    in: () => q,
    is: () => q,
    order: () => q,
    range: () => q,
    or: (expr: string) => {
      state.ors.push(expr)
      return q
    },
    update: (values: Record<string, unknown>) => {
      isUpdate = true
      state.updates.push({ table, values })
      return q
    },
    insert: (row: Record<string, unknown>) => {
      if (table === "audit_logs") state.audits.push(row)
      state.calls.push(`insert:${table}`)
      return { ...q, then: (r: any) => r({ error: null }) , select: () => ({ single: async () => ({ data: { id: "req-1" }, error: null }) }) }
    },
    delete: () => {
      state.calls.push(`delete:${table}`)
      return { eq: async () => ({ error: null }) }
    },
    limit: () => {
      const last = state.selects[state.selects.length - 1] || ""
      if (table === "profiles" && /deleted_at/.test(last) && !state.schema) {
        return Promise.resolve({ data: null, error: { code: "42703", message: "column profiles.deleted_at does not exist" } })
      }
      if (table === "profile_deletion_requests" && !state.table) {
        return Promise.resolve({ data: null, error: { code: "PGRST205", message: "Could not find the table" } })
      }
      return Promise.resolve({ data: [], error: null })
    },
    maybeSingle: async () => {
      if (table === "admin_roles") return { data: null, error: null }
      if (table === "profiles") return { data: state.profileStillThere ? { id: "x" } : null, error: null }
      if (table === "profile_deletion_requests") return { data: state.request, error: null }
      return { data: null, error: null }
    },
    then: (resolve: any) => {
      if (isUpdate) return resolve({ data: [{ id: "req-1" }], error: null, count: 0 })
      return resolve({ data: [{ id: "u1" }], error: null, count: 1 })
    },
  }
  return q
}

const adminClient = {
  from: (t: string) => chain(t),
  rpc: async (fn: string) => {
    state.calls.push(`rpc:${fn}`)
    if (fn === "gwa_profile_has_accounting") return { data: state.hasAccounting, error: null }
    if (fn === "gwa_profile_deletion_blockers") return { data: state.blockers, error: null }
    if (fn === "gwa_soft_delete_profile") return { data: "2027-01-08T00:00:00.000Z", error: null }
    if (fn === "gwa_profile_accounting_retention_until") return { data: "2034-12-31", error: null }
    return { data: null, error: null }
  },
  auth: {
    admin: {
      updateUserById: async () => {
        state.calls.push("auth.ban")
        return { error: state.banError }
      },
      deleteUser: async () => {
        state.calls.push("auth.deleteUser")
        return { error: state.deleteUserError }
      },
    },
  },
}

vi.mock("@/lib/feature-flags/server", () => ({ getFeatureFlag: async () => state.flag }))
vi.mock("@/lib/security/rate-limiter", () => ({
  checkRateLimit: async () => ({ success: true, remaining: 1, resetAt: 0, blocked: false }),
}))
vi.mock("@/lib/auth/require-admin", async () => {
  const perms = await import("@/lib/auth/admin-permissions")
  const base = () => ({
    user: { id: state.userId },
    supabase: {},
    admin: adminClient,
    role: { id: "r", role: state.role, is_active: true },
    error: null,
    isAdmin: true as const,
  })
  return {
    requireAdmin: async () => base(),
    requireAdminSection: async (section: any) =>
      perms.canAccessSection(state.role as any, section)
        ? base()
        : { ...base(), isAdmin: false as const, error: "Accès section refusé" },
  }
})

import {
  ADMIN_NAV,
  SUPER_ADMIN_ONLY_FLAGS,
  canAccessSection,
  canPerformAdminAction,
  canToggleFeatureFlag,
  proxyEnforcedSection,
  type AdminRole,
} from "@/lib/auth/admin-permissions"
import {
  PROFILE_DELETION_RETENTION,
  accountingRetentionUntil,
  assertDistinctApprover,
  graceDaysFor,
  originForReason,
  canApproveProfileDeletion,
  canInitiateProfileDeletion,
  initiateDeletionBodySchema,
} from "@/lib/admin/profile-deletion"
import {
  executeHardDelete,
  isMissingSchemaError,
  profileListColumns,
  resetProfileDeletionSchemaCache,
  type DeletionRequestRow,
} from "@/lib/admin/profile-deletion-server"
import { KNOWN_FEATURE_FLAGS } from "@/lib/feature-flags/core"

const ROLES: AdminRole[] = ["super_admin", "finance_admin", "admin", "moderator", "support"]
const TARGET = "22222222-2222-2222-2222-222222222222"
const INITIATOR = "33333333-3333-3333-3333-333333333333"

beforeEach(() => {
  state.role = "support"
  state.userId = "11111111-1111-1111-1111-111111111111"
  state.flag = false
  state.schema = true
  state.table = true
  state.hasAccounting = false
  state.blockers = []
  state.graceUntil = "2026-01-01T00:00:00.000Z"
  state.banError = null
  state.deleteUserError = null
  state.profileStillThere = false
  state.calls = []
  state.selects = []
  state.ors = []
  state.updates = []
  state.audits = []
  state.request = null
  resetProfileDeletionSchemaCache()
})

describe("matrice de rôles", () => {
  it("initiateur = super_admin | support ; approbateur = super_admin | finance_admin", () => {
    expect(ROLES.filter(canInitiateProfileDeletion)).toEqual(["super_admin", "support"])
    expect(ROLES.filter(canApproveProfileDeletion)).toEqual(["super_admin", "finance_admin"])
  })

  it("finance_admin n'a pas la section users (il approuve, il n'administre pas)", () => {
    expect(canAccessSection("finance_admin", "users")).toBe(false)
    expect(canAccessSection("support", "users")).toBe(true)
  })

  it("le proxy applique la section users aux pages et aux API", () => {
    expect(proxyEnforcedSection("/admin/users")).toBe("users")
    expect(proxyEnforcedSection("/admin/users/abc")).toBe("users")
    expect(proxyEnforcedSection("/api/admin/users")).toBe("users")
    expect(proxyEnforcedSection(`/api/admin/users/${TARGET}/deletion`)).toBe("users")
    expect(proxyEnforcedSection("/api/admin/usersx")).toBeNull()
    expect(proxyEnforcedSection("/api/admin/profile-deletion-requests")).toBeNull()
    expect(proxyEnforcedSection("/admin/finances")).toBeNull()
    expect(ADMIN_NAV.some((n) => n.href === "/admin/users")).toBe(true)
  })

  it("drapeau profile_deletion : connu du back-office, réservé au super_admin", () => {
    expect(KNOWN_FEATURE_FLAGS).toContain("profile_deletion")
    expect(SUPER_ADMIN_ONLY_FLAGS).toContain("profile_deletion")
    expect(canToggleFeatureFlag("super_admin", "profile_deletion")).toBe(true)
    expect(canToggleFeatureFlag("admin", "profile_deletion")).toBe(false)
  })

  it("une seule définition de canInitiateProfileDeletion / canApproveProfileDeletion", () => {
    const root = path.resolve(__dirname, "..")
    const hits: string[] = []
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (["node_modules", ".next", ".git", "tests", "e2e"].includes(name)) continue
        const full = path.join(dir, name)
        if (statSync(full).isDirectory()) walk(full)
        else if (/\.(ts|tsx)$/.test(name)) {
          const src = readFileSync(full, "utf8")
          for (const fn of ["canInitiateProfileDeletion", "canApproveProfileDeletion"]) {
            if (new RegExp(`function ${fn}\\b`).test(src)) hits.push(`${fn}@${path.relative(root, full)}`)
          }
        }
      }
    }
    walk(path.join(root, "lib"))
    walk(path.join(root, "app"))
    expect(hits.sort()).toEqual([
      "canApproveProfileDeletion@lib/admin/profile-deletion.ts",
      "canInitiateProfileDeletion@lib/admin/profile-deletion.ts",
    ])
  })

  it("auto-approbation refusée ; motif = code neutre (aucun texte libre)", () => {
    expect(assertDistinctApprover(INITIATOR, INITIATOR)).toMatch(/distinct/)
    expect(assertDistinctApprover(INITIATOR, TARGET)).toBeNull()
    expect(initiateDeletionBodySchema.safeParse({ action: "soft_delete", reason_code: "Jean Dupont, 0700000000" }).success).toBe(false)
    expect(initiateDeletionBodySchema.safeParse({ action: "soft_delete", reason: "Faux profil signalé deux fois" }).success).toBe(false)
    expect(initiateDeletionBodySchema.safeParse({ action: "soft_delete", reason_code: "fake_profile" }).success).toBe(true)
    expect(initiateDeletionBodySchema.safeParse({ action: "place_hold", hold_type: "artci" }).success).toBe(true)
  })

  it("durées de conservation (avis Juridique du 09/12/2026, à valider expert-comptable/avocat)", () => {
    expect(PROFILE_DELETION_RETENTION.accountingRecordsYears).toBe(10)
    expect(PROFILE_DELETION_RETENTION.deletionAuditTrailYears).toBe(5)
    expect(PROFILE_DELETION_RETENTION.graceDaysGwa).toBe(30)
    expect(PROFILE_DELETION_RETENTION.graceDaysUser).toBe(14)
    expect(PROFILE_DELETION_RETENTION.status).toBe("à valider expert-comptable/avocat")
    expect(PROFILE_DELETION_RETENTION.piiHandlingDuringGrace).toBe("none")
    // Échéance = 31/12 de (année + 10), calculée, pas en jours.
    expect(accountingRetentionUntil("2026-03-05T10:00:00Z")).toBe("2036-12-31")
    expect(accountingRetentionUntil("2024-12-31T23:59:59Z")).toBe("2034-12-31")
    expect(graceDaysFor("gwa")).toBe(30)
    expect(graceDaysFor("user")).toBe(14)
    expect(originForReason("user_request")).toBe("user")
    expect(originForReason("fake_profile")).toBe("gwa")
  })

  it("gels manuels : super_admin seulement ; finance_admin approuve sans administrer", () => {
    expect(canPerformAdminAction("super_admin", "manage_deletion_hold")).toBe(true)
    for (const r of ["support", "admin", "finance_admin"] as AdminRole[]) expect(canPerformAdminAction(r, "manage_deletion_hold")).toBe(false)
  })
})

describe("détection du schéma 093", () => {
  it("reconnaît colonne / table / fonction absentes", () => {
    expect(isMissingSchemaError({ code: "42703", message: "column profiles.deleted_at does not exist" })).toBe(true)
    expect(isMissingSchemaError({ code: "PGRST205", message: "Could not find the table" })).toBe(true)
    expect(isMissingSchemaError({ code: "PGRST202", message: "Could not find the function" })).toBe(true)
    expect(isMissingSchemaError({ code: "23505", message: "duplicate key" })).toBe(false)
    expect(isMissingSchemaError(null)).toBe(false)
  })

  it("colonnes de liste sans 093 : pas de deleted_at", () => {
    expect(profileListColumns(false)).not.toMatch(/deleted_at|moderation_flag|deletion_reason/)
    expect(profileListColumns(true)).toMatch(/deleted_at, moderation_flag, deletion_reason/)
  })
})

describe("GET /api/admin/users sans deleted_at (093 non appliquée)", () => {
  it("répond 200, ne lit ni ne filtre deleted_at, suppression désactivée", async () => {
    state.schema = false
    state.flag = true
    state.role = "super_admin"
    const { GET } = await import("@/app/api/admin/users/route")
    const res = await GET(new NextRequest("https://mygwa.org/api/admin/users?status=fake"))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.profileDeletion).toEqual({ enabled: false, schema: false })
    const listSelects = state.selects.filter((s) => s.startsWith("profiles:") && /full_name/.test(s))
    expect(listSelects.length).toBeGreaterThan(0)
    for (const s of listSelects) expect(s).not.toMatch(/deleted_at/)
    expect(state.ors.join(" ")).not.toMatch(/deleted_at|moderation_flag/)
  })

  it("avec 093 : colonnes lues et filtre « faux profils » actif", async () => {
    state.schema = true
    const { GET } = await import("@/app/api/admin/users/route")
    const res = await GET(new NextRequest("https://mygwa.org/api/admin/users?status=fake"))
    expect(res.status).toBe(200)
    expect(state.selects.some((s) => s.startsWith("profiles:") && /full_name.*deleted_at/.test(s))).toBe(true)
    expect(state.ors).toContain("moderation_flag.eq.fake_profile,deleted_at.not.is.null")
  })
})

describe("POST /api/admin/users/[id]/deletion — inerte derrière le drapeau", () => {
  const call = async (body: unknown) => {
    const { POST } = await import("@/app/api/admin/users/[id]/deletion/route")
    const res = await POST(
      new NextRequest(`https://mygwa.org/api/admin/users/${TARGET}/deletion`, { method: "POST", body: JSON.stringify(body) }),
      { params: Promise.resolve({ id: TARGET }) },
    )
    return { status: res.status, body: await res.json(), cache: res.headers.get("cache-control") }
  }
  const soft = { action: "soft_delete", reason_code: "fake_profile" }

  it("drapeau éteint → 503 PROFILE_DELETION_DISABLED, aucune écriture", async () => {
    const r = await call(soft)
    expect(r.status).toBe(503)
    expect(r.body.code).toBe("PROFILE_DELETION_DISABLED")
    expect(r.cache).toBe("private, no-store")
    expect(state.calls).toEqual([])
  })

  it("drapeau allumé mais 093 absente → 503 PROFILE_DELETION_SCHEMA_MISSING", async () => {
    state.flag = true
    state.schema = false
    const r = await call(soft)
    expect(r.status).toBe(503)
    expect(r.body.code).toBe("PROFILE_DELETION_SCHEMA_MISSING")
    expect(state.calls).toEqual([])
  })

  it("finance_admin → 403 (pas de section users), même drapeau allumé", async () => {
    state.flag = true
    state.role = "finance_admin"
    const r = await call(soft)
    expect(r.status).toBe(403)
    expect(state.calls).toEqual([])
  })

  it("admin (sans droit d'initier) → 403", async () => {
    state.flag = true
    state.role = "admin"
    expect((await call(soft)).status).toBe(403)
  })

  it("support + drapeau + 093 → soft delete journalisé avant l'action", async () => {
    state.flag = true
    const r = await call(soft)
    expect(r.status).toBe(200)
    expect(state.calls.indexOf("insert:audit_logs")).toBeLessThan(state.calls.indexOf("rpc:gwa_soft_delete_profile"))
    expect(state.calls).toContain("auth.ban")
    expect(state.calls).not.toContain("auth.deleteUser")
    expect(JSON.stringify(state.audits)).not.toMatch(/@|\+225/)
    expect(r.body.grace_until).toBe("2027-01-08T00:00:00.000Z")
  })

  it("connexion non bloquée (ban en échec) → 502 réessayable, pas de succès silencieux", async () => {
    state.flag = true
    state.banError = { message: "x" }
    const r = await call(soft)
    expect(r.status).toBe(502)
    expect(r.body).toMatchObject({ code: "LOGIN_BAN_FAILED", retryable: true })
  })

  it("gel manuel : super_admin seulement, journalisé ; support → 403", async () => {
    state.flag = true
    expect((await call({ action: "place_hold", hold_type: "artci" })).status).toBe(403)
    state.role = "super_admin"
    const ok = await call({ action: "place_hold", hold_type: "artci" })
    expect(ok.status).toBe(200)
    expect(state.calls).toContain("insert:profile_deletion_holds")
    expect(state.audits.at(-1)).toMatchObject({ action: "place_hold" })
  })

  it("demande de purge : profil retiré tout de suite, grâce renvoyée, écritures signalées sans bloquer la demande", async () => {
    state.flag = true
    state.hasAccounting = true
    const r = await call({ action: "request_hard_delete", reason_code: "fake_profile" })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ ok: true, accounting_present: true, grace_until: "2027-01-08T00:00:00.000Z" })
    expect(state.calls).toContain("rpc:gwa_soft_delete_profile")
    expect(state.calls).not.toContain("auth.deleteUser")
  })
})

describe("purge : grâce, gels, écritures, ordre sûr et reprise", () => {
  const req = (): DeletionRequestRow => ({
    id: "req-1",
    pseudo_id: "55555555-5555-4555-8555-555555555555",
    grace_until: state.graceUntil,
    target_user_id: TARGET,
    kind: "hard",
    status: "approved",
    initiated_by: INITIATOR,
    approved_by: state.userId,
    attempt_count: 0,
  })
  const run = () => executeHardDelete(adminClient, adminClient.auth.admin, req(), state.userId)

  it("ordre : blocages → comptabilité → compte auth → contrôle profil → clôture ; aucune anonymisation ni réécriture", async () => {
    const r = await run()
    expect(r.ok).toBe(true)
    const order = state.calls.filter((c) => !c.startsWith("insert:audit"))
    expect(order).toEqual(["rpc:gwa_profile_deletion_blockers", "rpc:gwa_profile_has_accounting", "auth.deleteUser", "rpc:gwa_mark_deletion_executed"])
    expect(state.calls.some((c) => /anonymize|update:orders|update:invoices|update:financial_ledger/.test(c))).toBe(false)
    expect(state.audits.at(-1)).toMatchObject({ action: "hard_delete_executed", target_id: "55555555-5555-4555-8555-555555555555" })
  })

  it("grâce non écoulée → 409, rien n'est supprimé, demande réessayable", async () => {
    state.graceUntil = new Date(Date.now() + 5 * 86400000).toISOString()
    const r = await run()
    expect(r).toMatchObject({ ok: false, status: 409, code: "GRACE_PERIOD_ACTIVE", retryable: true })
    expect(state.calls).not.toContain("auth.deleteUser")
    expect(state.updates.at(-1)?.values).toMatchObject({ last_error: "GRACE_PERIOD_ACTIVE" })
    expect(state.updates.some((u) => u.values.status === "cancelled" || u.values.status === "executed")).toBe(false)
  })

  it("date de grâce absente → traitée comme non écoulée (fail-closed)", async () => {
    state.graceUntil = null
    expect(await run()).toMatchObject({ ok: false, code: "GRACE_PERIOD_ACTIVE" })
    expect(state.calls).not.toContain("auth.deleteUser")
  })

  it.each(["OPEN_DISPUTE", "ORDER_IN_PROGRESS", "ESCROW_OR_PAYOUT_PENDING", "MANUAL_HOLD"])("blocage %s → purge refusée, réessayable, aucun effacement", async (b) => {
    state.blockers = [b]
    const r = await run()
    expect(r).toMatchObject({ ok: false, status: 409, code: "PURGE_BLOCKED", retryable: true })
    expect(state.calls).not.toContain("auth.deleteUser")
    expect(state.calls).not.toContain("delete:profiles")
  })

  it("profil avec écritures → refusé (jamais réécrit), réessayable, échéance de conservation indiquée", async () => {
    state.hasAccounting = true
    const r = await run()
    expect(r).toMatchObject({ ok: false, status: 409, code: "ACCOUNTING_PRESENT_NO_PSEUDONYMIZATION", retryable: true })
    if (!r.ok) expect(r.error).toMatch(/2034-12-31/)
    expect(state.calls).not.toContain("auth.deleteUser")
    expect(state.updates.some((u) => u.values.status === "cancelled")).toBe(false)
    expect(state.updates.at(-1)?.values).toMatchObject({ last_error: "ACCOUNTING_PRESENT_NO_PSEUDONYMIZATION" })
  })

  it("échec Auth → 502 réessayable, journalisé, profil jamais supprimé avant le compte", async () => {
    state.deleteUserError = { message: "Database error deleting user", status: 500 }
    const r = await run()
    expect(r).toMatchObject({ ok: false, status: 502, code: "AUTH_DELETE_FAILED", retryable: true })
    expect(state.calls).not.toContain("delete:profiles")
    expect(state.updates.at(-1)?.values).toMatchObject({ attempt_count: 1, last_error: "AUTH_DELETE_FAILED" })
    expect(state.calls).not.toContain("rpc:gwa_mark_deletion_executed")
    expect(state.audits.some((a) => a.action === "hard_delete_failed")).toBe(true)
  })

  it("reprise : compte déjà supprimé (user_not_found) → clôture sans erreur", async () => {
    state.deleteUserError = { message: "User not found", status: 404 }
    const r = await executeHardDelete(adminClient, adminClient.auth.admin, { ...req(), attempt_count: 1 }, state.userId)
    expect(r.ok).toBe(true)
    expect(state.calls).toContain("rpc:gwa_mark_deletion_executed")
  })

  it("profil résiduel après suppression auth (sans cascade) → supprimé ensuite", async () => {
    state.profileStillThere = true
    const r = await run()
    expect(r.ok).toBe(true)
    expect(state.calls.indexOf("auth.deleteUser")).toBeLessThan(state.calls.indexOf("delete:profiles"))
  })
})

describe("POST /api/admin/profile-deletion-requests", () => {
  const call = async (body: unknown) => {
    const { POST } = await import("@/app/api/admin/profile-deletion-requests/route")
    const res = await POST(new NextRequest("https://mygwa.org/api/admin/profile-deletion-requests", { method: "POST", body: JSON.stringify(body) }))
    if (!res) throw new Error("POST sans réponse")
    return { status: res.status, body: await res.json() }
  }

  it("finance_admin approuve hors section users ; l'initiateur ne peut pas s'auto-approuver", async () => {
    state.flag = true
    state.role = "finance_admin"
    state.request = { id: "44444444-4444-4444-8444-444444444444", target_user_id: TARGET, kind: "hard", status: "pending", initiated_by: state.userId, approved_by: null, pseudo_id: "55555555-5555-4555-8555-555555555555", grace_until: "2026-01-01T00:00:00.000Z", attempt_count: 0 }
    const self = await call({ action: "approve_hard_delete", requestId: "44444444-4444-4444-8444-444444444444" })
    expect(self.status).toBe(403)
    state.request.initiated_by = INITIATOR
    const ok = await call({ action: "approve_hard_delete", requestId: "44444444-4444-4444-8444-444444444444" })
    expect(ok.status).toBe(200)
    expect(state.calls).toContain("auth.deleteUser")
  })

  it("support ne peut pas approuver ; drapeau éteint → 503", async () => {
    state.flag = true
    state.role = "support"
    expect((await call({ action: "approve_hard_delete", requestId: "44444444-4444-4444-8444-444444444444" })).status).toBe(403)
    state.flag = false
    state.role = "super_admin"
    const off = await call({ action: "approve_hard_delete", requestId: "44444444-4444-4444-8444-444444444444" })
    expect(off.status).toBe(503)
    expect(off.body.code).toBe("PROFILE_DELETION_DISABLED")
  })
})

describe("proxy — section users", () => {
  it("finance_admin : /api/admin/users → 403, /admin/users → redirection /admin", async () => {
    vi.resetModules()
    vi.doMock("@/lib/supabase/middleware", () => ({ updateSession: vi.fn(async () => NextResponse.next()) }))
    vi.doMock("@supabase/ssr", () => ({
      createServerClient: () => ({
        auth: { getUser: async () => ({ data: { user: { id: "u-fin" } } }) },
        from: () => {
          const q: any = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: { id: "r", role: "finance_admin" } }) }
          return q
        },
      }),
    }))
    const { proxy } = await import("@/proxy")
    const api = await proxy(new NextRequest("https://mygwa.org/api/admin/users"))
    expect(api.status).toBe(403)
    expect(api.headers.get("cache-control")).toBe("private, no-store")
    const page = await proxy(new NextRequest("https://mygwa.org/admin/users"))
    expect(page.status).toBe(307)
    expect(page.headers.get("location")).toBe("https://mygwa.org/admin")
    const finances = await proxy(new NextRequest("https://mygwa.org/admin/finances"))
    expect(finances.status).toBe(200)
    const approvals = await proxy(new NextRequest("https://mygwa.org/api/admin/profile-deletion-requests"))
    expect(approvals.status).toBe(200)
    vi.doUnmock("@supabase/ssr")
    vi.doUnmock("@/lib/supabase/middleware")
  })
})
