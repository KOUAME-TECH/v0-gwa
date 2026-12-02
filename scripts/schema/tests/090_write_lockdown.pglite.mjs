// Simulation PGlite de 090 (+ rollback) sur un schéma qui reproduit les grants, policies, trigger et fonctions prod (02/12/2026).
// Usage : npm i --no-save @electric-sql/pglite && node scripts/schema/tests/090_write_lockdown.pglite.mjs
import { PGlite } from "@electric-sql/pglite"
import { readFileSync } from "node:fs"
import { createHash } from "node:crypto"
const W = new URL("../", import.meta.url).pathname
const db = new PGlite()
const ok = (m) => console.log("OK  ", m)
const ko = (m) => { console.log("FAIL", m); process.exitCode = 1 }
const sql090 = readFileSync(W + "090_write_lockdown_admin_audit_factoring.sql", "utf8")
const sqlRb = readFileSync(W + "090_write_lockdown_admin_audit_factoring.rollback.sql", "utf8")
const sqlVerify = readFileSync(W + "tests/090_write_lockdown_verify.sql", "utf8")
async function as(role, uid, sql) {
  const claims = JSON.stringify({ role, sub: uid })
  await db.exec(`reset role; select set_config('request.jwt.claims', '${claims}', false); select set_config('request.jwt.claim.role', '${role}', false); set role ${role};`)
  try { return await db.query(sql) } finally { await db.exec("reset role; select set_config('request.jwt.claims', '', false); select set_config('request.jwt.claim.role', '', false)") }
}
async function denied(role, uid, sql, label) {
  try { await as(role, uid, sql); ko(`${role} : ${label} a réussi`) }
  catch (e) { /permission denied/.test(e.message) ? ok(`${role} : ${label} → permission denied`) : ko(`${role} : ${label} → autre erreur : ${e.message}`) }
}
async function allowed(role, uid, sql, label) {
  try { await as(role, uid, sql); ok(`${role} : ${label}`) } catch (e) { ko(`${role} : ${label} refusé : ${e.message}`) }
}
const A = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", B = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"

await db.exec(`
create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
grant usage on schema public to anon, authenticated, service_role;
create schema auth; grant usage on schema auth to anon, authenticated, service_role;
create function auth.uid() returns uuid language sql stable as $$ select nullif(nullif(current_setting('request.jwt.claims', true),'')::jsonb->>'sub','')::uuid $$;
create function auth.role() returns text language sql stable as $$ select nullif(current_setting('request.jwt.claims', true),'')::jsonb->>'role' $$;

create table public.admin_roles(id uuid primary key default gen_random_uuid(), user_id uuid unique not null, role text not null, is_active boolean default true);
create table public.audit_logs(id uuid primary key default gen_random_uuid(), user_id uuid, action text, created_at timestamptz default now());
create table public.factoring_requests(id uuid primary key default gen_random_uuid(), requester_id uuid not null, amount_fcfa numeric, status text default 'pending');
alter table public.admin_roles enable row level security; alter table public.audit_logs enable row level security; alter table public.factoring_requests enable row level security;
create policy admin_roles_select_own on public.admin_roles for select to authenticated using ((select auth.uid()) = user_id and is_active = true);
create policy "Admins can read audit logs" on public.audit_logs for select to authenticated using (exists (select 1 from public.admin_roles ar where ar.user_id = (select auth.uid()) and ar.is_active = true));
create policy factoring_select_own on public.factoring_requests for select using ((select auth.uid()) = requester_id);
create policy factoring_insert_own on public.factoring_requests for insert with check ((select auth.uid()) = requester_id);

-- Grants prod (02/12/2026), reproduits à l'identique
revoke all on public.admin_roles, public.audit_logs, public.factoring_requests from public;
grant all on public.admin_roles to anon, authenticated, service_role;
grant select, truncate, references, trigger, maintain on public.audit_logs to anon, authenticated;
grant all on public.audit_logs to service_role;
grant select, update, delete, truncate, references, trigger, maintain on public.factoring_requests to anon, authenticated;
grant all on public.factoring_requests to service_role;

-- Trigger prod : INSERT sur factoring_requests réservé au service_role
create function public.protect_factoring_insert() returns trigger language plpgsql security definer set search_path to 'public' as $f$
declare jwt_role text := coalesce(current_setting('request.jwt.claim.role', true), auth.role());
begin if jwt_role = 'service_role' then return new; end if; raise exception 'factoring_insert_service_only' using errcode = '42501'; end $f$;
create trigger trg_protect_factoring_insert before insert on public.factoring_requests for each row execute function public.protect_factoring_insert();

-- Fonction prod : promote_to_admin, SECURITY DEFINER, propriétaire postgres, EXECUTE service_role seul
create function public.promote_to_admin(p_user text, p_role text) returns void language plpgsql security definer set search_path to 'public' as $f$
begin insert into public.admin_roles(user_id, role) values (p_user::uuid, p_role) on conflict (user_id) do update set role = excluded.role, is_active = true; end $f$;
revoke all on function public.promote_to_admin(text,text) from public; grant execute on function public.promote_to_admin(text,text) to service_role;
-- Fonction témoin (hypothétique) : definer exécutable par authenticated, qui écrit audit_logs → doit continuer de marcher
create function public.test_definer_audit(p_action text) returns void language plpgsql security definer set search_path to 'public' as $f$
begin insert into public.audit_logs(user_id, action) values (auth.uid(), p_action); end $f$;
revoke all on function public.test_definer_audit(text) from public; grant execute on function public.test_definer_audit(text) to authenticated;

insert into public.admin_roles(user_id, role) values ('${A}', 'admin');
insert into public.audit_logs(user_id, action) values ('${A}', 'seed');
select set_config('request.jwt.claim.role', 'service_role', false);
insert into public.factoring_requests(requester_id, amount_fcfa) values ('${B}', 1000);
select set_config('request.jwt.claim.role', '', false);
`)
const aclOf = async () => (await db.query(`select relname, relacl::text acl from pg_class where oid in ('public.admin_roles'::regclass,'public.audit_logs'::regclass,'public.factoring_requests'::regclass) order by 1`)).rows
const grantsOf = async () => (await db.query(`select c.relname, pg_get_userbyid(a.grantee) g, a.privilege_type p from pg_class c, lateral aclexplode(c.relacl) a where c.oid in ('public.admin_roles'::regclass,'public.audit_logs'::regclass,'public.factoring_requests'::regclass) order by 1,2,3`)).rows
const before = await aclOf(), beforeGrants = await grantsOf()
console.log("ACL avant :", JSON.stringify(before))

console.log("— État prod actuel (avant 090) : les grants existent, seule la RLS protège —")
// avant 090 : INSERT passe le privilège ; RLS sans policy d'écriture → "row-level security", pas "permission denied"
try { await as("authenticated", A, `insert into public.admin_roles(user_id, role) values ('${B}', 'super_admin')`); ko("INSERT admin_roles passé avant 090 ?!") }
catch (e) { /row-level security/.test(e.message) ? ok("avant : INSERT admin_roles bloqué par la RLS seule (" + e.message.slice(0, 60) + ")") : ko("avant : " + e.message) }
// TRUNCATE n'est pas soumis à la RLS : seul le privilège protège → ouvert avant 090
await allowed("authenticated", A, `truncate public.audit_logs`, "TRUNCATE audit_logs (AVANT 090 : ouvert, la RLS ne le protège pas)")
await db.exec(`insert into public.audit_logs(user_id, action) values ('${A}', 'seed')`)

console.log("— Application de 090 (deux fois : idempotence) —")
await db.exec(sql090); await db.exec(sql090)
ok("090 appliquée deux fois sans erreur")
const after = await aclOf()
console.log("ACL après :", JSON.stringify(after))

for (const role of ["anon", "authenticated"]) {
  const u = role === "anon" ? null : A
  for (const [t, ins] of [["admin_roles", `insert into public.admin_roles(user_id, role) values ('${B}', 'super_admin')`], ["audit_logs", `insert into public.audit_logs(user_id, action) values ('${A}', 'x')`], ["factoring_requests", `insert into public.factoring_requests(requester_id, amount_fcfa) values ('${A}', 1)`]]) {
    await denied(role, u, ins, `INSERT ${t}`)
    await denied(role, u, `update public.${t} set id = id`, `UPDATE ${t}`)
    await denied(role, u, `delete from public.${t}`, `DELETE ${t}`)
    await denied(role, u, `truncate public.${t}`, `TRUNCATE ${t}`)
  }
}
await denied("authenticated", A, `update public.admin_roles set role = 'super_admin' where user_id = '${A}' returning 1`, "UPDATE admin_roles (auto-promotion)")
// colonne par colonne : aucun privilège de colonne résiduel
const colp = (await db.query(`select count(*)::int n from pg_attribute a where a.attrelid in ('public.admin_roles'::regclass,'public.audit_logs'::regclass,'public.factoring_requests'::regclass) and a.attacl is not null`)).rows[0].n
colp === 0 ? ok("aucun privilège au niveau colonne") : ko("privilèges colonne : " + colp)

console.log("— Ce qui doit continuer de marcher —")
const own = await as("authenticated", A, `select role from public.admin_roles`)
own.rows.length === 1 ? ok("authenticated : SELECT de sa propre ligne admin_roles (RLS own) → 1 ligne") : ko("select own admin_roles : " + own.rows.length)
const aud = await as("authenticated", A, `select count(*)::int n from public.audit_logs`)
aud.rows[0].n >= 1 ? ok("authenticated admin : lit audit_logs via la policy admins (n=" + aud.rows[0].n + ")") : ko("lecture audit_logs admin")
const aud2 = await as("authenticated", B, `select count(*)::int n from public.audit_logs`)
aud2.rows[0].n === 0 ? ok("authenticated non admin : 0 ligne audit_logs (RLS)") : ko("fuite audit_logs")
const fr = await as("authenticated", B, `select count(*)::int n from public.factoring_requests`)
fr.rows[0].n === 1 ? ok("authenticated : SELECT de ses demandes factoring (RLS own)") : ko("select factoring own")
await allowed("service_role", null, `insert into public.admin_roles(user_id, role) values ('${B}', 'support')`, "INSERT admin_roles")
await allowed("service_role", null, `update public.admin_roles set is_active = false where user_id = '${B}'`, "UPDATE admin_roles")
await allowed("service_role", null, `insert into public.audit_logs(user_id, action) values ('${A}', 'svc')`, "INSERT audit_logs")
await allowed("service_role", null, `insert into public.factoring_requests(requester_id, amount_fcfa) values ('${A}', 5000)`, "INSERT factoring_requests (trigger service_role OK)")
await allowed("service_role", null, `update public.factoring_requests set status = 'approved' where requester_id = '${A}'`, "UPDATE factoring_requests")
await allowed("service_role", null, `delete from public.factoring_requests where requester_id = '${A}'`, "DELETE factoring_requests")
await allowed("service_role", null, `delete from public.admin_roles where user_id = '${B}'`, "DELETE admin_roles")
await allowed("service_role", null, `select public.promote_to_admin('${B}', 'support')`, "promote_to_admin() (SECURITY DEFINER, propriétaire postgres)")
await db.query(`delete from public.admin_roles where user_id = '${B}'`)
await denied("authenticated", A, `select public.promote_to_admin('${B}', 'super_admin')`, "EXECUTE promote_to_admin (déjà fermé)")
await allowed("authenticated", A, `select public.test_definer_audit('via_definer')`, "fonction SECURITY DEFINER propriétaire postgres : écrit audit_logs malgré le REVOKE")
const w = (await db.query(`select count(*)::int n from public.audit_logs where action = 'via_definer'`)).rows[0].n
w === 1 ? ok("la ligne écrite par la fonction definer est bien présente") : ko("ligne definer absente")

console.log("— Script de vérification (lecture seule) —")
const stmts = sqlVerify.split(/;\s*\n/).map((s) => s.replace(/^(\s*--.*\n)+/gm, "").trim()).filter(Boolean)
const res = []
for (const s of stmts) { const r = await db.query(s); res.push({ cols: r.fields.map((f) => f.name).join(','), rows: r.rows }) }
const q = (cols) => res.find((r) => r.cols === cols).rows
const open = q('writes_open_to_anon_authenticated')[0].writes_open_to_anon_authenticated, kept = q('service_role_privileges_kept')[0].service_role_privileges_kept
Number(open) === 0 ? ok("verify §2 : écritures ouvertes à anon/authenticated = 0") : ko("verify §2 = " + open)
Number(kept) === 15 ? ok("verify §3 : service_role garde 15/15 privilèges") : ko("verify §3 = " + kept)
const pub = res.find((r) => r.cols === 'relname,privilege_type'); pub && pub.rows.length === 0 ? ok("verify §4 : aucun droit PUBLIC / colonne") : ko("verify §4 : " + JSON.stringify(pub))
const fnrow = q('fn,prosecdef,owner,search_path_cfg,owner_can_write,executable_by_clients').find((r) => r.fn.startsWith("promote_to_admin"))
fnrow && fnrow.prosecdef && fnrow.owner_can_write && !fnrow.executable_by_clients ? ok("verify §7 : promote_to_admin definer, propriétaire écrit, EXECUTE fermé aux clients") : ko("verify §7 " + '?')
q('relname,tgname,fn').length === 1 && q('relname,tgname,fn')[0].tgname === "trg_protect_factoring_insert" ? ok("verify §8 : 1 trigger applicatif attendu") : ko("verify §8 " + '?')

console.log("— Rollback —")
await db.exec(sqlRb); await db.exec(sqlRb)
ok("rollback appliqué deux fois sans erreur")
const rb = await aclOf(), rbGrants = await grantsOf()
JSON.stringify(rb) === JSON.stringify(before) ? ok("ACL (texte) strictement identiques à l'état prod d'avant 090") : ko("ACL différentes : " + JSON.stringify(rb))
JSON.stringify(rbGrants) === JSON.stringify(beforeGrants) ? ok(`grants (aclexplode, ${rbGrants.length} lignes) identiques avant / après rollback`) : ko("grants différents après rollback")
const vr = (await db.query(stmts.find((x) => /writes_open_to_anon_authenticated/.test(x)))).rows[0].writes_open_to_anon_authenticated
Number(vr) === 16 ? ok("verify §2 après rollback = 16 (état d'origine)") : ko("verify §2 après rollback = " + vr)
await allowed("authenticated", A, `truncate public.audit_logs`, "TRUNCATE audit_logs rouvert par le rollback (état d'origine)")

console.log("— Réapplication après rollback —")
await db.exec(sql090)
JSON.stringify(await aclOf()) === JSON.stringify(after) ? ok("090 réappliquée : ACL identiques à la première application") : ko("ACL différentes après réapplication")
console.log("— Grant de colonne résiduel : le REVOKE table l'emporte aussi sur les colonnes —")
await db.exec(sqlRb) // retour à l'état d'origine
await db.exec(`grant insert (role) on public.admin_roles to anon`)
await db.exec(sql090)
;(await db.query(`select has_any_column_privilege('anon','public.admin_roles','INSERT') p`)).rows[0].p === false ? ok("090 retire aussi le grant de colonne INSERT (role)") : ko("grant de colonne résiduel")
console.log("— Garde-fou : service_role amputé → 090 échoue et rien n'est appliqué —")
await db.exec(sqlRb)
await db.exec(`revoke truncate on public.audit_logs from service_role`)
const pre = JSON.stringify(await aclOf())
try { await db.exec(sql090); ko("090 aurait dû échouer") } catch (e) { /service_role a perdu TRUNCATE/.test(e.message) ? ok("090 échoue : " + e.message) : ko(e.message) }
await db.exec("rollback")
JSON.stringify(await aclOf()) === pre ? ok("aucun REVOKE conservé (transaction annulée)") : ko("état modifié malgré l'échec")
await db.exec(`grant truncate on public.audit_logs to service_role`)
await db.exec(sql090)
const h = (s) => createHash("sha256").update(s).digest("hex")
console.log("sha256 090 :", h(sql090), "\nsha256 rollback :", h(sqlRb), "\nsha256 verify :", h(sqlVerify))
console.log(process.exitCode ? "ÉCHEC" : "TOUS LES TESTS OK")
