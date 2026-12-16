// Simulation PGlite de 095 (+ rollback) sur les droits prod du schéma public relevés le 16/12/2026
// (fixtures/095_prod_acl_public_2026-12-16.sql : 72 tables + 2 vues, ACL identiques à pg_class.relacl).
// Usage : npm i --no-save @electric-sql/pglite && node scripts/schema/tests/095_revoke_truncate_defaults.pglite.mjs
import { PGlite } from "@electric-sql/pglite"
import { readFileSync } from "node:fs"
const W = new URL("../", import.meta.url).pathname
const db = new PGlite()
let fails = 0
const ok = (m) => console.log("OK  ", m)
const ko = (m) => { console.log("FAIL", m); fails++; process.exitCode = 1 }
const eq = (label, a, b) => (JSON.stringify(a) === JSON.stringify(b) ? ok(label) : ko(`${label}\n  attendu ${JSON.stringify(b)}\n  obtenu  ${JSON.stringify(a)}`))
const UP = readFileSync(W + "095_revoke_truncate_defaults.sql", "utf8")
const DOWN = readFileSync(W + "095_revoke_truncate_defaults.rollback.sql", "utf8")
const FIXTURE = readFileSync(W + "tests/fixtures/095_prod_acl_public_2026-12-16.sql", "utf8")
const VERIFY = readFileSync(W + "tests/095_revoke_truncate_defaults_verify.sql", "utf8")

async function as(role, sql) {
  await db.exec(`reset role; set role ${role};`)
  try { return await db.query(sql) } finally { await db.exec("reset role") }
}
async function denied(role, sql, label) {
  try { await as(role, sql); ko(`${role} : ${label} a réussi`) }
  catch (e) { /permission denied/.test(e.message) ? ok(`${role} : ${label} → permission denied`) : ko(`${role} : ${label} → autre erreur : ${e.message}`) }
}
async function allowed(role, sql, label) {
  try { await as(role, sql); ok(`${role} : ${label}`) } catch (e) { ko(`${role} : ${label} refusé : ${e.message}`) }
}
async function snapshot() {
  const r = await db.query(`
    select c.relname::text as rel, coalesce(array_to_string(c.relacl, ' '), '') as acl
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r','p','v','m','f') order by 1`)
  const d = await db.query(`
    select pg_get_userbyid(d.defaclrole) as owner, d.defaclobjtype::text as t, coalesce(array_to_string(d.defaclacl, ' '), '') as acl
    from pg_default_acl d left join pg_namespace n on n.oid = d.defaclnamespace
    where n.nspname = 'public' order by 1, 2`)
  return JSON.stringify({ rel: r.rows, defaults: d.rows })
}
async function countSensitive() {
  const r = await db.query(`
    select
      count(*) filter (where has_table_privilege('anon', c.oid, 'TRUNCATE') or has_table_privilege('authenticated', c.oid, 'TRUNCATE'))::int as tr,
      count(*) filter (where has_table_privilege('anon', c.oid, 'REFERENCES') or has_table_privilege('authenticated', c.oid, 'REFERENCES')
                          or has_table_privilege('anon', c.oid, 'TRIGGER') or has_table_privilege('authenticated', c.oid, 'TRIGGER'))::int as rftg
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r','p','v','m','f')`)
  return r.rows[0]
}
async function verifyAfter() {
  // Seule la première requête (contrôles « après ») est évaluée ici ; PGlite renvoie un résultat par requête.
  const res = await db.exec(VERIFY)
  return res[0].rows
}
async function defaultsOfNewTable(name) {
  await db.exec(`create table public.${name} (id int)`)
  const r = await db.query(`
    select x.r, string_agg(x.p, ',' order by x.p) as privs
    from (select r, p from unnest(array['anon','authenticated']) r
          cross join unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p
          where has_table_privilege(r, 'public.${name}'::regclass, p)) x
    group by x.r order by x.r`)
  await db.exec(`drop table public.${name}`)
  return r.rows.map((x) => `${x.r}=${x.privs}`).join(" ")
}

await db.exec(`
create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
grant usage on schema public to anon, authenticated, service_role;
`)
await db.exec(FIXTURE)
await db.exec(`insert into public.platform_settings (id, key, value) values (1, 'zero_loss_guard', '{"enabled": false}')`)

// ---- État initial = prod 16/12/2026
const before = await snapshot()
eq("avant : 59 relations avec TRUNCATE et 62 avec REFERENCES/TRIGGER pour anon/authenticated", await countSensitive(), { tr: 59, rftg: 62 })
await allowed("authenticated", "truncate public.platform_settings", "TRUNCATE platform_settings (AVANT 095 : ouvert, la RLS ne protège pas)")
await db.exec(`insert into public.platform_settings (id, key, value) values (1, 'zero_loss_guard', '{"enabled": false}') on conflict do nothing`)
eq("avant : nouvelle table créée par postgres → défauts complets", await defaultsOfNewTable("t_def_before"),
  "anon=DELETE,INSERT,REFERENCES,SELECT,TRIGGER,TRUNCATE,UPDATE authenticated=DELETE,INSERT,REFERENCES,SELECT,TRIGGER,TRUNCATE,UPDATE")
await db.exec(`insert into public.platform_settings (id, key, value) values (1, 'zero_loss_guard', '{"enabled": false}') on conflict (key) do nothing`)

// ---- Application
await db.exec(UP)
ok("095 appliquée")
eq("après : 0 relation avec TRUNCATE / REFERENCES / TRIGGER pour anon/authenticated", await countSensitive(), { tr: 0, rftg: 0 })
for (const role of ["anon", "authenticated"]) {
  await denied(role, "truncate public.platform_settings", "TRUNCATE platform_settings")
  await denied(role, "truncate public.orders", "TRUNCATE orders")
  await denied(role, "create trigger t_evil before insert on public.orders for each row execute function now()", "CREATE TRIGGER sur orders")
}
await denied("authenticated", "truncate public.message_hidden", "TRUNCATE message_hidden")
await allowed("authenticated", "select key from public.platform_settings", "SELECT platform_settings conservé")
await allowed("service_role", "truncate public.platform_settings", "service_role garde TRUNCATE")
await db.exec(`insert into public.platform_settings (id, key, value) values (1, 'zero_loss_guard', '{"enabled": false}')`)
{
  const rows = await verifyAfter()
  const bad = rows.filter((r) => r.ok !== true)
  bad.length === 0 && rows.length >= 7 ? ok(`verify après : ${rows.length}/${rows.length} ok`) : ko("verify après : " + JSON.stringify(bad))
}
eq("après : nouvelle table créée par postgres → sans TRUNCATE/REFERENCES/TRIGGER, CRUD conservé", await defaultsOfNewTable("t_def_after"),
  "anon=DELETE,INSERT,SELECT,UPDATE authenticated=DELETE,INSERT,SELECT,UPDATE")

// ---- Idempotence
await db.exec(UP)
ok("095 rejouée sans erreur")
eq("après rejeu : toujours 0", await countSensitive(), { tr: 0, rftg: 0 })

// ---- Rollback exact
await db.exec(DOWN)
ok("rollback appliqué")
const afterRb = await snapshot()
afterRb === before ? ok("rollback : ACL de toutes les relations public et privilèges par défaut identiques à l'état initial") : ko("rollback : état différent de l'initial")
eq("après rollback : 59 / 62 comme avant", await countSensitive(), { tr: 59, rftg: 62 })

// ---- Réapplication après rollback, puis rollback
await db.exec(UP)
await db.exec(DOWN)
;(await snapshot()) === before ? ok("095 → rollback → 095 → rollback : état initial retrouvé") : ko("cycle : état différent")

// ---- Garde-fou : si service_role perd TRUNCATE, 095 échoue et n'applique rien
await db.exec(`revoke truncate on public.orders from service_role`)
const beforeGuard = await snapshot()
try { await db.exec(UP); ko("095 aurait dû échouer (service_role sans TRUNCATE)") }
catch (e) { /service_role/.test(e.message) ? ok("garde-fou : " + e.message) : ko("garde-fou : autre erreur " + e.message) }
await db.exec("rollback").catch(() => {})
;(await snapshot()) === beforeGuard ? ok("garde-fou : rien n'a été appliqué") : ko("garde-fou : état modifié")
await db.exec(`grant truncate on public.orders to service_role`)

console.log(fails === 0 ? "\nTOUS LES CONTRÔLES SONT OK" : `\n${fails} ÉCHEC(S)`)
await db.close()
