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
  approvedAt: new Date().toISOString(),
  profileRow: undefined as undefined | null | Record<string, unknown>,
  fkBlockers: [] as string[],
  revokeError: null as null | { message: string },
  restoreError: null as null | { message: string },
  auditError: false,
  unbanError: null as null | { message: string },
  calls: [] as string[],
  selects: [] as string[],
  ors: [] as string[],
  updates: [] as { table: string; values: Record<string, unknown> }[],
  audits: [] as Record<string, unknown>[],
  reqInserts: [] as Record<string, unknown>[],
  request: null as null | Record<string, unknown>,
  claim: "OK" as string,
  purge: "DELETED" as string,
  purgeError: null as null | { code?: string; message?: string },
  queue: [] as { id: string; bucket_id: string; prefix: string }[],
  storageObjects: {} as Record<string, string[]>,
  removed: [] as string[],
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
      state.calls.push(`update:${table}`)
      state.updates.push({ table, values })
      return q
    },
    insert: (row: Record<string, unknown>) => {
      if (table === "audit_logs") state.audits.push(row)
      if (table === "profile_deletion_requests") state.reqInserts.push(row)
      state.calls.push(`insert:${table}`)
      return { ...q, then: (r: any) => r({ error: table === "audit_logs" && state.auditError ? { code: "23514" } : null }), select: () => ({ single: async () => ({ data: { id: "req-1" }, error: null }) }) }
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
    single: async () => ({ data: { id: "x", is_verified: true, is_suspended: false }, error: null }),
    maybeSingle: async () => {
      if (table === "admin_roles") return { data: null, error: null }
      if (table === "profiles") {
        if (state.profileRow !== undefined) return { data: state.profileRow, error: null }
        return { data: state.profileStillThere ? { id: "x" } : null, error: null }
      }
      if (table === "profile_deletion_requests") return { data: state.request, error: null }
      return { data: null, error: null }
    },
    then: (resolve: any) => {
      if (isUpdate) return resolve({ data: [{ id: "req-1" }], error: null, count: 0 })
      if (table === "profile_storage_erasure_queue") return resolve({ data: state.queue, error: null })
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
    if (fn === "gwa_profile_purge_fk_blockers") return { data: state.fkBlockers, error: null }
    if (fn === "gwa_revoke_user_sessions") return { data: 1, error: state.revokeError }
    if (fn === "gwa_restore_profile") return { data: null, error: state.restoreError }
    if (fn === "gwa_claim_purge") return { data: state.claim, error: null }
    if (fn === "gwa_execute_claimed_purge") return { data: state.purgeError ? null : state.purge, error: state.purgeError }
    return { data: null, error: null }
  },
  storage: {
    from: (bucket: string) => ({
      list: async (folder: string) => {
        state.calls.push(`storage.list:${bucket}/${folder}`)
        const names = state.storageObjects[`${bucket}/${folder}`] || []
        return { data: names.map((n) => ({ name: n.replace(/\/$/, ""), id: n.endsWith("/") ? null : `id-${n}` })), error: null }
      },
      remove: async (paths: string[]) => {
        state.calls.push(`storage.remove:${bucket}`)
        state.removed.push(...paths.map((p) => `${bucket}/${p}`))
        return { data: [], error: null }
      },
    }),
  },
  auth: {
    admin: {
      updateUserById: async (_id: string, attrs: { ban_duration: string }) => {
        if (attrs.ban_duration === "none") {
          state.calls.push("auth.unban")
          return { error: state.unbanError }
        }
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
    requireAdminAction: async (action: any) =>
      perms.canPerformAdminAction(state.role as any, action) ? base() : { ...base(), isAdmin: false as const, error: "Accès refusé" },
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
  requiredActionForPath,
  canAccessAdminPath,
  type AdminRole,
} from "@/lib/auth/admin-permissions"
import { memberWriteStatus, assertMemberCanWrite } from "@/lib/auth/member-guard"
import {
  PROFILE_DELETION_RETENTION,
  accountingRetentionUntil,
  assertDistinctApprover,
  graceDaysFor,
  originForAdminRequest,
  AUDIT_SEVERITIES,
  DELETION_AUDIT_SEVERITY,
  APPROVAL_VALID_DAYS,
  MAX_PURGE_ATTEMPTS,
  deletionAuditSeverity,
  isApprovalExpired,
  canApproveProfileDeletion,
  canInitiateProfileDeletion,
  initiateDeletionBodySchema,
  buildDeletionRequestBody,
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
  state.claim = "OK"
  state.purge = "DELETED"
  state.purgeError = null
  state.queue = []
  state.storageObjects = {}
  state.removed = []
  state.profileStillThere = false
  state.approvedAt = new Date().toISOString()
  state.profileRow = undefined
  state.fkBlockers = []
  state.revokeError = null
  state.restoreError = null
  state.auditError = false
  state.unbanError = null
  state.calls = []
  state.reqInserts = []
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
    // Depuis le back-office la grâce est toujours de 30 j, même pour le motif « demande de l'utilisateur ».
    expect(originForAdminRequest()).toBe("gwa")
    expect(APPROVAL_VALID_DAYS).toBe(7)
  })

  it("audit_logs : seules les sévérités info | warning | critical de la prod sont écrites (QA P0)", () => {
    expect([...AUDIT_SEVERITIES]).toEqual(["info", "warning", "critical"])
    for (const [action, sev] of Object.entries(DELETION_AUDIT_SEVERITY)) {
      expect(AUDIT_SEVERITIES, action).toContain(sev)
    }
    expect(deletionAuditSeverity("action_inconnue")).toBe("warning")
    expect(deletionAuditSeverity("hard_delete_executed")).toBe("critical")
    const src = readFileSync(path.resolve(__dirname, "../lib/admin/profile-deletion-server.ts"), "utf8")
    expect(src).not.toMatch(/severity:\s*"high"/)
  })

  it("approbation valable 7 jours ; date illisible = expirée (fail-closed)", () => {
    const now = Date.parse("2026-12-20T00:00:00Z")
    expect(isApprovalExpired("2026-12-14T00:00:00Z", now)).toBe(false)
    expect(isApprovalExpired("2026-12-12T23:59:00Z", now)).toBe(true)
    expect(isApprovalExpired(null, now)).toBe(true)
    expect(isApprovalExpired("n'importe quoi", now)).toBe(true)
  })

  it("chemins réservés aux approbateurs : moderator, support, admin refusés ; super_admin et finance_admin acceptés", () => {
    for (const p of ["/admin/profile-deletions", "/api/admin/profile-deletion-requests"]) {
      expect(requiredActionForPath(p)).toBe("approve_hard_delete")
      expect(canAccessAdminPath("super_admin", p)).toBe(true)
      expect(canAccessAdminPath("finance_admin", p)).toBe(true)
      for (const r of ["moderator", "support", "admin"] as AdminRole[]) expect(canAccessAdminPath(r, p), `${r} ${p}`).toBe(false)
    }
    expect(canAccessAdminPath("moderator", "/admin/products")).toBe(true)
    expect(canAccessAdminPath("support", "/admin/users")).toBe(true)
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
    // Connexion réellement coupée : ban PUIS révocation des sessions.
    expect(state.calls.indexOf("auth.ban")).toBeLessThan(state.calls.indexOf("rpc:gwa_revoke_user_sessions"))
    expect(state.calls).not.toContain("auth.deleteUser")
    expect(state.audits[0]).toMatchObject({ severity: "critical" })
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

  it("révocation des sessions en échec → 502 réessayable SESSION_REVOKE_FAILED", async () => {
    state.flag = true
    state.revokeError = { message: "x" }
    const r = await call(soft)
    expect(r.status).toBe(502)
    expect(r.body).toMatchObject({ code: "SESSION_REVOKE_FAILED", retryable: true })
  })

  const trace = { request_channel: "email", request_received_at: "2026-12-01T10:00:00Z", identity_check_ref: "VERIF-001" }

  it("QA P2.9 : motif user_request sans canal, date ou référence → 400, aucune écriture", async () => {
    state.flag = true
    const r = await call({ action: "soft_delete", reason_code: "user_request" })
    expect(r.status).toBe(400)
    expect(r.body).toMatchObject({ code: "USER_REQUEST_TRACE_REQUIRED" })
    const r2 = await call({ action: "request_hard_delete", reason_code: "user_request", request_channel: "email" })
    expect(r2.status).toBe(400)
    expect(state.calls.filter((c: string) => c.startsWith("rpc:gwa_soft_delete_profile"))).toHaveLength(0)
  })

  it("QA P2.9 : motif user_request tracé → journal de la demande avec canal, date et référence", async () => {
    state.flag = true
    const r = await call({ action: "request_hard_delete", reason_code: "user_request", ...trace })
    expect(r.status).toBe(200)
    expect(state.reqInserts[0]).toMatchObject({ kind: "hard", reason_code: "user_request", ...trace })
  })

  it("page admin : corps user_request incomplet → non envoyé ; complet → canal, date ISO et référence", () => {
    expect(buildDeletionRequestBody("soft_delete", "user_request", { channel: "", receivedAt: "", ref: "" }).ok).toBe(false)
    expect(buildDeletionRequestBody("soft_delete", "user_request", { channel: "email", receivedAt: "2026-12-01T10:00", ref: "a b" }).ok).toBe(false)
    const okBody = buildDeletionRequestBody("request_hard_delete", "user_request", { channel: "support", receivedAt: "2026-12-01T10:00", ref: "VERIF-002" })
    expect(okBody.ok).toBe(true)
    if (okBody.ok) {
      expect(okBody.body).toMatchObject({ action: "request_hard_delete", reason_code: "user_request", request_channel: "support", identity_check_ref: "VERIF-002" })
      expect(initiateDeletionBodySchema.safeParse(okBody.body).success).toBe(true)
    }
    expect(buildDeletionRequestBody("soft_delete", "fake_profile", { channel: "", receivedAt: "", ref: "" })).toEqual({ ok: true, body: { action: "soft_delete", reason_code: "fake_profile" } })
  })

  it("motif user_request choisi par un administrateur → grâce 30 j (origine gwa), jamais 14 j", async () => {
    state.flag = true
    const r = await call({ action: "soft_delete", reason_code: "user_request", ...trace })
    expect(r.status).toBe(200)
    expect(state.audits[0]).toMatchObject({ metadata: { reason_code: "user_request", origin: "gwa" } })
  })

  it("mark_fake_profile : audit écrit AVANT ; audit impossible → 503, profil non modifié", async () => {
    state.flag = true
    const ok = await call({ action: "mark_fake_profile", reason_code: "fake_profile" })
    expect(ok.status).toBe(200)
    expect(state.calls.indexOf("insert:audit_logs")).toBeLessThan(state.calls.indexOf("update:profiles"))
    expect(state.audits[0]).toMatchObject({ action: "mark_fake_profile", severity: "warning" })
    state.updates = []
    state.auditError = true
    const ko = await call({ action: "mark_fake_profile", reason_code: "fake_profile" })
    expect(ko.status).toBe(503)
    expect(state.updates.some((u) => u.table === "profiles")).toBe(false)
  })

  it("restore_profile : audit avant, base puis levée du ban ; échec du ban → 502 réessayable", async () => {
    state.flag = true
    const ok = await call({ action: "restore_profile" })
    expect(ok.status).toBe(200)
    expect(state.calls.indexOf("insert:audit_logs")).toBeLessThan(state.calls.indexOf("rpc:gwa_restore_profile"))
    expect(state.calls.indexOf("rpc:gwa_restore_profile")).toBeLessThan(state.calls.indexOf("auth.unban"))
    state.calls = []
    state.unbanError = { message: "x" }
    const ko = await call({ action: "restore_profile" })
    expect(ko.status).toBe(502)
    expect(ko.body).toMatchObject({ code: "LOGIN_UNBAN_FAILED", retryable: true })
  })

  it("restore_profile : rôles sans droit refusés ; audit impossible → rien n'est fait", async () => {
    state.flag = true
    state.role = "admin"
    expect((await call({ action: "restore_profile" })).status).toBe(403)
    state.role = "support"
    state.auditError = true
    expect((await call({ action: "restore_profile" })).status).toBe(503)
    expect(state.calls).not.toContain("rpc:gwa_restore_profile")
    expect(state.calls).not.toContain("auth.unban")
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
    approved_at: state.approvedAt,
    attempt_count: 0,
  })
  const run = () => executeHardDelete(adminClient, adminClient.auth.admin, req(), state.userId)

  it("ordre : blocages → comptabilité → compte auth → contrôle profil → clôture ; aucune anonymisation ni réécriture", async () => {
    const r = await run()
    expect(r.ok).toBe(true)
    const order = state.calls.filter((c) => !c.startsWith("insert:audit"))
    expect(order).toEqual([
      "rpc:gwa_profile_deletion_blockers",
      "rpc:gwa_profile_has_accounting",
      "rpc:gwa_profile_purge_fk_blockers",
      "rpc:gwa_claim_purge",
      "rpc:gwa_execute_claimed_purge",
      "rpc:gwa_mark_deletion_executed",
    ])
    expect(state.audits.every((a) => AUDIT_SEVERITIES.includes(a.severity as never))).toBe(true)
    expect(state.calls.some((c) => /anonymize|update:orders|update:invoices|update:financial_ledger/.test(c))).toBe(false)
    expect(state.audits.at(-1)).toMatchObject({ action: "hard_delete_executed", target_id: "55555555-5555-4555-8555-555555555555" })
  })

  it("grâce non écoulée → 409, rien n'est supprimé, demande réessayable", async () => {
    state.graceUntil = new Date(Date.now() + 5 * 86400000).toISOString()
    const r = await run()
    expect(r).toMatchObject({ ok: false, status: 409, code: "GRACE_PERIOD_ACTIVE", retryable: true })
    expect(state.calls).not.toContain("auth.deleteUser")
    expect(state.updates.at(-1)?.values).toMatchObject({ last_error: "GRACE_PERIOD_ACTIVE" })
    expect(state.updates.some((u) => "attempt_count" in u.values)).toBe(false) // un refus n'est pas une tentative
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
    expect(state.updates.some((u) => "attempt_count" in u.values)).toBe(false)
  })

  it("données liées (FK NO ACTION) → 409 LINKED_DATA_PRESENT non réessayable, sans tentative ni appel Auth", async () => {
    state.fkBlockers = ["messages.sender_id", "conversations.participant_1"]
    const r = await run()
    expect(r).toMatchObject({ ok: false, status: 409, code: "LINKED_DATA_PRESENT", retryable: false })
    if (!r.ok) expect(r.error).toMatch(/messages\.sender_id/)
    expect(state.calls).not.toContain("auth.deleteUser")
    expect(state.updates.some((u) => "attempt_count" in u.values)).toBe(false)
    expect(state.updates.at(-1)?.values).toMatchObject({ last_error: "LINKED_DATA_PRESENT" })
    expect(state.audits.at(-1)).toMatchObject({ action: "hard_delete_refused", severity: "warning" })
  })

  it("approbation de plus de 7 jours → 409 APPROVAL_EXPIRED, nouvelle tâche d'approbation (réouverture SQL), rien n'est supprimé", async () => {
    state.approvedAt = new Date(Date.now() - 8 * 86400000).toISOString()
    const r = await run()
    expect(r).toMatchObject({ ok: false, status: 409, code: "APPROVAL_EXPIRED", retryable: false })
    expect(state.calls).toContain("rpc:gwa_process_approval_expirations")
    expect(state.updates.some((u) => u.values.status === "expired")).toBe(false)
    expect(state.calls.filter((c) => (c.startsWith("rpc:") && c !== "rpc:gwa_process_approval_expirations") || c === "auth.deleteUser")).toEqual([])
  })

  it("approbation sans date → expirée (fail-closed)", async () => {
    state.approvedAt = null as unknown as string
    expect(await run()).toMatchObject({ ok: false, code: "APPROVAL_EXPIRED" })
    expect(state.calls).not.toContain("auth.deleteUser")
  })

  it("plafond de tentatives techniques → 409 MAX_ATTEMPTS_REACHED, non réessayable", async () => {
    const r = await executeHardDelete(adminClient, adminClient.auth.admin, { ...req(), attempt_count: MAX_PURGE_ATTEMPTS }, state.userId)
    expect(r).toMatchObject({ ok: false, code: "MAX_ATTEMPTS_REACHED", retryable: false })
    expect(state.calls).not.toContain("auth.deleteUser")
  })

  it("échec Auth → 502 réessayable, journalisé, profil jamais supprimé avant le compte", async () => {
    state.purgeError = { code: "23503", message: "update or delete violates foreign key" }
    const r = await run()
    expect(r).toMatchObject({ ok: false, status: 502, code: "AUTH_DELETE_FAILED", retryable: true })
    expect(state.calls).not.toContain("delete:profiles")
    expect(state.updates.at(-1)?.values).toMatchObject({ attempt_count: 1, last_error: "AUTH_DELETE_FAILED" })
    expect(state.calls).not.toContain("rpc:gwa_mark_deletion_executed")
    expect(state.audits.some((a) => a.action === "hard_delete_failed")).toBe(true)
  })

  it("reprise : compte déjà supprimé (user_not_found) → clôture sans erreur", async () => {
    state.purge = "ALREADY_DELETED"
    const r = await executeHardDelete(adminClient, adminClient.auth.admin, { ...req(), attempt_count: 1 }, state.userId)
    expect(r.ok).toBe(true)
    expect(state.calls).toContain("rpc:gwa_mark_deletion_executed")
  })

  it("QA P1.1 (16/12) : restauration intercalée (demande cancelled) → réclamation sous verrou refusée, deleteUser jamais appelé", async () => {
    state.claim = "REQUEST_NOT_APPROVED"
    const r = await run()
    expect(r).toMatchObject({ ok: false, status: 409, code: "PURGE_STATE_CHANGED", retryable: false })
    expect(state.calls).toContain("rpc:gwa_claim_purge")
    expect(state.calls).not.toContain("auth.deleteUser")
    expect(state.calls).not.toContain("rpc:gwa_mark_deletion_executed")
  })

  it.each(["PURGE_BLOCKED", "PROFILE_RESTORED", "APPROVAL_EXPIRED"])("QA P1.1 : état %s à la réclamation → purge annulée", async (code) => {
    state.claim = code
    expect(await run()).toMatchObject({ ok: false, code: "PURGE_STATE_CHANGED" })
    expect(state.calls).not.toContain("auth.deleteUser")
  })

  it("QA P1.1 : changement d'état entre la réclamation et la suppression (restauration intercalée) → 409 PURGE_STATE_CHANGED, aucune clôture", async () => {
    state.purge = "REQUEST_NOT_APPROVED"
    const r = await run()
    expect(r).toMatchObject({ ok: false, status: 409, code: "PURGE_STATE_CHANGED" })
    expect(state.calls).not.toContain("rpc:gwa_mark_deletion_executed")
    expect(state.calls).not.toContain("delete:profiles")
  })

  it("QA @2102a9b P1-1 : échec de la suppression → réclamation libérée (gwa_release_purge_claim), 502 réessayable", async () => {
    state.purgeError = { code: "XX000", message: "boom" }
    const r = await run()
    expect(r).toMatchObject({ ok: false, status: 502, code: "AUTH_DELETE_FAILED", retryable: true })
    expect(state.calls).toContain("rpc:gwa_release_purge_claim")
  })

  it("QA P1.3 (16/12) : repli → RPC d'anonymisation puis suppression des fichiers marqués avec le client Storage", async () => {
    const T = "66666666-6666-4666-8666-666666666666"
    state.fkBlockers = ["messages.sender_id"]
    state.queue = [
      { id: "q1", bucket_id: "kyc-documents", prefix: `${T}/` },
      { id: "q2", bucket_id: "chat-media", prefix: `${T}/` },
      { id: "q3", bucket_id: "avatars", prefix: "/" },
    ]
    state.storageObjects = {
      [`kyc-documents/${T}`]: ["cni.jpg"],
      [`chat-media/${T}`]: ["conv1/"],
      [`chat-media/${T}/conv1`]: ["a.jpg", "b.ogg"],
    }
    const r = await executeHardDelete(adminClient, adminClient.auth.admin, { ...req(), target_user_id: T }, state.userId)
    expect(r).toMatchObject({ ok: false, code: "LINKED_DATA_PRESENT" })
    expect(state.calls.indexOf("rpc:gwa_anonymize_profile_fallback")).toBeLessThan(state.calls.indexOf("storage.remove:kyc-documents"))
    expect(state.removed.sort()).toEqual([`chat-media/${T}/conv1/a.jpg`, `chat-media/${T}/conv1/b.ogg`, `kyc-documents/${T}/cni.jpg`])
    const queueUpdates = state.updates.filter((u) => u.table === "profile_storage_erasure_queue").map((u) => u.values.status)
    expect(queueUpdates).toEqual(["done", "done", "failed"]) // préfixe invalide (racine) jamais supprimé
    expect(state.calls).not.toContain("storage.remove:avatars")
    expect(state.calls).not.toContain("auth.deleteUser")
  })

  it("QA @763432a P2 : purge dure → fichiers Storage de la file supprimés (même mécanisme que le repli)", async () => {
    state.queue = [
      { id: "q1", bucket_id: "kyc-documents", prefix: `${TARGET}/` },
      { id: "q2", bucket_id: "avatars", prefix: `${TARGET}/` },
    ]
    state.storageObjects = { [`kyc-documents/${TARGET}`]: ["cni.jpg"], [`avatars/${TARGET}`]: ["a.png"] }
    const r = await executeHardDelete(adminClient, adminClient.auth.admin, { ...req(), target_user_id: TARGET }, state.userId)
    expect(r.ok).toBe(true)
    expect(state.calls.indexOf("rpc:gwa_execute_claimed_purge")).toBeLessThan(state.calls.indexOf("storage.remove:kyc-documents"))
    expect(state.removed.sort()).toEqual([`avatars/${TARGET}/a.png`, `kyc-documents/${TARGET}/cni.jpg`])
    expect(state.updates.filter((u) => u.table === "profile_storage_erasure_queue").map((u) => u.values.status)).toEqual(["done", "done"])
  })

  it("QA @763432a P2 : purge déjà faite (ALREADY_DELETED) → file Storage reprise", async () => {
    state.purge = "ALREADY_DELETED"
    state.queue = [{ id: "q1", bucket_id: "avatars", prefix: `${TARGET}/` }]
    state.storageObjects = { [`avatars/${TARGET}`]: ["a.png"] }
    const r = await executeHardDelete(adminClient, adminClient.auth.admin, { ...req(), target_user_id: TARGET }, state.userId)
    expect(r.ok).toBe(true)
    expect(state.removed).toEqual([`avatars/${TARGET}/a.png`])
  })

  it("QA @763432a P2 : purge refusée (PURGE_STATE_CHANGED) → aucun fichier Storage touché", async () => {
    state.purge = "PURGE_STATE_CHANGED"
    state.queue = [{ id: "q1", bucket_id: "avatars", prefix: `${TARGET}/` }]
    state.storageObjects = { [`avatars/${TARGET}`]: ["a.png"] }
    const r = await executeHardDelete(adminClient, adminClient.auth.admin, { ...req(), target_user_id: TARGET }, state.userId)
    expect(r).toMatchObject({ ok: false, code: "PURGE_STATE_CHANGED" })
    expect(state.removed).toEqual([])
  })

  it("profil résiduel après suppression auth (sans cascade) → supprimé ensuite", async () => {
    state.profileStillThere = true
    const r = await run()
    expect(r.ok).toBe(true)
    expect(state.calls.indexOf("rpc:gwa_execute_claimed_purge")).toBeLessThan(state.calls.indexOf("delete:profiles"))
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
    expect(state.calls).toContain("rpc:gwa_execute_claimed_purge")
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

describe("approbations : audit avant décision, pas d'approbation pendant la grâce", () => {
  const ID = "44444444-4444-4444-8444-444444444444"
  const call = async (body: unknown) => {
    const { POST } = await import("@/app/api/admin/profile-deletion-requests/route")
    const res = await POST(new NextRequest("https://mygwa.org/api/admin/profile-deletion-requests", { method: "POST", body: JSON.stringify(body) }))
    if (!res) throw new Error("POST sans réponse")
    return { status: res.status, body: await res.json() }
  }
  const pending = (grace: string) => ({ id: ID, target_user_id: TARGET, kind: "hard", status: "pending", initiated_by: INITIATOR, approved_by: null, pseudo_id: "55555555-5555-4555-8555-555555555555", grace_until: grace, attempt_count: 0 })

  it("approbation pendant la grâce → 409 GRACE_PERIOD_ACTIVE : rien n'est pris, rien n'est journalisé ni supprimé", async () => {
    state.flag = true
    state.role = "finance_admin"
    state.request = pending(new Date(Date.now() + 5 * 86400000).toISOString())
    const r = await call({ action: "approve_hard_delete", requestId: ID })
    expect(r).toMatchObject({ status: 409, body: { code: "GRACE_PERIOD_ACTIVE", retryable: true } })
    expect(state.updates).toEqual([])
    expect(state.calls).not.toContain("auth.deleteUser")
  })

  it("refus : audit écrit AVANT la mise à jour ; audit impossible → 503 sans modification", async () => {
    state.flag = true
    state.role = "finance_admin"
    state.request = pending("2026-01-01T00:00:00.000Z")
    const ok = await call({ action: "reject_hard_delete", requestId: ID, reason_code: "other" })
    expect(ok.status).toBe(200)
    expect(state.calls.indexOf("insert:audit_logs")).toBeLessThan(state.calls.indexOf("update:profile_deletion_requests"))
    expect(state.audits[0]).toMatchObject({ action: "reject_hard_delete", severity: "warning" })
    state.updates = []
    state.auditError = true
    const ko = await call({ action: "reject_hard_delete", requestId: ID, reason_code: "other" })
    expect(ko.status).toBe(503)
    expect(state.updates).toEqual([])
  })

  it("approbation : audit impossible → 503, demande non prise", async () => {
    state.flag = true
    state.role = "finance_admin"
    state.request = pending("2026-01-01T00:00:00.000Z")
    state.auditError = true
    expect((await call({ action: "approve_hard_delete", requestId: ID })).status).toBe(503)
    expect(state.updates).toEqual([])
  })
})

describe("PATCH /api/admin/users/[id] — réactivation lève le ban", () => {
  const call = async (body: unknown) => {
    const { PATCH } = await import("@/app/api/admin/users/[id]/route")
    const res = await PATCH(new NextRequest(`https://mygwa.org/api/admin/users/${TARGET}`, { method: "PATCH", body: JSON.stringify(body) }), {
      params: Promise.resolve({ id: TARGET }),
    })
    return { status: res.status, body: await res.json() }
  }

  it("unsuspend d'un profil suspendu → base mise à jour PUIS ban levé", async () => {
    state.role = "super_admin"
    state.profileRow = { id: TARGET, is_verified: true, is_suspended: true, deleted_at: null }
    const r = await call({ action: "unsuspend" })
    expect(r.status).toBe(200)
    expect(state.calls).toContain("auth.unban")
    expect(state.calls).not.toContain("auth.ban")
  })

  it("unsuspend idempotent (déjà non suspendu) : le ban est quand même levé (état partiel)", async () => {
    state.role = "super_admin"
    state.profileRow = { id: TARGET, is_verified: true, is_suspended: false, deleted_at: null }
    const r = await call({ action: "unsuspend" })
    expect(r.body.idempotent).toBe(true)
    expect(state.calls).toContain("auth.unban")
  })

  it("échec de la levée du ban → 502 réessayable, pas de succès silencieux", async () => {
    state.role = "super_admin"
    state.profileRow = { id: TARGET, is_verified: true, is_suspended: true, deleted_at: null }
    state.unbanError = { message: "x" }
    const r = await call({ action: "unsuspend" })
    expect(r).toMatchObject({ status: 502, body: { code: "LOGIN_UNBAN_FAILED", retryable: true } })
  })

  it("profil supprimé logiquement : unsuspend refusé 409 PROFILE_SOFT_DELETED (passer par restore_profile)", async () => {
    state.role = "super_admin"
    state.profileRow = { id: TARGET, is_verified: true, is_suspended: true, deleted_at: "2026-12-01T00:00:00Z" }
    const r = await call({ action: "unsuspend" })
    expect(r).toMatchObject({ status: 409, body: { code: "PROFILE_SOFT_DELETED" } })
    expect(state.calls).not.toContain("auth.unban")
  })
})

describe("garde central des écritures membres", () => {
  const client = (row: Record<string, unknown> | null, error: { code: string } | null = null, fallbackRow: Record<string, unknown> | null = null) => {
    let n = 0
    const q: any = {
      select: () => q,
      eq: () => q,
      maybeSingle: async () => {
        n += 1
        if (n === 1) return { data: row, error }
        return { data: fallbackRow, error: null }
      },
    }
    return { from: () => q }
  }

  it("profil actif → autorisé ; supprimé → ACCOUNT_DELETED ; suspendu → ACCOUNT_SUSPENDED", async () => {
    expect(await memberWriteStatus("u", client({ is_suspended: false, deleted_at: null }))).toEqual({ blocked: false })
    expect(await memberWriteStatus("u", client({ is_suspended: true, deleted_at: "2026-12-01T00:00:00Z" }))).toEqual({ blocked: true, code: "ACCOUNT_DELETED" })
    expect(await memberWriteStatus("u", client({ is_suspended: true, deleted_at: null }))).toEqual({ blocked: true, code: "ACCOUNT_SUSPENDED" })
  })

  it("avant 093 (colonne absente) : repli sur is_suspended seul", async () => {
    const missing = { code: "42703" }
    expect(await memberWriteStatus("u", client(null, missing, { is_suspended: true }))).toEqual({ blocked: true, code: "ACCOUNT_SUSPENDED" })
    expect(await memberWriteStatus("u", client(null, missing, { is_suspended: false }))).toEqual({ blocked: false })
  })

  it("erreur inconnue → refus fail-closed 503, jamais une écriture sur statut inconnu", async () => {
    expect(await memberWriteStatus("u", client(null, { code: "XX000" }))).toEqual({ blocked: true, code: "ACCOUNT_STATUS_UNAVAILABLE" })
    const res = await assertMemberCanWrite("u", client(null, { code: "XX000" }))
    expect(res?.status).toBe(503)
    const del = await assertMemberCanWrite("u", client({ is_suspended: false, deleted_at: "2026-12-01T00:00:00Z" }))
    expect(del?.status).toBe(403)
    expect(del?.headers.get("cache-control")).toBe("private, no-store")
    expect(await assertMemberCanWrite("u", client({ is_suspended: false, deleted_at: null }))).toBeNull()
  })

  it("les routes membres qui écrivent appellent le garde (annonces, photos, retrait)", () => {
    const root = path.resolve(__dirname, "..")
    const routes: [string, number][] = [
      ["app/api/products/route.ts", 1],
      ["app/api/products/[id]/route.ts", 2],
      ["app/api/products/[id]/photos/route.ts", 1],
      ["app/api/wallet/withdraw/route.ts", 1],
    ]
    for (const [file, n] of routes) {
      const src = readFileSync(path.join(root, file), "utf8")
      expect((src.match(/assertMemberCanWrite\(user\.id\)/g) || []).length, file).toBe(n)
    }
    // Le retrait vérifie le statut AVANT tout calcul de solde.
    const w = readFileSync(path.join(root, "app/api/wallet/withdraw/route.ts"), "utf8")
    expect(w.indexOf("assertMemberCanWrite(user.id)")).toBeLessThan(w.indexOf("get_seller_eligible_proceeds"))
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
    const approvalsPage = await proxy(new NextRequest("https://mygwa.org/admin/profile-deletions"))
    expect(approvalsPage.status).toBe(200)
    vi.doUnmock("@supabase/ssr")
    vi.doUnmock("@/lib/supabase/middleware")
  })
})

describe("proxy — page des purges cachée aux rôles sans droit d'approbation", () => {
  it.each(["moderator", "support", "admin"])("%s : page → redirection /admin, API → 403", async (role) => {
    vi.resetModules()
    vi.doMock("@/lib/supabase/middleware", () => ({ updateSession: vi.fn(async () => NextResponse.next()) }))
    vi.doMock("@supabase/ssr", () => ({
      createServerClient: () => ({
        auth: { getUser: async () => ({ data: { user: { id: "u-x" } } }) },
        from: () => {
          const q: any = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: { id: "r", role } }) }
          return q
        },
      }),
    }))
    const { proxy } = await import("@/proxy")
    const page = await proxy(new NextRequest("https://mygwa.org/admin/profile-deletions"))
    expect(page.status).toBe(307)
    expect(page.headers.get("location")).toBe("https://mygwa.org/admin")
    const api = await proxy(new NextRequest("https://mygwa.org/api/admin/profile-deletion-requests"))
    expect(api.status).toBe(403)
    vi.doUnmock("@supabase/ssr")
    vi.doUnmock("@/lib/supabase/middleware")
  })
})
