import { describe, it, expect } from "vitest"
import { readFileSync } from "node:fs"
import { createHash } from "node:crypto"
import path from "node:path"

// Suivi #90 (QA @7c2bdf8, P2) : migration 097 — suppression admin directe d'un compte en attente de purge.
const root = path.resolve(__dirname, "..")
const read = (f: string) => readFileSync(path.join(root, f), "utf8")
const sha = (s: string) => createHash("sha256").update(s).digest("hex")

const sql = read("scripts/schema/097_profile_deletion_admin_direct.sql")
const rb = read("scripts/schema/097_profile_deletion_admin_direct.rollback.sql")
const verify = read("scripts/schema/tests/097_profile_deletion_admin_direct_verify.sql")
const pg = read("scripts/schema/tests/097_profile_deletion_admin_direct.pglite.mjs")
const sql093 = read("scripts/schema/093_profile_soft_delete.sql")

describe("097 — suppression admin directe d'un compte en attente de purge", () => {
  it("trigger AFTER DELETE sur auth.users, fonction DEFINER avec search_path fixé", () => {
    expect(sql).toMatch(/CREATE TRIGGER trg_profile_deletion_outside_purge\s+AFTER DELETE ON auth\.users/)
    expect(sql).toMatch(/FUNCTION public\.gwa_profile_deletion_on_auth_delete\(\)[\s\S]*?SECURITY DEFINER\s+SET search_path = public, pg_temp/)
    expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.gwa_profile_deletion_on_auth_delete\(\) FROM PUBLIC, anon, authenticated/)
  })

  it("demande approved → executed, cible effacée, 9 préfixes Storage en file, audit sans PII", () => {
    expect(sql).toMatch(/kind = 'hard' AND status IN \('approved', 'pending'\)/)
    expect(sql).toMatch(/SET status = 'cancelled'/)
    expect(sql).toMatch(/SET status = 'executed'/)
    expect(sql).toMatch(/target_user_id = NULL/)
    for (const b of ["kyc-documents", "avatars", "products", "posts", "community", "cooperatives", "chat-media", "documents", "orders"]) {
      expect(sql).toContain("'" + b + "'")
    }
    expect(sql).toContain("'AUTH_USER_DELETED_OUTSIDE_PURGE'")
    expect(sql).toMatch(/INSERT INTO public\.profile_deletion_events \(request_id, pseudo_id, event_code\)\s+VALUES \(r\.id, r\.pseudo_id, 'AUTH_USER_DELETED_OUTSIDE_PURGE'\)/)
  })

  it("la purge normale est distinguée par une table privée liée à txid_current() ; le reste de gwa_execute_claimed_purge est celui de 093", () => {
    expect(sql).not.toContain("gwa.purge_request', p_request")
    expect(sql).not.toContain("current_setting('gwa.purge_request'")
    expect(sql).toContain("INSERT INTO public.gwa_purge_in_progress (txid, request_id) VALUES (txid_current(), p_request)")
    expect(sql).toContain("DELETE FROM public.gwa_purge_in_progress WHERE txid = txid_current() AND request_id = p_request")
    expect(sql).toContain("WHERE m.txid = txid_current() AND m.request_id = r.id")
    expect(sql).toMatch(/REVOKE ALL ON TABLE public\.gwa_purge_in_progress FROM PUBLIC, anon, authenticated, service_role/)
    expect(sql).toMatch(/ALTER TABLE public\.gwa_purge_in_progress ENABLE ROW LEVEL SECURITY/)
    expect(rb).toContain("DROP TABLE IF EXISTS public.gwa_purge_in_progress;")
    const strip = (s: string) => {
      const i = s.indexOf("CREATE OR REPLACE FUNCTION public.gwa_execute_claimed_purge")
      const j = s.indexOf("\n$$;", i)
      return s.slice(i, j).split("\n").filter((l) => !/097|gwa_purge_in_progress|^\s*ON CONFLICT DO NOTHING;$/.test(l)).join("\n")
    }
    expect(strip(sql)).toBe(strip(sql093))
    expect(strip(rb)).toBe(strip(sql093))
  })

  it("sha256 consignés", () => {
    const list = read("scripts/schema/097_sha256.txt")
    for (const [f, s] of [
      ["scripts/schema/097_profile_deletion_admin_direct.sql", sql],
      ["scripts/schema/097_profile_deletion_admin_direct.rollback.sql", rb],
      ["scripts/schema/tests/097_profile_deletion_admin_direct_verify.sql", verify],
      ["scripts/schema/tests/097_profile_deletion_admin_direct.pglite.mjs", pg],
    ] as const) {
      expect(list).toContain(sha(s) + "  " + f)
    }
  })
})
