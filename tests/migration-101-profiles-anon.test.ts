import { describe, it, expect } from "vitest"
import { readFileSync, readdirSync } from "node:fs"
import { createHash } from "node:crypto"
import path from "node:path"

// Incident prod 16/12/2026 : 093 profiles_hide_deleted_select appelait is_super_admin(), non exécutable par
// anon ni authenticated → lecture de profiles impossible, /api/health 503. Correctif : migration 101.
const root = path.resolve(__dirname, "..")
const read = (f: string) => readFileSync(path.join(root, f), "utf8")
const sha = (s: string) => createHash("sha256").update(s).digest("hex")
const stripComments = (s: string) => s.replace(/--[^\n]*/g, "")

const sql = read("scripts/schema/101_fix_profiles_anon_is_super_admin.sql")
const rb = read("scripts/schema/101_fix_profiles_anon_is_super_admin.rollback.sql")
const verify = read("scripts/schema/tests/101_fix_profiles_anon_is_super_admin_verify.sql")
const sql093 = read("scripts/schema/093_profile_soft_delete.sql")

const policyBodies = (s: string) =>
  [...stripComments(s).matchAll(/CREATE POLICY\s+(\w+)\s+ON\s+([\w."]+)([\s\S]*?);/gi)].map((m) => ({
    name: m[1],
    table: m[2],
    body: m[3],
  }))

describe("101 — lecture de profiles par anon après 093", () => {
  it("réécrit profiles_hide_deleted_select via la fonction SECURITY DEFINER de 093, sans appel direct à is_super_admin", () => {
    const p = policyBodies(sql)
    expect(p).toHaveLength(1)
    expect(p[0].name).toBe("profiles_hide_deleted_select")
    expect(p[0].body).toMatch(/AS RESTRICTIVE FOR SELECT TO anon, authenticated/)
    expect(p[0].body).toMatch(/USING \(public\.gwa_deleted_profile_visible_to_reader\(id\)\)/)
    expect(p[0].body).not.toMatch(/is_super_admin/)
  })

  it("093 définit bien gwa_deleted_profile_visible_to_reader comme la condition d'origine, SECURITY DEFINER, exécutable par anon", () => {
    expect(sql093).toMatch(
      /FUNCTION public\.gwa_deleted_profile_visible_to_reader\(p_user uuid\)[\s\S]*?SECURITY DEFINER\s+SET search_path = public, pg_temp[\s\S]*?NOT public\.gwa_profile_is_deleted\(p_user\)\s+OR p_user = \(SELECT auth\.uid\(\)\)\s+OR COALESCE\(public\.is_super_admin\(\(SELECT auth\.uid\(\)\)\), false\)/,
    )
    expect(sql093).toMatch(/GRANT EXECUTE ON FUNCTION public\.gwa_deleted_profile_visible_to_reader\(uuid\) TO anon, authenticated, service_role/)
    expect(sql093).toMatch(
      /profiles_hide_deleted_select ON public\.profiles\s+AS RESTRICTIVE FOR SELECT TO anon, authenticated\s+USING \(deleted_at IS NULL OR id = \(SELECT auth\.uid\(\)\) OR COALESCE\(public\.is_super_admin\(\(SELECT auth\.uid\(\)\)\), false\)\)/,
    )
  })

  it("n'accorde aucun droit sur is_super_admin et ne touche ni aux données ni au wallet", () => {
    const code = stripComments(sql)
    expect(code).not.toMatch(/\bGRANT\b/i)
    expect(code).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE)\b\s+(INTO|FROM|ON)?\s*public\./i)
    expect(code).not.toMatch(/wallet/i)
    expect(code).not.toMatch(/DROP FUNCTION|CREATE (OR REPLACE )?FUNCTION/i)
  })

  it("le rollback restaure exactement la policy de 093", () => {
    const p = policyBodies(rb)
    expect(p).toHaveLength(1)
    expect(p[0].body.replace(/\s+/g, " ")).toContain(
      "AS RESTRICTIVE FOR SELECT TO anon, authenticated USING (deleted_at IS NULL OR id = (SELECT auth.uid()) OR COALESCE(public.is_super_admin((SELECT auth.uid())), false))",
    )
  })

  it("le verify est en lecture seule", () => {
    const code = stripComments(verify)
    expect(code).not.toMatch(/\b(INSERT|UPDATE|DELETE|ALTER|CREATE|DROP|GRANT|REVOKE|TRUNCATE|SET ROLE)\b/i)
  })

  it("sha256 enregistrés conformes", () => {
    const lines = read("scripts/schema/101_sha256.txt").trim().split("\n")
    const files: Record<string, string> = {
      "scripts/schema/101_fix_profiles_anon_is_super_admin.sql": sql,
      "scripts/schema/101_fix_profiles_anon_is_super_admin.rollback.sql": rb,
      "scripts/schema/tests/101_fix_profiles_anon_is_super_admin_verify.sql": verify,
      "scripts/schema/tests/101_fix_profiles_anon_is_super_admin.pglite.mjs": read(
        "scripts/schema/tests/101_fix_profiles_anon_is_super_admin.pglite.mjs",
      ),
    }
    expect(lines).toHaveLength(4)
    for (const line of lines) {
      const [h, f] = line.trim().split(/\s+/)
      expect(files[f], f).toBeDefined()
      expect(sha(files[f]), f).toBe(h)
    }
  })

  it("non-régression : aucune policy créée pour anon dans scripts/schema n'appelle directement is_super_admin / is_active_admin", () => {
    // 101 remplace la policy fautive de 093 ; on ignore donc la définition d'origine de 093 et le rollback de 101.
    const dir = path.join(root, "scripts/schema")
    const offenders: string[] = []
    for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql") && !f.endsWith(".rollback.sql"))) {
      for (const p of policyBodies(readFileSync(path.join(dir, f), "utf8"))) {
        const forAnon = !/\bTO\b/i.test(p.body.split(/\b(USING|WITH CHECK)\b/i)[0]) || /\bTO\b[^]*?\b(anon|public)\b/i.test(p.body.split(/\b(USING|WITH CHECK)\b/i)[0])
        if (!forAnon) continue
        if (!/\b(is_super_admin|is_active_admin)\s*\(/i.test(p.body)) continue
        if (f.startsWith("093_") && p.name === "profiles_hide_deleted_select") continue
        offenders.push(`${f}:${p.name}`)
      }
    }
    expect(offenders).toEqual([])
  })
})
