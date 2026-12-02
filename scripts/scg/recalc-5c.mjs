#!/usr/bin/env node
/**
 * Proposition Code & Product — recalcul 5C en masse.
 * Moteur attendu : main 24d3f3a (lib/scg identique à 0bd3145, plus lib/scg/cooldown.ts).
 * Dry-run par défaut : calcule, n’écrit rien en base.
 * Ne pas lancer --apply sans go écrit de Yao. Aucune valeur secrète ici.
 *
 * Exclusions par défaut (les trois sont évaluées ; un profil peut avoir plusieurs motifs) :
 *  1) cooldown : dernière ligne scg_scores = 5c-v1 de moins de 24 h
 *     (`scgNextAllowedAt` dans lib/scg/cooldown.ts, même règle que POST /api/scg/calculate #74)
 *  2) comptes suspendus (`profiles.is_suspended`) : score actuel conservé
 *  3) acheteurs sans vente : pas de score vendeur inventé.
 *     Définition : user_type = 'acheteur' ET aucune commande en tant que vendeur :
 *       SELECT p.id
 *       FROM public.profiles p
 *       WHERE p.user_type = 'acheteur'
 *         AND NOT EXISTS (
 *           SELECT 1 FROM public.orders o WHERE o.seller_id = p.id
 *         );
 *     Toute ligne de public.orders.seller_id compte (tous statuts, y compris brouillon,
 *     auto-achat ou annulation). Ce n’est pas le filtre « ventes livrées » de scg_5c_inputs
 *     (orders_completed / gmv_12m_fcfa).
 *
 * Usage :
 *   node recalc-5c.mjs --worktree /workspace/wt-scgfixb [--dry-run]
 *   node recalc-5c.mjs --worktree /chemin --ids a3559fee,24a869e6
 *
 * Env (mode live seulement) : NEXT_PUBLIC_SUPABASE_URL (ou SUPABASE_URL) et SUPABASE_SERVICE_ROLE_KEY
 * Sortie : identifiants tronqués (8 car.), jamais d’email ni de téléphone.
 */
import { createRequire } from "node:module"
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const flag = (name) => args.includes(name)
const opt = (name, fallback = null) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : fallback
}

const worktree = opt("--worktree")
const dryRun = !flag("--apply")
const applyRequested = flag("--apply")
const understood = flag("--i-understand-prod-write")
const idsArg = opt("--ids", "")
const outDir = opt("--out", here)

if (!worktree) {
  console.error("Usage : node recalc-5c.mjs --worktree /chemin/vers/v0-gwa-24d3f3a [--dry-run]")
  process.exit(2)
}

if (applyRequested) {
  if (process.env.RECALC_APPLY !== "YES" || !understood) {
    console.error(
      "Refus : --apply exige RECALC_APPLY=YES et --i-understand-prod-write, et le go écrit de Yao. Abandon, aucune écriture.",
    )
    process.exit(2)
  }
}

const root = resolve(worktree)
const requireFromWt = createRequire(resolve(root, "package.json"))

function makeJiti() {
  const jitiMod = requireFromWt("jiti")
  const createJiti = jitiMod.createJiti || jitiMod
  return createJiti(import.meta.url, { alias: { "@": root } })
}

async function loadModules() {
  const jiti = makeJiti()
  const engine = await jiti.import(resolve(root, "lib/scg/engine.ts"))
  let scgNextAllowedAt
  try {
    const cooldown = await jiti.import(resolve(root, "lib/scg/cooldown.ts"))
    scgNextAllowedAt = cooldown.scgNextAllowedAt
  } catch (err) {
    throw new Error(
      `lib/scg/cooldown.ts introuvable dans ${root} — utiliser un worktree de main 24d3f3a (PR #74). ${err instanceof Error ? err.message : err}`,
    )
  }
  return { calculateSCG: engine.calculateSCG, scgNextAllowedAt, jiti }
}

function envUrl() {
  return (process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL || "").trim()
}

function uid8(id) {
  return String(id).slice(0, 8)
}

function fmtIso(d) {
  return new Date(d).toISOString()
}

/**
 * Acheteur sans vente = rôle acheteur ET aucune commande en tant que vendeur
 * (public.orders.seller_id, tous statuts).
 */
function isBuyerWithoutSale(userType, sellerOrderCount) {
  return userType === "acheteur" && Number(sellerOrderCount || 0) === 0
}

async function main() {
  const url = envUrl()
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim()
  if (!url || !key) {
    console.error("Variables SUPABASE manquantes (URL + SERVICE_ROLE_KEY). Aucune valeur n’est affichée.")
    process.exit(2)
  }

  const { createClient } = requireFromWt("@supabase/supabase-js")
  const admin = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
  const { calculateSCG, scgNextAllowedAt, jiti } = await loadModules()

  const prefixes = idsArg
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)

  const { data: profiles, error: pErr } = await admin
    .from("profiles")
    .select("id, user_type, is_suspended, scg_score, scg_badge, scg_bancable, scg_calculated_at")
  if (pErr) throw new Error(`profiles: ${pErr.message}`)

  const selected = (profiles || []).filter((p) => {
    if (prefixes.length === 0) return true
    return prefixes.some((pre) => p.id.startsWith(pre) || p.id === pre)
  })

  const ids = selected.map((p) => p.id)
  const { data: scoreRows, error: sErr } = await admin
    .from("scg_scores")
    .select("user_id, model_version, created_at, score_total, badge")
    .in("user_id", ids)
    .order("created_at", { ascending: false })
  if (sErr) throw new Error(`scg_scores: ${sErr.message}`)

  const latestByUser = new Map()
  for (const row of scoreRows || []) {
    if (!latestByUser.has(row.user_id)) latestByUser.set(row.user_id, row)
  }

  const { data: sellerRows, error: oErr } = await admin.from("orders").select("seller_id")
  if (oErr) throw new Error(`orders: ${oErr.message}`)
  const sellerCount = new Map()
  for (const r of sellerRows || []) {
    sellerCount.set(r.seller_id, (sellerCount.get(r.seller_id) || 0) + 1)
  }

  const runId = `${dryRun ? "dry" : "apply"}-${new Date().toISOString()}`
  const now = new Date()
  const nowMs = now.getTime()
  const skipped = []
  const recalculated = []

  for (const p of selected) {
    const latest = latestByUser.get(p.id) || null
    const nSeller = sellerCount.get(p.id) || 0
    const reasons = []

    if (p.is_suspended) {
      reasons.push("compte suspendu (is_suspended) ; score actuel conservé")
    }
    if (isBuyerWithoutSale(p.user_type, nSeller)) {
      reasons.push(
        "acheteur sans vente (user_type = acheteur ET aucune ligne public.orders.seller_id) ; pas de score vendeur inventé",
      )
    }
    const nextAllowed = scgNextAllowedAt(latest, nowMs)
    if (nextAllowed !== null) {
      reasons.push(
        `cooldown (dernière ligne 5c-v1 du ${fmtIso(latest.created_at)}, prochain calcul possible le ${fmtIso(nextAllowed)})`,
      )
    }

    const base = {
      uid8: uid8(p.id),
      user_type: p.user_type,
      is_suspended: !!p.is_suspended,
      seller_orders: nSeller,
      before_score: p.scg_score,
      before_badge: p.scg_badge,
      before_bancable: p.scg_bancable,
      latest_model: latest?.model_version ?? null,
      latest_created_at: latest?.created_at ?? null,
      dry_run: dryRun,
      run_id: runId,
    }

    if (reasons.length > 0) {
      skipped.push({
        ...base,
        skip: true,
        reasons,
        next_allowed_at: nextAllowed ? fmtIso(nextAllowed) : null,
        after: null,
        note: "score actuel conservé ; moteur non appelé",
      })
      continue
    }

    const { data, error } = await admin.rpc("scg_5c_inputs", { p_user: p.id })
    if (error) throw new Error(`scg_5c_inputs ${uid8(p.id)}: ${error.message}`)
    const inputs = { ...(data || {}) }
    delete inputs.user_id
    const result = calculateSCG({ ...inputs, user_id: p.id }, now)
    const d = result.dimensions
    const formula = Math.round(
      (d.character * 25 + d.capacity * 25 + d.capital * 15 + d.collateral * 20 + d.conditions * 15) / 10,
    )
    const row = {
      ...base,
      skip: false,
      reasons: [],
      after: result.score_total,
      formula,
      sum_c: d.character + d.capacity + d.capital + d.collateral + d.conditions,
      badge: result.badge,
      bancable: result.bancable,
      dimensions: d,
      caps: (result.explain?.caps || []).map((c) => c.key),
      flags: result.explain?.flags || [],
    }
    recalculated.push(row)

    if (!dryRun) {
      const { persistScgResult } = await jiti.import(resolve(root, "lib/scg/persist.ts"))
      await persistScgResult(p.id, result, admin)
    }
  }

  mkdirSync(outDir, { recursive: true })
  const stamp = now.toISOString().replace(/[:.]/g, "-")
  const outFile = resolve(outDir, `recalc-result-${dryRun ? "dry" : "APPLY"}-${stamp}.json`)
  writeFileSync(
    outFile,
    JSON.stringify({ runId, dryRun, at: now.toISOString(), recalculated, skipped }, null, 2),
  )

  console.log(
    `mode=${dryRun ? "DRY-RUN (aucune écriture)" : "APPLY"}  recalculés=${recalculated.length}  sautés=${skipped.length}  out=${outFile}`,
  )
  console.log("\n## Recalculés")
  console.log("| uid8 | type | avant → après | badge avant → après | c_* | caps |")
  console.log("|---|---|---|---|---|---|")
  for (const r of recalculated) {
    const c = r.dimensions
    console.log(
      `| ${r.uid8} | ${r.user_type} | ${r.before_score ?? "—"} → ${r.after} | ${r.before_badge ?? "—"} → ${r.badge} | ${c.character}/${c.capacity}/${c.capital}/${c.collateral}/${c.conditions} | ${(r.caps || []).join(",") || "—"} |`,
    )
  }
  console.log("\n## Sautés (score actuel conservé, aucun score inventé)")
  console.log("| uid8 | type | motif | score / badge conservés |")
  console.log("|---|---|---|---|")
  for (const r of skipped) {
    console.log(
      `| ${r.uid8} | ${r.user_type} | ${r.reasons.join(" ; ")} | ${r.before_score ?? "—"} / ${r.before_badge ?? "—"} |`,
    )
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
