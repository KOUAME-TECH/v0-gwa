// Simulation PGlite de 096 (+ rollback), seule et combinée à 095 (#99) dans les deux ordres.
// Droits prod du schéma public (tables, vues, séquences) relevés le 16/12/2026 : fixtures/096_prod_acl_public_2026-12-16.sql.
// Les fichiers 095 sont lus depuis la branche de #99 s'ils sont présents (sinon les scénarios combinés sont ignorés).
// Usage : npm i --no-save @electric-sql/pglite && node scripts/schema/tests/096_revoke_maintain_sequences.pglite.mjs
import { PGlite } from "@electric-sql/pglite"
import { readFileSync, existsSync } from "node:fs"
const W = new URL("../", import.meta.url).pathname
let fails = 0
const ok = (m) => console.log("OK  ", m)
const ko = (m) => { console.log("FAIL", m); fails++; process.exitCode = 1 }
const eq = (label, a, b) => (JSON.stringify(a) === JSON.stringify(b) ? ok(label) : ko(`${label}\n  attendu ${JSON.stringify(b)}\n  obtenu  ${JSON.stringify(a)}`))
const rd = (p) => readFileSync(W + p, "utf8")
const UP = rd("096_revoke_maintain_sequences.sql")
const DOWN = rd("096_revoke_maintain_sequences.rollback.sql")
const FIXTURE = rd("tests/fixtures/096_prod_acl_public_2026-12-16.sql")
const VERIFY = rd("tests/096_revoke_maintain_sequences_verify.sql")
const HAS095 = existsSync(W + "095_revoke_truncate_defaults.sql")
const UP095 = HAS095 ? rd("095_revoke_truncate_defaults.sql") : null
const DOWN095 = HAS095 ? rd("095_revoke_truncate_defaults.rollback.sql") : null

async function fresh() {
  const db = new PGlite()
  await db.exec(`create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
    grant usage on schema public to anon, authenticated, service_role;`)
  await db.exec(FIXTURE)
  return db
}
async function as(db, role, sql) {
  await db.exec(`reset role; set role ${role};`)
  try { return await db.query(sql) } finally { await db.exec("reset role") }
}
async function denied(db, role, sql, label) {
  try { await as(db, role, sql); ko(`${role} : ${label} a réussi`) }
  catch (e) { /permission denied/.test(e.message) ? ok(`${role} : ${label} → permission denied`) : ko(`${role} : ${label} → autre erreur : ${e.message}`) }
}
async function allowed(db, role, sql, label) {
  try { await as(db, role, sql); ok(`${role} : ${label}`) } catch (e) { ko(`${role} : ${label} refusé : ${e.message}`) }
}
async function snapshot(db) {
  const r = await db.query(`
    select c.relname::text as rel, c.relkind::text as k, coalesce(array_to_string(c.relacl, ' '), '') as acl
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r','p','v','m','f','S') order by 1`)
  const d = await db.query(`
    select pg_get_userbyid(d.defaclrole) as owner, d.defaclobjtype::text as t, coalesce(array_to_string(d.defaclacl, ' '), '') as acl
    from pg_default_acl d left join pg_namespace n on n.oid = d.defaclnamespace
    where n.nspname = 'public' order by 1, 2`)
  return JSON.stringify({ rel: r.rows, defaults: d.rows })
}
async function counts(db) {
  const r = await db.query(`
    select
      (select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind in ('r','p','v','m','f')
          and exists (select 1 from aclexplode(c.relacl) a where a.privilege_type = 'MAINTAIN'
                      and pg_get_userbyid(a.grantee) in ('anon','authenticated')))::int as maintain,
      (select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind = 'S'
          and case when c.relkind = 'S' then (has_sequence_privilege('anon', c.oid, 'SELECT') or has_sequence_privilege('anon', c.oid, 'UPDATE')
            or has_sequence_privilege('authenticated', c.oid, 'SELECT') or has_sequence_privilege('authenticated', c.oid, 'UPDATE')) end)::int as seq_su,
      (select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind = 'S'
          and case when c.relkind = 'S' then has_sequence_privilege('anon', c.oid, 'USAGE') and has_sequence_privilege('authenticated', c.oid, 'USAGE') end)::int as seq_usage`)
  return r.rows[0]
}
async function verifyAfter(db) {
  const res = await db.exec(VERIFY)
  const rows = res[0].rows
  const bad = rows.filter((r) => r.ok !== true)
  bad.length === 0 && rows.length === 8 ? ok(`verify après : ${rows.length}/8 ok`) : ko("verify après : " + JSON.stringify(rows))
}
async function newObjects(db, tag) {
  await db.exec(`create table public.t_new_${tag} (id serial primary key, v text); create sequence public.s_new_${tag};`)
  const r = await db.query(`
    select
      (select string_agg(x.p, ',' order by x.p) from unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) x(p)
        where has_table_privilege('authenticated', 'public.t_new_${tag}'::regclass, x.p)) as tbl,
      (select string_agg(x.p, ',' order by x.p) from unnest(array['SELECT','UPDATE','USAGE']) x(p)
        where has_sequence_privilege('authenticated', 'public.s_new_${tag}'::regclass, x.p)) as seq,
      (select string_agg(x.p, ',' order by x.p) from unnest(array['SELECT','UPDATE','USAGE']) x(p)
        where has_sequence_privilege('anon', 'public.t_new_${tag}_id_seq'::regclass, x.p)) as serial_seq`)
  await db.exec(`drop table public.t_new_${tag}; drop sequence public.s_new_${tag};`)
  return r.rows[0]
}

console.log("=== 096 seule")
{
  const db = await fresh()
  console.log("   ", (await db.query("select version() as v")).rows[0].v)
  const before = await snapshot(db)
  eq("avant : 65 relations MAINTAIN, 2 séquences SELECT/UPDATE, 2 séquences USAGE", await counts(db), { maintain: 65, seq_su: 2, seq_usage: 2 })
  await allowed(db, "authenticated", "reindex table public.orders", "REINDEX orders (AVANT 096 : MAINTAIN ouvert)")
  await allowed(db, "authenticated", "select setval('public.digest_runs_id_seq', 1)", "setval digest_runs_id_seq (AVANT 096 : UPDATE ouvert)")
  await allowed(db, "anon", "select last_value from public.pricing_param_audit_id_seq", "lecture directe de pricing_param_audit_id_seq (AVANT 096)")
  eq("avant : nouveaux objets → droits complets", await newObjects(db, "b"),
    { tbl: "DELETE,INSERT,MAINTAIN,REFERENCES,SELECT,TRIGGER,TRUNCATE,UPDATE", seq: "SELECT,UPDATE,USAGE", serial_seq: "SELECT,UPDATE,USAGE" })

  await db.exec(UP); ok("096 appliquée")
  eq("après : 0 MAINTAIN, 0 séquence SELECT/UPDATE, USAGE conservé sur 2", await counts(db), { maintain: 0, seq_su: 0, seq_usage: 2 })
  for (const role of ["anon", "authenticated"]) {
    await denied(db, role, "reindex table public.orders", "REINDEX orders")
    await denied(db, role, "cluster public.platform_settings", "CLUSTER platform_settings")
    await denied(db, role, "select setval('public.digest_runs_id_seq', 1)", "setval digest_runs_id_seq")
    await denied(db, role, "select last_value from public.pricing_param_audit_id_seq", "lecture directe de pricing_param_audit_id_seq")
    await allowed(db, role, "select nextval('public.digest_runs_id_seq')", "nextval digest_runs_id_seq (USAGE)")
    await allowed(db, role, "insert into public.digest_runs default values", "INSERT digest_runs (défaut nextval)")
  }
  await allowed(db, "service_role", "insert into public.pricing_param_audit default values", "service_role INSERT pricing_param_audit (identité)")
  await allowed(db, "service_role", "select setval('public.pricing_param_audit_id_seq', 100)", "service_role setval")
  await allowed(db, "service_role", "reindex table public.orders", "service_role REINDEX orders")
  await verifyAfter(db)
  const n = await newObjects(db, "a")
  eq("après : nouvelle table → sans MAINTAIN (autres droits inchangés par 096)", n.tbl,
    "DELETE,INSERT,REFERENCES,SELECT,TRIGGER,TRUNCATE,UPDATE")
  eq("après : nouvelles séquences → USAGE seulement", [n.seq, n.serial_seq], ["USAGE", "USAGE"])

  await db.exec(UP); ok("096 rejouée sans erreur")
  eq("après rejeu : inchangé", await counts(db), { maintain: 0, seq_su: 0, seq_usage: 2 })

  await db.exec(DOWN); ok("rollback 096 appliqué")
  ;(await snapshot(db)) === before ? ok("rollback : ACL des relations et séquences + privilèges par défaut identiques à l'état initial") : ko("rollback : état différent")
  await db.exec(UP); await db.exec(DOWN)
  ;(await snapshot(db)) === before ? ok("cycle 096 → rollback ×2 : état initial retrouvé") : ko("cycle : état différent")

  // garde-fou
  await db.exec(`revoke update on sequence public.digest_runs_id_seq from service_role`)
  const g = await snapshot(db)
  try { await db.exec(UP); ko("096 aurait dû échouer (service_role sans UPDATE sur séquence)") }
  catch (e) { /service_role/.test(e.message) ? ok("garde-fou : " + e.message) : ko("garde-fou : autre erreur " + e.message) }
  await db.exec("rollback").catch(() => {})
  ;(await snapshot(db)) === g ? ok("garde-fou : rien n'a été appliqué") : ko("garde-fou : état modifié")
  await db.close()
}

if (!HAS095) {
  console.log("(fichiers 095 absents : scénarios combinés ignorés)")
} else {
  for (const order of [["095", "096"], ["096", "095"]]) {
    console.log(`=== ordre ${order.join(" puis ")}`)
    const db = await fresh()
    const before = await snapshot(db)
    const up = { "095": UP095, "096": UP }
    const down = { "095": DOWN095, "096": DOWN }
    for (const m of order) { await db.exec(up[m]); ok(`${m} appliquée`) }
    const c = await counts(db)
    eq("après les deux : 0 MAINTAIN, 0 séquence SELECT/UPDATE, USAGE conservé", c, { maintain: 0, seq_su: 0, seq_usage: 2 })
    const tr = await db.query(`select count(*)::int as n from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind in ('r','p','v','m','f')
        and (has_table_privilege('anon', c.oid, 'TRUNCATE') or has_table_privilege('authenticated', c.oid, 'TRUNCATE')
          or has_table_privilege('anon', c.oid, 'REFERENCES') or has_table_privilege('authenticated', c.oid, 'REFERENCES')
          or has_table_privilege('anon', c.oid, 'TRIGGER') or has_table_privilege('authenticated', c.oid, 'TRIGGER'))`)
    eq("après les deux : 0 relation avec TRUNCATE/REFERENCES/TRIGGER", tr.rows[0].n, 0)
    await verifyAfter(db)
    // rollback dans l'ordre inverse puis dans le même ordre
    for (const m of [...order].reverse()) await db.exec(down[m])
    ;(await snapshot(db)) === before ? ok(`rollback ${[...order].reverse().join(" puis ")} : état initial retrouvé`) : ko("rollback inverse : état différent")
    for (const m of order) await db.exec(up[m])
    for (const m of order) await db.exec(down[m])
    ;(await snapshot(db)) === before ? ok(`rollback ${order.join(" puis ")} : état initial retrouvé`) : ko("rollback même ordre : état différent")
    // rollback d'une seule : l'autre reste appliquée
    for (const m of order) await db.exec(up[m])
    await db.exec(DOWN095)
    const c1 = await counts(db)
    eq("095 annulée seule : 096 reste appliquée", c1, { maintain: 0, seq_su: 0, seq_usage: 2 })
    await db.exec(UP095); await db.exec(DOWN)
    const c2 = await counts(db)
    eq("096 annulée seule : MAINTAIN et séquences revenus, 095 reste appliquée", c2, { maintain: 65, seq_su: 2, seq_usage: 2 })
    await db.close()
  }
}

// ---- Suivi du 16/12/2026 : verify 096 (et 095) rejoués APRÈS 093 (ordre prod : 095, 096, 094, 093) ----
// 093 crée 9 tables et fait REVOKE ALL … FROM service_role avant de ne rendre que SELECT/INSERT/UPDATE :
// service_role n'y a donc ni TRUNCATE ni MAINTAIN, ce qui est voulu. Le contrôle « service_role garde … »
// exclut ces 9 tables nommées ; les autres contrôles restent inchangés. On vérifie aussi que l'exclusion
// ne masque rien : une table hors liste sans TRUNCATE/MAINTAIN pour service_role, ou un droit sensible
// rendu à anon/authenticated sur une des 9 tables, fait toujours échouer le verify.
{
  console.log("=== suivi : 093 puis verify 095/096")
  const VERIFY095 = rd("tests/095_revoke_truncate_defaults_verify.sql")
  const FIXTURE095 = rd("tests/fixtures/095_prod_acl_public_2026-12-16.sql")
  const T093 = [
    "profile_deletion_events", "profile_deletion_holds", "profile_deletion_markers",
    "profile_deletion_requests", "profile_deletion_settings", "profile_identity_blocklist",
    "profile_identity_reviews", "profile_purge_pseudonyms", "profile_storage_erasure_queue",
  ]
  const db = new PGlite()
  await db.exec(`create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
    grant usage on schema public to anon, authenticated, service_role;`)
  await db.exec(FIXTURE)
  if (HAS095) { await db.exec(UP095); ok("095 appliquée") }
  await db.exec(UP); ok("096 appliquée")
  await db.exec(`
    -- Droits posés par 093 sur ses 9 tables, recopiés de 093_profile_soft_delete.sql (CREATE TABLE + REVOKE/GRANT).
    CREATE TABLE IF NOT EXISTS public.profile_deletion_events (id bigint primary key);
    ALTER TABLE public.profile_deletion_events ENABLE ROW LEVEL SECURITY;
    CREATE TABLE IF NOT EXISTS public.profile_deletion_holds (id bigint primary key);
    ALTER TABLE public.profile_deletion_holds ENABLE ROW LEVEL SECURITY;
    CREATE TABLE IF NOT EXISTS public.profile_deletion_markers (id bigint primary key);
    ALTER TABLE public.profile_deletion_markers ENABLE ROW LEVEL SECURITY;
    CREATE TABLE IF NOT EXISTS public.profile_deletion_requests (id bigint primary key);
    ALTER TABLE public.profile_deletion_requests ENABLE ROW LEVEL SECURITY;
    CREATE TABLE IF NOT EXISTS public.profile_deletion_settings (id bigint primary key);
    ALTER TABLE public.profile_deletion_settings ENABLE ROW LEVEL SECURITY;
    CREATE TABLE IF NOT EXISTS public.profile_identity_blocklist (id bigint primary key);
    ALTER TABLE public.profile_identity_blocklist ENABLE ROW LEVEL SECURITY;
    CREATE TABLE IF NOT EXISTS public.profile_identity_reviews (id bigint primary key);
    ALTER TABLE public.profile_identity_reviews ENABLE ROW LEVEL SECURITY;
    CREATE TABLE IF NOT EXISTS public.profile_purge_pseudonyms (id bigint primary key);
    ALTER TABLE public.profile_purge_pseudonyms ENABLE ROW LEVEL SECURITY;
    CREATE TABLE IF NOT EXISTS public.profile_storage_erasure_queue (id bigint primary key, status text, last_error text, done_at timestamptz);
    ALTER TABLE public.profile_storage_erasure_queue ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON TABLE public.profile_deletion_requests FROM PUBLIC, anon, authenticated, service_role;
    GRANT SELECT, INSERT, UPDATE ON TABLE public.profile_deletion_requests TO service_role;
    REVOKE ALL ON TABLE public.profile_deletion_holds FROM PUBLIC, anon, authenticated, service_role;
    GRANT SELECT, INSERT, UPDATE ON TABLE public.profile_deletion_holds TO service_role;
    REVOKE ALL ON TABLE public.profile_deletion_settings FROM PUBLIC, anon, authenticated, service_role;
    GRANT SELECT, UPDATE ON TABLE public.profile_deletion_settings TO service_role;
    REVOKE ALL ON TABLE public.profile_identity_reviews FROM PUBLIC, anon, authenticated, service_role;
    GRANT SELECT, UPDATE ON TABLE public.profile_identity_reviews TO service_role;
    REVOKE ALL ON TABLE public.profile_identity_blocklist FROM PUBLIC, anon, authenticated, service_role;
    GRANT SELECT ON TABLE public.profile_identity_blocklist TO service_role;
    REVOKE ALL ON TABLE public.profile_deletion_markers FROM PUBLIC, anon, authenticated, service_role;
    GRANT SELECT ON TABLE public.profile_deletion_markers TO service_role;
    REVOKE ALL ON TABLE public.profile_deletion_events FROM PUBLIC, anon, authenticated, service_role;
    GRANT SELECT, INSERT ON TABLE public.profile_deletion_events TO service_role;
    REVOKE ALL ON TABLE public.profile_purge_pseudonyms FROM PUBLIC, anon, authenticated, service_role;
    GRANT SELECT ON TABLE public.profile_purge_pseudonyms TO service_role;
    REVOKE ALL ON TABLE public.profile_storage_erasure_queue FROM PUBLIC, anon, authenticated, service_role;
    GRANT SELECT ON TABLE public.profile_storage_erasure_queue TO service_role;
    GRANT UPDATE (status, last_error, done_at) ON TABLE public.profile_storage_erasure_queue TO service_role;
  `)
  ok("droits des 9 tables de 093 reproduits (après 095/096, comme en prod)")
  {
    const r = await db.query(`select count(*)::int as n from pg_class c join pg_namespace ns on ns.oid = c.relnamespace
      where ns.nspname = 'public' and c.relkind = 'r' and c.relname = any($1)
        and not has_table_privilege('service_role', c.oid, 'TRUNCATE')`, [T093])
    eq("093 : service_role sans TRUNCATE sur les 9 tables (voulu)", r.rows[0].n, 9)
  }
  const summary = async (verifySql) => {
    const rows = (await db.exec(verifySql))[0].rows
    return { n: rows.length, ok: rows.filter((r) => r.ok === true).length, bad: rows.filter((r) => r.ok !== true).map((r) => r.check) }
  }
  let s = await summary(VERIFY095)
  s.n === 8 && s.ok === 8 ? ok("verify 095 après 093 : 8/8 ok") : ko("verify 095 après 093 : " + JSON.stringify(s))
  {
    s = await summary(VERIFY)
    s.n === 8 && s.ok === 8 ? ok("verify 096 après 093 : 8/8 ok") : ko("verify 096 après 093 : " + JSON.stringify(s))
  }

  // L'exclusion ne masque pas une perte de droit sur une autre table.
  await db.exec(`revoke truncate on public.orders from service_role`)
  s = await summary(VERIFY095)
  s.bad.length === 1 && /service_role garde TRUNCATE/.test(s.bad[0]) ? ok("hors liste : service_role sans TRUNCATE sur orders → verify 095 en échec (7/8)") : ko("hors liste TRUNCATE : " + JSON.stringify(s))
  await db.exec(`grant truncate on public.orders to service_role`)
  {
    await db.exec(`revoke maintain on public.orders from service_role`)
    s = await summary(VERIFY)
    s.bad.length === 1 && /service_role garde MAINTAIN/.test(s.bad[0]) ? ok("hors liste : service_role sans MAINTAIN sur orders → verify 096 en échec (7/8)") : ko("hors liste MAINTAIN : " + JSON.stringify(s))
    await db.exec(`grant maintain on public.orders to service_role`)
  }

  // Les contrôles anon / authenticated portent toujours sur les 9 tables de 093.
  await db.exec(`grant truncate on public.profile_deletion_events to authenticated`)
  s = await summary(VERIFY095)
  s.bad.some((c) => /aucun TRUNCATE\/REFERENCES\/TRIGGER anon\/authenticated/.test(c)) ? ok("table 093 : TRUNCATE rendu à authenticated → verify 095 en échec") : ko("table 093 TRUNCATE authenticated : " + JSON.stringify(s))
  await db.exec(`revoke truncate on public.profile_deletion_events from authenticated`)
  {
    await db.exec(`grant maintain on public.profile_identity_blocklist to anon`)
    s = await summary(VERIFY)
    s.bad.some((c) => /aucun MAINTAIN/.test(c)) ? ok("table 093 : MAINTAIN rendu à anon → verify 096 en échec") : ko("table 093 MAINTAIN anon : " + JSON.stringify(s))
    await db.exec(`revoke maintain on public.profile_identity_blocklist from anon`)
  }
  s = await summary(VERIFY095)
  s.ok === 8 ? ok("retour à l'état prod : verify 095 8/8") : ko("retour : " + JSON.stringify(s))
  await db.close()
}

console.log(fails === 0 ? "\nTOUS LES CONTRÔLES SONT OK" : `\n${fails} ÉCHEC(S)`)
