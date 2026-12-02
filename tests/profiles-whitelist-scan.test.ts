import { readFileSync, readdirSync, statSync, existsSync } from "node:fs"
import { join } from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"

/**
 * Passe exhaustive après la 087 : plus aucun code exécuté avec la session du membre
 * (navigateur « use client » ou serveur avec le client de session) ne lit, via select / embed /
 * filtre, une colonne de `profiles` hors de la liste blanche de la 087, ni scg_*.
 * La service role (createAdminClient, gate.admin) et profile_self() sont les voies permises.
 */
const ROOT = process.cwd()
const sql = readFileSync(join(ROOT, "scripts/schema/087_scg_exposure_lockdown.sql"), "utf8")
const WHITELIST = new Set(
  sql
    .match(/GRANT SELECT \(([\s\S]*?)\) ON public\.profiles TO anon, authenticated;/)![1]
    .split(",")
    .map((c) => c.trim())
    .filter(Boolean),
)
const SCG_RE = /\bscg_(score|badge|bancable|calculated_at|criteria)\b/
/** Colonnes de profiles connues pour être hors liste blanche (PII, SCG, jetons). */
const DENY_IN_EMBED =
  /\b(scg_score|scg_badge|scg_bancable|scg_calculated_at|scg_criteria|phone|email|linked_email|onesignal_player_id|phone_verified|auth_method|pending_phone|suspended_reason)\b/

/** Exceptions volontairement laissées pour une autre PR (lecture de phone en session). */
const PHONE_EXCEPTIONS = [
  "app/api/invoices/[id]/route.ts",
  "app/api/orders/[id]/confirm/route.ts",
  "lib/notifications/sms.ts",
  "components/chat/chat-conversation.tsx",
]

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(join(ROOT, dir))) {
    if (name === "node_modules" || name.startsWith(".")) continue
    const rel = `${dir}/${name}`
    if (statSync(join(ROOT, rel)).isDirectory()) walk(rel, out)
    else if (/\.(ts|tsx)$/.test(name)) out.push(rel)
  }
  return out
}

type Hit = { file: string; line: number; table: string; kind: string; sel: string; filters: string[]; mutated: boolean }

function strOf(a: ts.Expression | undefined): string | null {
  if (!a) return null
  if (ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a)) return a.text
  if (ts.isTemplateExpression(a)) return a.getText()
  return null
}

function scanFile(file: string): Hit[] {
  const src = readFileSync(join(ROOT, file), "utf8")
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const client = /^\s*["']use client["']/m.test(src)
  const adminVars = new Set<string>()
  ;(function vars(n: ts.Node) {
    if (ts.isVariableDeclaration(n) && n.initializer && ts.isIdentifier(n.name) && /createAdminClient|service_role|serviceRole/.test(n.initializer.getText())) {
      adminVars.add(n.name.text)
    }
    ts.forEachChild(n, vars)
  })(sf)
  const hits: Hit[] = []
  const FILT = new Set(["eq", "neq", "gt", "gte", "lt", "lte", "like", "ilike", "is", "in", "order", "or", "not", "contains"])
  function chain(e: ts.Expression) {
    let table: string | null = null
    let base: ts.Expression | null = null
    let mutated = false
    const filters: string[] = []
    let sel: string | null = null
    let cur: ts.Node | undefined = e
    while (cur) {
      if (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
        const name = cur.expression.name.text
        if (name === "from") {
          table = strOf(cur.arguments[0]) ?? "?"
          base = cur.expression.expression
          break
        }
        if (["insert", "update", "upsert", "delete"].includes(name)) mutated = true
        if (FILT.has(name)) filters.push(name === "or" ? (strOf(cur.arguments[0]) ?? "") : (strOf(cur.arguments[0]) ?? "?"))
        if (name === "select") sel = strOf(cur.arguments[0]) ?? (cur.arguments.length === 0 ? "*" : "?")
        cur = cur.expression.expression
      } else if (ts.isPropertyAccessExpression(cur) || ts.isAwaitExpression(cur) || ts.isParenthesizedExpression(cur)) {
        cur = cur.expression
      } else break
    }
    return { table, base, mutated, filters, sel }
  }
  const seen = new Set<ts.Node>()
  ;(function visit(n: ts.Node) {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && !seen.has(n)) {
      // on part de l'appel le plus externe de la chaîne
      const { table, base, mutated, filters, sel } = chain(n)
      if (table && base) {
        // marquer les appels internes comme vus
        let c: ts.Node | undefined = n
        while (c && ts.isCallExpression(c) && ts.isPropertyAccessExpression(c.expression)) {
          seen.add(c)
          c = c.expression.expression
        }
        const baseText = base.getText()
        const isAdmin = !client && (adminVars.has(baseText) || /admin/i.test(baseText))
        const kind = client ? "BROWSER" : isAdmin ? "ADMIN" : "SESSION"
        hits.push({
          file,
          line: sf.getLineAndCharacterOfPosition(n.getStart()).line + 1,
          table,
          kind,
          sel: sel ?? "",
          filters,
          mutated,
        })
      }
    }
    ts.forEachChild(n, visit)
  })(sf)
  return hits
}

const FILES = ["app", "lib", "components", "hooks"].flatMap((d) => walk(d))
const HITS = FILES.flatMap(scanFile)
const NON_ADMIN = HITS.filter((h) => h.kind !== "ADMIN")
const cols = (sel: string) =>
  sel
    .replace(/\([^()]*\)/g, "") // retire les embeds
    .split(",")
    .map((c) => c.trim().replace(/^[\w]+:/, ""))
    .filter(Boolean)

describe("passe 087 — lectures de profiles en session (navigateur + serveur non admin)", () => {
  it("le scanner trouve bien des lectures (garde-fou du test)", () => {
    expect(NON_ADMIN.filter((h) => h.table === "profiles").length).toBeGreaterThan(20)
    expect(HITS.some((h) => h.kind === "ADMIN")).toBe(true)
  })

  it("aucune lecture de scg_* sur profiles / profiles_public en session", () => {
    const bad = NON_ADMIN.filter(
      (h) => ["profiles", "profiles_public"].includes(h.table) && (SCG_RE.test(h.sel) || h.filters.some((f) => SCG_RE.test(f))),
    ).map((h) => `${h.file}:${h.line}`)
    expect(bad).toEqual([])
  })

  it("aucun embed scg_* (ou PII) dans une requête de session, quelle que soit la table de départ", () => {
    const bad: string[] = []
    for (const h of NON_ADMIN) {
      if (PHONE_EXCEPTIONS.includes(h.file)) continue
      for (const m of h.sel.matchAll(/\(([^()]*)\)/g)) {
        if (DENY_IN_EMBED.test(m[1])) bad.push(`${h.file}:${h.line} (${h.table})`)
      }
    }
    expect(bad).toEqual([])
  })

  it("colonnes lues sur profiles en session ⊆ liste blanche de la 087 (hors exceptions phone documentées)", () => {
    const bad: string[] = []
    for (const h of NON_ADMIN) {
      if (!["profiles", "profiles_public"].includes(h.table)) continue
      if (PHONE_EXCEPTIONS.includes(h.file)) continue
      if (h.sel === "" && !h.mutated) continue // update/insert/delete sans RETURNING
      if (h.sel === "*" || h.sel === "?") {
        if (h.sel === "*") bad.push(`${h.file}:${h.line} select(*)`)
        continue
      }
      for (const c of cols(h.sel)) if (!WHITELIST.has(c)) bad.push(`${h.file}:${h.line} ${c}`)
    }
    expect(bad).toEqual([])
  })

  it("filtres / tris sur profiles en session : colonnes de la liste blanche uniquement", () => {
    const bad: string[] = []
    for (const h of NON_ADMIN) {
      if (!["profiles", "profiles_public"].includes(h.table) || PHONE_EXCEPTIONS.includes(h.file)) continue
      for (const f of h.filters) {
        const names = f.includes(".") ? [...f.matchAll(/(?:^|,)([a-z_]+)\./g)].map((m) => m[1]) : [f]
        for (const n of names) if (/^[a-z_]+$/.test(n) && !WHITELIST.has(n)) bad.push(`${h.file}:${h.line} ${n}`)
      }
    }
    expect(bad).toEqual([])
  })

  it("exceptions phone : seulement celles laissées pour une autre PR (liste figée)", () => {
    const withPhone = NON_ADMIN.filter((h) => ["profiles"].includes(h.table) && /\bphone\b/.test(h.sel)).map((h) => h.file)
    for (const f of withPhone) expect(PHONE_EXCEPTIONS).toContain(f)
  })
})

describe("écrans corrigés — /profil, /affacturage, /scg", () => {
  const read = (p: string) => readFileSync(join(ROOT, p), "utf8")

  it("/profil affiche le score serveur (profile_self) et ne lit pas scg_* / scg_scores en navigateur", () => {
    const page = read("app/profil/page.tsx")
    const s = read("app/profil/profil-screen.tsx")
    expect(page).toContain("initialScg={scg}")
    expect(s).toContain("initialScg")
    expect(s).toContain("parseOwnScgPayload")
    expect(s).toContain("/api/scg/me")
    expect(s).not.toMatch(/from\(\s*["']scg_scores["']\s*\)/)
    expect(s).not.toMatch(SCG_RE)
    expect(s).toContain('data-testid="scg-error"')
    expect(s).toMatch(/console\.error\("\[profil\] lecture du score"/)
    expect(s).not.toMatch(/!!score\?\.calculated_at && typeof score\.score_total === "number"/)
  })

  it("/affacturage : éligibilité au rendu serveur, /api/factoring ne bloque plus la page", () => {
    const page = read("app/affacturage/page.tsx")
    const s = read("app/affacturage/affacturage-screen.tsx")
    expect(page).toContain("loadOwnProfile")
    expect(page).toContain("initialScg={scg}")
    expect(page).not.toMatch(/^["']use client["']/m)
    expect(s).toContain("initialScg")
    expect(s).toContain("parseOwnScgPayload")
    expect(s).not.toContain("/api/auth/me")
    expect(s).not.toMatch(/Promise\.all\(\s*\[\s*fetch\(["']\/api\/scg\/me/)
    expect(s).not.toMatch(/if \(loading\)/)
    expect(s).toContain("requestsLoading")
    expect(s).toContain('data-testid="affacturage-error"')
  })

  it("/scg : lecture en échec → erreur visible et aucun auto-calcul", () => {
    const s = read("app/scg/page.tsx")
    expect(s).toContain('data-testid="scg-error"')
    expect(s).toMatch(/if \(!readOk\) return/)
    expect(s).toMatch(/scgNextAllowedAt\(latest\) !== null\) return/)
  })

  it("pages back-office et confirmation : plus d'embed email/phone en session, erreur visible", () => {
    for (const [f, id] of [
      ["app/admin/verifications/page.tsx", "verifications-error"],
      ["app/admin/disputes/page.tsx", "disputes-error"],
      ["app/commandes/confirmation/page.tsx", "confirmation-error"],
    ]) {
      const s = read(f)
      expect(s).toContain(`data-testid="${id}"`)
      expect(s).not.toMatch(/profiles:buyer_id \(\s*full_name,\s*phone/)
    }
    expect(existsSync(join(ROOT, "app/api/admin/verifications/route.ts"))).toBe(true)
    expect(existsSync(join(ROOT, "app/api/admin/disputes/route.ts"))).toBe(true)
  })
})
