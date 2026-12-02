import { spawnSync } from "node:child_process"
import { readFileSync, existsSync } from "node:fs"
import { describe, expect, it } from "vitest"

const SCRIPT = "scripts/scg/recalc-5c.mjs"

function run(args: string[], extraEnv: Record<string, string | undefined> = {}) {
  const env = { ...process.env, ...extraEnv }
  delete env.SUPABASE_SERVICE_ROLE_KEY
  delete env.NEXT_PUBLIC_SUPABASE_URL
  delete env.SUPABASE_URL
  if (!("RECALC_APPLY" in extraEnv)) delete env.RECALC_APPLY
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: process.cwd(),
    encoding: "utf8",
    env,
  })
}

describe("scripts/scg/recalc-5c.mjs — versionné, --apply verrouillé, pas d'écriture sans clés", () => {
  it("est présent avec README et rollback (proposition, non exécuté)", () => {
    expect(existsSync(SCRIPT)).toBe(true)
    expect(existsSync("scripts/scg/README.md")).toBe(true)
    expect(existsSync("scripts/scg/rollback-proposal.sql")).toBe(true)
    const src = readFileSync(SCRIPT, "utf8")
    expect(src).toContain('process.env.RECALC_APPLY !== "YES"')
    expect(src).toContain("--i-understand-prod-write")
    expect(src).toMatch(/if \(!dryRun\)/)
    expect(src).toContain("persistScgResult")
    // Les trois exclusions
    expect(src).toContain("is_suspended")
    expect(src).toContain("isBuyerWithoutSale")
    expect(src).toContain("scgNextAllowedAt")
  })

  it("dry-run sans service_role : exit 2, aucun secret affiché, aucune écriture", () => {
    const r = run(["--worktree", process.cwd(), "--dry-run"])
    expect(r.status).toBe(2)
    const out = `${r.stdout}${r.stderr}`
    expect(out).toMatch(/Variables SUPABASE manquantes/)
    expect(out).not.toMatch(/service_role|eyJ|postgres/)
  })

  it("--apply sans RECALC_APPLY=YES : refus, même avec --i-understand-prod-write", () => {
    const r = run(["--worktree", process.cwd(), "--apply", "--i-understand-prod-write"])
    expect(r.status).toBe(2)
    expect(`${r.stdout}${r.stderr}`).toMatch(/Refus : --apply/)
  })
})
