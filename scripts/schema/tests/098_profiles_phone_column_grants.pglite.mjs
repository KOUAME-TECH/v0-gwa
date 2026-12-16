// Simulation PGlite de 098 (+ rollback) : droits de public.profiles et public.profiles_self_pii relevés en prod
// (lecture seule) le 16/12/2026, trigger 086 reproduit (extrait : téléphone), RLS profiles (policies prod).
// Usage : npm i --no-save @electric-sql/pglite && node scripts/schema/tests/098_profiles_phone_column_grants.pglite.mjs
import { PGlite } from "@electric-sql/pglite"
import { readFileSync } from "node:fs"
const W = new URL("../", import.meta.url).pathname
let fails = 0
const ok = (m) => console.log("OK  ", m)
const ko = (m) => { console.log("FAIL", m); fails++; process.exitCode = 1 }
const eq = (label, a, b) => (JSON.stringify(a) === JSON.stringify(b) ? ok(label) : ko(`${label}\n  attendu ${JSON.stringify(b)}\n  obtenu  ${JSON.stringify(a)}`))
const rd = (p) => readFileSync(W + p, "utf8")
const UP = rd("098_profiles_phone_column_grants.sql")
const DOWN = rd("098_profiles_phone_column_grants.rollback.sql")
const VERIFY = rd("tests/098_profiles_phone_column_grants_verify.sql")
const U1 = "11111111-1111-4111-8111-111111111111"

const db = new PGlite()
async function as(role, sql, uid = U1) {
  await db.exec(`reset role; select set_config('request.jwt.claims', '${JSON.stringify({ sub: uid, role })}', false); set role ${role};`)
  try { return await db.query(sql) } finally { await db.exec("reset role; select set_config('request.jwt.claims', '', false);") }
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
    select c.relname::text as rel, coalesce(array_to_string(c.relacl, ' '), '') as acl,
      (select coalesce(string_agg(a.attname || '=' || a.attacl::text, ' ' order by a.attnum), '')
         from pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped and a.attacl is not null) as cols
    from pg_class c where c.oid in ('public.profiles'::regclass, 'public.profiles_self_pii'::regclass) order by 1`)
  return JSON.stringify(r.rows)
}
async function verifySection(idx) {
  const res = await db.exec(VERIFY)
  return res[idx].rows
}
async function phoneOf() {
  return (await db.query(`select phone, phone_verified from public.profiles where id = '${U1}'`)).rows[0]
}

await db.exec(`
create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
grant usage on schema public to anon, authenticated, service_role;
create schema auth;
create function auth.uid() returns uuid language sql stable as $$ select nullif(nullif(current_setting('request.jwt.claims', true),'')::jsonb->>'sub','')::uuid $$;
create table public.profiles(
  id uuid primary key, email text, full_name text, phone text, user_type text, country text, city text, address text,
  avatar_url text, bio text, linked_email text, phone_verified boolean not null default false, phone_linked_at timestamptz,
  onboarding_completed_at timestamptz, profile_completion_pct int, auth_method text, latitude double precision,
  longitude double precision, updated_at timestamptz default now(), created_at timestamptz default now());
alter table public.profiles enable row level security;
create policy profiles_select_all on public.profiles for select using (true);
create policy profiles_update_own on public.profiles for update using ((select auth.uid()) = id);
create policy profiles_insert_own on public.profiles for insert with check ((select auth.uid()) = id);
create policy profiles_delete_own on public.profiles for delete using ((select auth.uid()) = id);
-- droits prod (16/12/2026) : authenticated=awd, service_role=arwdDxtm ; SELECT par colonne
grant insert, update, delete on public.profiles to authenticated;
grant all on public.profiles to service_role;
grant select (id, full_name, user_type, country, city, avatar_url, bio) on public.profiles to anon, authenticated;
grant select (email, phone, linked_email, address) on public.profiles to service_role;
-- hypothèse de test : SELECT sur les colonnes PII donné à authenticated pour rendre la vue profiles_self_pii
-- lisible et donc son chemin d'écriture exerçable (en prod, authenticated n'a pas SELECT sur profiles.phone).
grant select (email, phone, linked_email, address) on public.profiles to authenticated;
create view public.profiles_self_pii with (security_invoker = true) as
  select id, email, phone, linked_email, address from public.profiles where id = (select auth.uid());
grant select, insert, update, delete on public.profiles_self_pii to anon, authenticated;
grant all on public.profiles_self_pii to service_role;
-- trigger 086 (extrait : téléphone et champs privilégiés neutralisés pour une session membre)
create function public.protect_profile_privileged_fields() returns trigger language plpgsql set search_path to 'public','pg_temp' as $f$
declare
  v_claims text := nullif(current_setting('request.jwt.claims', true), '');
  v_jwt text := coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), case when v_claims is not null then v_claims::jsonb ->> 'role' end);
  v_member boolean := (current_user in ('anon','authenticated')) or coalesce(v_jwt in ('anon','authenticated'), false);
begin
  if not v_member then return new; end if;
  if tg_op = 'INSERT' then new.phone := null; new.phone_verified := false; new.phone_linked_at := null; return new; end if;
  new.phone := old.phone; new.phone_verified := old.phone_verified; new.phone_linked_at := old.phone_linked_at;
  return new;
end; $f$;
create trigger trg_0_protect_profile_privileged before insert or update on public.profiles for each row execute function public.protect_profile_privileged_fields();
insert into public.profiles(id, full_name, phone, phone_verified) values ('${U1}', 'A', '+2250000000001', true);
`)

const before = await snapshot()
{
  const rows = await verifySection(0)
  rows.every((r) => r.ok === true) ? ok(`verify avant : ${rows.length}/${rows.length} ok`) : ko("verify avant : " + JSON.stringify(rows))
}
await allowed("authenticated", `update public.profiles set phone = '+2250000000002' where id = '${U1}'`, "UPDATE phone accepté AVANT 098 (neutralisé par le trigger 086)")
eq("avant : téléphone inchangé grâce au trigger", await phoneOf(), { phone: "+2250000000001", phone_verified: true })
await allowed("authenticated", `update public.profiles_self_pii set linked_email = 'x' where id = '${U1}'`, "UPDATE via profiles_self_pii accepté AVANT 098")

await db.exec(UP); ok("098 appliquée")
await denied("authenticated", `update public.profiles set phone = '+2250000000002' where id = '${U1}'`, "UPDATE phone")
await denied("authenticated", `update public.profiles set phone_verified = false where id = '${U1}'`, "UPDATE phone_verified")
await denied("authenticated", `update public.profiles set phone_linked_at = now() where id = '${U1}'`, "UPDATE phone_linked_at")
await denied("authenticated", `update public.profiles set full_name = 'B', phone = '+2250000000003' where id = '${U1}'`, "UPDATE full_name + phone")
await denied("authenticated", `insert into public.profiles(id, phone) values ('${U1}', '+2250000000004')`, "INSERT avec phone")
await denied("authenticated", `update public.profiles_self_pii set phone = '+2250000000005' where id = '${U1}'`, "UPDATE phone via profiles_self_pii")
await denied("authenticated", `update public.profiles_self_pii set linked_email = 'y' where id = '${U1}'`, "UPDATE linked_email via profiles_self_pii")
await denied("anon", `update public.profiles_self_pii set phone = '+2250000000006'`, "UPDATE via profiles_self_pii")
await denied("authenticated", `delete from public.profiles_self_pii where id = '${U1}'`, "DELETE via profiles_self_pii")
eq("après : téléphone inchangé", await phoneOf(), { phone: "+2250000000001", phone_verified: true })

// flux légitimes avec la session membre (profil, inscription, onboarding, lieux)
await allowed("authenticated", `update public.profiles set full_name = 'B', bio = 'bio', city = 'Abidjan', country = 'CI', address = 'rue', updated_at = now() where id = '${U1}'`, "UPDATE profil (page profil)")
await allowed("authenticated", `update public.profiles set profile_completion_pct = 50, auth_method = 'phone', updated_at = now() where id = '${U1}'`, "UPDATE inscription")
await allowed("authenticated", `update public.profiles set onboarding_completed_at = now() where id = '${U1}'`, "UPDATE onboarding")
await allowed("authenticated", `update public.profiles set latitude = 5.3, longitude = -4.0, city = 'Abidjan' where id = '${U1}'`, "UPDATE lieux")
await allowed("authenticated", `update public.profiles set linked_email = 'a@example.com', email = 'a@example.com' where id = '${U1}'`, "UPDATE linked_email / email")
await allowed("authenticated", `select phone from public.profiles_self_pii`, "SELECT profiles_self_pii conservé")
await allowed("service_role", `update public.profiles set phone = '+2250000000007', phone_verified = true, phone_linked_at = now() where id = '${U1}'`, "service_role écrit le téléphone (verify-otp)")
await db.exec(`update public.profiles set phone = '+2250000000001' where id = '${U1}'`)
{
  const rows = await verifySection(1)
  const bad = rows.filter((r) => r.ok !== true)
  bad.length === 0 && rows.length === 8 ? ok(`verify après : ${rows.length}/8 ok`) : ko("verify après : " + JSON.stringify(rows))
}

await db.exec(UP); ok("098 rejouée sans erreur (idempotente)")
{
  const rows = await verifySection(1)
  rows.every((r) => r.ok === true) ? ok("verify après rejeu : 8/8 ok") : ko("verify après rejeu : " + JSON.stringify(rows))
}

await db.exec(DOWN); ok("rollback appliqué")
;(await snapshot()) === before ? ok("rollback : droits de table et de colonne identiques à l'état initial") : ko("rollback : état différent\n  avant " + before + "\n  après " + (await snapshot()))
await allowed("authenticated", `update public.profiles set phone = '+2250000000002' where id = '${U1}'`, "après rollback : UPDATE phone de nouveau accepté (état initial)")
await db.exec(UP); await db.exec(DOWN)
;(await snapshot()) === before ? ok("cycle 098 → rollback ×2 : état initial retrouvé") : ko("cycle : état différent")
await db.exec(DOWN); ok("rollback rejoué sans erreur (idempotent)")
;(await snapshot()) === before ? ok("rollback rejoué : état initial conservé") : ko("rollback rejoué : état différent")

console.log(fails === 0 ? "\nTOUS LES CONTRÔLES SONT OK" : `\n${fails} ÉCHEC(S)`)
await db.close()
