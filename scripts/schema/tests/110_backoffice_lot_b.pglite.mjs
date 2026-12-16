// Simulation PGlite de 110 (+ rollback) : colonne admin_roles.mfa_grace_until et 6 drapeaux éteints.
// Usage : npm i --no-save @electric-sql/pglite && node scripts/schema/tests/110_backoffice_lot_b.pglite.mjs
import { PGlite } from "@electric-sql/pglite"
import { readFileSync } from "node:fs"
const W = new URL("../", import.meta.url).pathname
let fails = 0
const ok = (m) => console.log("OK  ", m)
const ko = (m) => { console.log("FAIL", m); fails++; process.exitCode = 1 }
const eq = (label, a, b) => (JSON.stringify(a) === JSON.stringify(b) ? ok(label) : ko(`${label}\n  attendu ${JSON.stringify(b)}\n  obtenu  ${JSON.stringify(a)}`))
const rd = (p) => readFileSync(W + p, "utf8")
const UP = rd("110_backoffice_lot_b.sql")
const DOWN = rd("110_backoffice_lot_b.rollback.sql")
const VERIFY = rd("tests/110_backoffice_lot_b_verify.sql")
const FLAGS = ["admin_mfa_required","admin_pii_masking","admin_sla","admin_nav_v2","admin_order_transitions","scg_recalc"]

const db = new PGlite()
await db.exec(`
create table public.feature_flags(name text primary key, is_active_public boolean not null default false,
  is_active_beta boolean not null default false, description text);
create table public.admin_roles(id uuid primary key, user_id uuid not null, role text not null, is_active boolean not null default true);
insert into public.feature_flags(name, is_active_public, is_active_beta) values ('wallet', false, false), ('factoring', false, false);
insert into public.admin_roles(id, user_id, role) values ('11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', 'super_admin');
`)
const snapshot = async () => JSON.stringify({
  cols: (await db.query("select column_name from information_schema.columns where table_schema='public' and table_name='admin_roles' order by ordinal_position")).rows,
  flags: (await db.query("select name, is_active_public, is_active_beta from public.feature_flags order by name")).rows,
  roles: (await db.query("select id, user_id, role, is_active from public.admin_roles order by id")).rows,
})
const verifyRows = async () => (await db.query(VERIFY)).rows
const before = await snapshot()

// Sans les tables : la précondition échoue proprement.
{
  const empty = new PGlite()
  try { await empty.exec(UP); ko("110 sans tables a réussi") } catch (e) { /110 : public.feature_flags/.test(e.message) ? ok("110 sans tables → exception explicite") : ko("autre erreur : " + e.message) }
  await empty.close()
}

await db.exec(UP); ok("110 appliquée")
{
  const rows = await verifyRows()
  rows.length === 4 && rows.every((r) => r.ok === true) ? ok("verify : 4/4 ok") : ko("verify : " + JSON.stringify(rows))
}
eq("6 drapeaux créés éteints", (await db.query(`select count(*)::int as n from public.feature_flags where name = any($1) and not is_active_public and not is_active_beta`, [FLAGS])).rows[0].n, 6)
eq("drapeaux existants intacts", (await db.query("select name, is_active_public from public.feature_flags where name in ('wallet','factoring') order by name")).rows, [{ name: "factoring", is_active_public: false }, { name: "wallet", is_active_public: false }])
eq("mfa_grace_until NULL par défaut", (await db.query("select mfa_grace_until from public.admin_roles")).rows[0].mfa_grace_until, null)

// Un drapeau allumé et une date posée ne sont jamais écrasés par une réapplication.
await db.exec("update public.feature_flags set is_active_public = true where name = 'admin_nav_v2'")
await db.exec("update public.admin_roles set mfa_grace_until = '2027-01-15T00:00:00Z'")
await db.exec(UP); ok("110 rejouée sans erreur (idempotente)")
eq("rejeu : admin_nav_v2 reste allumé", (await db.query("select is_active_public from public.feature_flags where name = 'admin_nav_v2'")).rows[0].is_active_public, true)
eq("rejeu : date de grâce conservée", (await db.query("select mfa_grace_until is not null as set from public.admin_roles")).rows[0].set, true)
{
  const rows = await verifyRows()
  rows.find((r) => /éteints/.test(r.check))?.ok === false ? ok("verify signale un drapeau allumé") : ko("verify n'a pas signalé le drapeau allumé : " + JSON.stringify(rows))
}

await db.exec(DOWN); ok("rollback appliqué")
;(await snapshot()) === before ? ok("rollback : état initial retrouvé") : ko("rollback : état différent\n  avant " + before + "\n  après " + (await snapshot()))
await db.exec(DOWN); ok("rollback rejoué sans erreur (idempotent)")
await db.exec(UP); await db.exec(DOWN)
;(await snapshot()) === before ? ok("cycle 110 → rollback : état initial retrouvé") : ko("cycle : état différent")

console.log(fails === 0 ? "\nTOUS LES CONTRÔLES SONT OK" : `\n${fails} ÉCHEC(S)`)
await db.close()
