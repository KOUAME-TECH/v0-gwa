// Simulation PGlite de 093 (+ rollback) sur un schéma qui reproduit les éléments prod
// utiles (09/12/2026, lecture catalogue) : grants table/colonnes de profiles, trigger
// trg_0 (086), FK profiles.id → auth.users ON DELETE CASCADE, FK bloquantes (NO ACTION),
// default privileges (ALL pour service_role), audit_logs avec sa contrainte de sévérité prod,
// auth.sessions / auth.refresh_tokens, RLS products (policies prod), subscription_requests.
// Usage : npm i --no-save @electric-sql/pglite && node scripts/schema/tests/093_profile_soft_delete.pglite.mjs
import { PGlite } from "@electric-sql/pglite"
import { readFileSync } from "node:fs"
import { createHash } from "node:crypto"
const W = new URL("../", import.meta.url).pathname
const db = new PGlite()
const ok = (m) => console.log("OK  ", m)
const ko = (m) => { console.log("FAIL", m); process.exitCode = 1 }
const sql093 = readFileSync(W + "093_profile_soft_delete.sql", "utf8")
const sqlRb = readFileSync(W + "093_profile_soft_delete.rollback.sql", "utf8")
const sqlVerify = readFileSync(W + "tests/093_profile_soft_delete_verify.sql", "utf8")
async function as(role, uid, sql) {
  const claims = JSON.stringify({ role, sub: uid })
  await db.exec(`reset role; select set_config('request.jwt.claims', '${claims}', false); select set_config('request.jwt.claim.role', '${role}', false); set role ${role};`)
  try { return await db.query(sql) } finally { await db.exec("reset role; select set_config('request.jwt.claims', '', false); select set_config('request.jwt.claim.role', '', false)") }
}
async function denied(role, uid, sql, label) {
  try { await as(role, uid, sql); ko(`${role} : ${label} a réussi`) }
  catch (e) { /permission denied/.test(e.message) ? ok(`${role} : ${label} → permission denied`) : ko(`${role} : ${label} → autre erreur : ${e.message}`) }
}
const A = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa" // faux profil
const B = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb" // admin initiateur
const C = "cccccccc-cccc-cccc-cccc-cccccccccccc" // profil avec commande
const D = "dddddddd-dddd-dddd-dddd-dddddddddddd" // profil avec message (FK bloquante)
const E = "eeeeeeee-0000-4000-8000-000000000001" // profil supprimé puis réactivé
const F = "eeeeeeee-0000-4000-8000-000000000002" // profil avec demande d'abonnement

await db.exec(`
create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
grant usage on schema public to anon, authenticated, service_role;
create schema auth; grant usage on schema auth to service_role;
create table auth.users(id uuid primary key, email text);
-- auth.sessions / refresh_tokens (colonnes utiles prod ; refresh_tokens.user_id est varchar en prod)
create table auth.sessions(id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id) on delete cascade, created_at timestamptz default now());
create table auth.refresh_tokens(id bigserial primary key, token varchar, user_id varchar, revoked boolean default false, session_id uuid references auth.sessions(id) on delete cascade);
create function auth.uid() returns uuid language sql stable as $$ select nullif(nullif(current_setting('request.jwt.claims', true),'')::jsonb->>'sub','')::uuid $$;

create table public.profiles(
  id uuid primary key references auth.users(id) on delete cascade,
  email text, full_name text, phone text, user_type text, city text, address text, avatar_url text, bio text,
  is_verified boolean default false, is_suspended boolean default false, suspended_reason text, suspended_at timestamptz,
  suspended_by uuid references auth.users(id), onesignal_player_id text, coordonnees_gps text, rccm_numero text,
  president_name text, secretary_name text, commercial_contact text, linked_email text, phone_verified boolean default false,
  latitude double precision, longitude double precision, email_linked_at timestamptz, phone_linked_at timestamptz,
  created_at timestamptz default now(), updated_at timestamptz default now()
);
alter table public.profiles enable row level security;
create policy profiles_select_all on public.profiles for select using (true);
create policy profiles_update_own on public.profiles for update to authenticated using ((select auth.uid()) = id) with check ((select auth.uid()) = id);
create policy profiles_insert_own on public.profiles for insert to authenticated with check ((select auth.uid()) = id);
-- Grants prod : table INSERT/UPDATE/DELETE pour authenticated, SELECT par colonnes.
grant insert, update, delete on public.profiles to authenticated;
grant select (id, full_name, user_type, city, avatar_url, bio, is_verified, created_at) on public.profiles to anon, authenticated;
grant all on public.profiles to service_role;

-- trg_0 (086) reproduit (extrait : phone protégé)
create function public.protect_profile_privileged_fields() returns trigger language plpgsql set search_path to 'public','pg_temp' as $f$
declare
  v_claims text := nullif(current_setting('request.jwt.claims', true), '');
  v_jwt text := coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), case when v_claims is not null then v_claims::jsonb ->> 'role' end);
  v_member boolean := (current_user in ('anon','authenticated')) or coalesce(v_jwt in ('anon','authenticated'), false);
begin
  if not v_member then return new; end if;
  if tg_op = 'INSERT' then new.phone := null; new.is_suspended := false; return new; end if;
  new.phone := old.phone; new.is_suspended := old.is_suspended; new.suspended_reason := old.suspended_reason;
  return new;
end; $f$;
create trigger trg_0_protect_profile_privileged before insert or update on public.profiles for each row execute function public.protect_profile_privileged_fields();

create table public.feature_flags(name text primary key, is_active_public boolean, is_active_beta boolean, description text);
insert into public.feature_flags values ('factoring', false, false, null);
grant select on public.feature_flags to anon, authenticated; grant all on public.feature_flags to service_role;

create table public.orders(id uuid primary key default gen_random_uuid(), buyer_id uuid references public.profiles(id), seller_id uuid references public.profiles(id), status text default 'completed', created_at timestamptz default '2024-06-15');
create table public.financial_ledger(id uuid primary key default gen_random_uuid(), actor uuid, created_at timestamptz default now());
create table public.invoices(id uuid primary key default gen_random_uuid(), buyer_id uuid, seller_id uuid, created_at timestamptz default now());
create table public.withdrawal_requests(id uuid primary key default gen_random_uuid(), user_id uuid references public.profiles(id) on delete cascade, status text default 'paid', created_at timestamptz default now());
create table public.factoring_requests(id uuid primary key default gen_random_uuid(), requester_id uuid references public.profiles(id) on delete cascade, created_at timestamptz default now());
create table public.products(id uuid primary key default gen_random_uuid(), seller_id uuid references public.profiles(id) on delete cascade, status text default 'active'
  check (status in ('draft', 'active', 'paused', 'sold_out')));
-- RLS products : policies prod (lues le 09/12/2026)
alter table public.products enable row level security;
create policy products_select_public_or_owner on public.products for select using ((status = 'active') or ((select auth.uid()) = seller_id));
create policy products_insert_own on public.products for insert with check ((select auth.uid()) = seller_id);
create policy products_update_own on public.products for update using ((select auth.uid()) = seller_id);
create policy products_delete_own on public.products for delete using ((select auth.uid()) = seller_id);
grant select, insert, update, delete on public.products to authenticated;
create table public.disputes(id uuid primary key default gen_random_uuid(), order_id uuid, opened_by uuid references auth.users(id), status text default 'open');
-- audit_logs : définition prod (contrainte de sévérité info / warning / critical, FK user_id SET NULL)
create table public.audit_logs(
  id uuid primary key default gen_random_uuid(), action varchar not null, user_id uuid references auth.users(id) on delete set null,
  target_id uuid, target_type varchar, metadata jsonb default '{}'::jsonb, ip_address varchar, user_agent text,
  severity varchar default 'info', created_at timestamptz default now(),
  constraint audit_logs_severity_check check (((severity)::text = any ((array['info'::character varying, 'warning'::character varying, 'critical'::character varying])::text[])))
);
create table public.subscription_requests(id uuid primary key default gen_random_uuid(), user_id uuid references auth.users(id) on delete cascade, amount_fcfa integer, status text default 'pending', created_at timestamptz default '2025-03-01');
create table public.conversations(id uuid primary key default gen_random_uuid(), participant_1 uuid references public.profiles(id), participant_2 uuid references public.profiles(id));
create table public.escrow_transactions(id uuid primary key default gen_random_uuid(), order_id uuid, status text default 'released');
create table public.messages(id uuid primary key default gen_random_uuid(), sender_id uuid references public.profiles(id));
grant all on all tables in schema public to service_role;

insert into auth.users values ('${A}', 'a@x.test'), ('${B}', 'b@x.test'), ('${C}', 'c@x.test'), ('${D}', 'd@x.test'), ('${E}', 'e@x.test'), ('${F}', 'f@x.test');
insert into public.profiles(id, email, full_name, phone, city, bio, linked_email, phone_verified) values
  ('${A}', 'a@x.test', 'Faux Profil', '+2250700000001', 'Abidjan', 'bio', 'a2@x.test', true),
  ('${B}', 'b@x.test', 'Admin', null, null, null, null, false),
  ('${C}', 'c@x.test', 'Acheteur', null, null, null, null, false),
  ('${D}', 'd@x.test', 'Bavard', null, null, null, null, false),
  ('${E}', 'e@x.test', 'Erreur', null, null, null, null, false),
  ('${F}', 'f@x.test', 'Abonné', null, null, null, null, false);
insert into public.orders(buyer_id, seller_id) values ('${C}', '${B}');
insert into public.products(seller_id, status) values ('${A}', 'active'), ('${A}', 'draft');
insert into public.profiles(id, full_name) select 'ffffffff-ffff-ffff-ffff-ffffffffffff', 'Autre' where false;
insert into public.messages(sender_id) values ('${D}');
insert into public.conversations(participant_1, participant_2) values ('${D}', '${B}');
insert into public.products(seller_id, status) values ('${E}', 'active'), ('${C}', 'paused');
insert into public.subscription_requests(user_id, amount_fcfa) values ('${F}', 5000);
-- default privileges prod (pg_default_acl, rôle postgres, tables) : ALL pour anon, authenticated, service_role.
-- Posés après le schéma existant : ils ne s'appliquent qu'aux tables créées par 093.
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
`)

async function snapshot() {
  const q = async (s) => JSON.stringify((await db.query(s)).rows)
  return [
    await q(`select column_name, data_type from information_schema.columns where table_schema='public' and table_name='profiles' order by 1`),
    await q(`select tgname from pg_trigger where tgrelid='public.profiles'::regclass and not tgisinternal order by 1`),
    await q(`select proname from pg_proc where pronamespace='public'::regnamespace order by 1`),
    await q(`select conname from pg_constraint where conrelid='public.profiles'::regclass order by 1`),
    await q(`select indexname from pg_indexes where schemaname='public' order by 1`),
    await q(`select to_regclass('public.profile_deletion_requests')::text t, to_regclass('public.profile_deletion_holds')::text h`),
    await q(`select * from public.feature_flags order by name`),
    await q(`select grantee, privilege_type from information_schema.role_table_grants where table_schema='public' and table_name='profiles' order by 1,2`),
    await q(`select grantee, column_name, privilege_type from information_schema.column_privileges where table_schema='public' and table_name='profiles' and grantee in ('anon','authenticated') order by 1,2,3`),
    await q(`select polrelid::regclass::text t, polname, polpermissive, polcmd from pg_policy order by 1,2`),
  ].join("\n")
}
const verifyRows = async () => (await db.query(sqlVerify)).rows

const before = await snapshot()
console.log("— Avant 093 : verify —")
{
  const r = await verifyRows()
  r.find((x) => x.check === "columns").value === "0" ? ok("verify avant : 0 colonne") : ko("verify avant : colonnes présentes")
  r.find((x) => x.check === "flag_profile_deletion_off").value === "absent" ? ok("verify avant : drapeau absent") : ko("drapeau présent")
}

console.log("— Application 093 —")
await db.exec(sql093)
{
  const r = await verifyRows()
  const bad = r.filter((x) => !x.ok)
  bad.length === 0 ? ok(`verify après 093 : ${r.length}/${r.length} ok`) : ko("verify après 093 : " + JSON.stringify(bad))
}

console.log("— Membres : colonnes de suppression ni lisibles ni modifiables —")
await denied("authenticated", A, `select deleted_at from public.profiles where id = '${A}'`, "SELECT deleted_at")
await denied("anon", null, `select moderation_flag from public.profiles`, "SELECT moderation_flag")
await as("authenticated", A, `update public.profiles set deleted_at = now(), moderation_flag = 'fake_profile', deletion_reason = 'moi-même' where id = '${A}'`)
{
  const r = (await db.query(`select deleted_at, moderation_flag, deletion_reason from public.profiles where id = '${A}'`)).rows[0]
  r.deleted_at === null && r.moderation_flag === null && r.deletion_reason === null ? ok("UPDATE membre des colonnes 093 neutralisé par trg_1") : ko("membre a écrit les colonnes 093 : " + JSON.stringify(r))
}
await denied("authenticated", A, `select * from public.profile_deletion_requests`, "SELECT profile_deletion_requests")
await denied("authenticated", A, `insert into public.profile_deletion_requests(target_user_id, kind, reason_code, initiated_by) values ('${A}', 'hard', 'fake_profile', '${A}')`, "INSERT profile_deletion_requests")
await denied("authenticated", A, `select * from public.profile_deletion_holds`, "SELECT profile_deletion_holds")
await denied("authenticated", A, `select public.gwa_soft_delete_profile('${A}', '${A}', 'fake_profile', 'gwa')`, "EXECUTE soft_delete")
await denied("anon", null, `select public.gwa_profile_has_accounting('${A}')`, "EXECUTE has_accounting")
await denied("authenticated", A, `select public.gwa_profile_deletion_blockers('${A}')`, "EXECUTE blockers")

console.log("— Barème de conservation (avis Juridique 09/12/2026) —")
const one = async (q) => (await as("service_role", null, q)).rows[0].v
String(await one(`select public.gwa_accounting_retention_until(2026)::text v`)).startsWith("2036-12-31") ? ok("écriture 2026 → conservée jusqu'au 31/12/2036") : ko("barème 10 ans")
String(await one(`select public.gwa_accounting_retention_until(2024)::text v`)).startsWith("2034-12-31") ? ok("écriture 2024 → 31/12/2034") : ko("barème 2024")
;(await one(`select public.gwa_deletion_grace_days('gwa') v`)) === 30 && (await one(`select public.gwa_deletion_grace_days('user') v`)) === 14 ? ok("grâce : 30 j (GWA) / 14 j (utilisateur)") : ko("grâce")
String(await one(`select public.gwa_profile_accounting_retention_until('${C}')::text v`)).startsWith("2034-12-31") ? ok("profil C (commande 2024) → 31/12/2034") : ko("retention C")
;(await one(`select public.gwa_profile_accounting_retention_until('${A}') v`)) === null ? ok("profil sans écriture → aucune conservation comptable") : ko("retention A")

console.log("— service_role : comptabilité, gels, suppression logique —")
;(await one(`select public.gwa_profile_has_accounting('${C}') v`)) === true ? ok("has_accounting(C) = true (commande)") : ko("has_accounting(C)")
;(await one(`select public.gwa_profile_has_accounting('${A}') v`)) === false ? ok("has_accounting(A) = false") : ko("has_accounting(A)")
;(await one(`select cardinality(public.gwa_profile_deletion_blockers('${A}')) v`)) === 0 ? ok("A : aucun blocage") : ko("blockers(A)")
// blocages : commande en cours, litige, séquestre, retrait, gel manuel
await db.exec(`insert into public.orders(id, buyer_id, seller_id, status) values ('99999999-9999-9999-9999-999999999991', '${D}', '${B}', 'shipped')`)
;(await one(`select 'ORDER_IN_PROGRESS' = any(public.gwa_profile_deletion_blockers('${D}')) v`)) ? ok("commande en cours → ORDER_IN_PROGRESS") : ko("order in progress")
await db.exec(`insert into public.disputes(order_id, opened_by, status) values ('99999999-9999-9999-9999-999999999991', '${B}', 'open')`)
;(await one(`select 'OPEN_DISPUTE' = any(public.gwa_profile_deletion_blockers('${D}')) v`)) ? ok("litige ouvert → OPEN_DISPUTE") : ko("dispute")
await db.exec(`insert into public.escrow_transactions(order_id, status) values ('99999999-9999-9999-9999-999999999991', 'held')`)
;(await one(`select 'ESCROW_OR_PAYOUT_PENDING' = any(public.gwa_profile_deletion_blockers('${D}')) v`)) ? ok("séquestre non libéré → ESCROW_OR_PAYOUT_PENDING") : ko("escrow")
await db.exec(`insert into public.withdrawal_requests(user_id, status) values ('${C}', 'pending')`)
;(await one(`select 'ESCROW_OR_PAYOUT_PENDING' = any(public.gwa_profile_deletion_blockers('${C}')) v`)) ? ok("retrait en attente → ESCROW_OR_PAYOUT_PENDING") : ko("withdrawal")
await as("service_role", null, `insert into public.profile_deletion_holds(target_user_id, hold_type, placed_by) values ('${A}', 'artci', '${B}')`)
;(await one(`select 'MANUAL_HOLD' = any(public.gwa_profile_deletion_blockers('${A}')) v`)) ? ok("gel manuel (ARTCI) → MANUAL_HOLD") : ko("hold")
try { await as("service_role", null, `insert into public.profile_deletion_holds(target_user_id, hold_type, placed_by) values ('${A}', 'artci', '${B}')`); ko("2e gel actif identique accepté") } catch (e) { /uq_profile_deletion_holds_active|duplicate/.test(e.message) ? ok("un seul gel actif par type") : ko(e.message) }
await as("service_role", null, `update public.profile_deletion_holds set released_by = '${B}', released_at = now() where target_user_id = '${A}'`)
;(await one(`select cardinality(public.gwa_profile_deletion_blockers('${A}')) v`)) === 0 ? ok("gel levé → plus de blocage") : ko("hold release")

try { await as("service_role", null, `select public.gwa_soft_delete_profile('${A}', '${B}', 'texte libre avec PII', 'gwa')`); ko("motif libre accepté") } catch (e) { /REASON_CODE_INVALID/.test(e.message) ? ok("motif libre refusé : seuls les codes neutres") : ko(e.message) }
try { await as("service_role", null, `select public.gwa_soft_delete_profile('eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', '${B}', 'fake_profile', 'gwa')`); ko("profil inconnu accepté") } catch (e) { /PROFILE_NOT_FOUND/.test(e.message) ? ok("profil inconnu → PROFILE_NOT_FOUND") : ko(e.message) }
const g1 = await one(`select public.gwa_soft_delete_profile('${A}', '${B}', 'fake_profile', 'gwa') v`)
const a1 = (await db.query(`select * from public.profiles where id = '${A}'`)).rows[0]
a1.email === "a@x.test" && a1.phone === "+2250700000001" && a1.full_name === "Faux Profil" ? ok("suppression logique : AUCUNE anonymisation pendant la grâce") : ko("identité modifiée : " + JSON.stringify(a1))
a1.is_suspended === true && a1.deleted_at && a1.moderation_flag === "fake_profile" && a1.suspended_by === null && a1.deletion_reason === "fake_profile" ? ok("profil suspendu, deleted_at posé, motif = code neutre, suspended_by NULL") : ko("soft delete incomplet : " + JSON.stringify(a1))
;(await db.query(`select count(*)::int n from public.products where seller_id = '${A}' and status = 'paused'`)).rows[0].n === 1 && (await db.query(`select count(*)::int n from public.products where seller_id = '${A}' and status = 'draft'`)).rows[0].n === 1 ? ok("annonces actives retirées (pause), brouillons intacts") : ko("annonces")
Math.round((new Date(g1) - new Date(a1.deleted_at)) / 86400000) === 30 ? ok("fin de grâce = deleted_at + 30 jours (origine GWA)") : ko("grâce " + g1)
try { await as("service_role", null, `select public.gwa_soft_delete_profile('${A}', '${C}', 'user_request', 'user')`); ko("origine user choisie par un tiers acceptée") } catch (e) { /USER_ORIGIN_REQUIRES_SELF/.test(e.message) ? ok("origine « user » (14 j) refusée si l'acteur n'est pas le titulaire") : ko(e.message) }
const g2 = await one(`select public.gwa_soft_delete_profile('${A}', '${A}', 'user_request', 'user') v`)
const a2 = (await db.query(`select deleted_at, deleted_by, deletion_reason from public.profiles where id = '${A}'`)).rows[0]
String(a2.deleted_at) === String(a1.deleted_at) && a2.deleted_by === B && a2.deletion_reason === "fake_profile" ? ok("2e appel idempotent (date, auteur, motif inchangés)") : ko("2e appel a modifié l'état")
Math.round((new Date(g2) - new Date(a2.deleted_at)) / 86400000) === 14 ? ok("origine « user » par le titulaire lui-même → grâce 14 jours") : ko("grâce user")
try { await as("service_role", null, `insert into public.profile_deletion_requests(target_user_id, kind, origin, reason_code, initiated_by) values ('${C}', 'soft', 'user', 'user_request', '${B}')`); ko("journal : origine user par un tiers acceptée") } catch (e) { /user_origin_self/.test(e.message) ? ok("journal : origine « user » exige initiateur = cible (contrainte)") : ko(e.message) }

console.log("— audit_logs : contrainte de sévérité prod (QA P0) —")
try { await as("service_role", null, `insert into public.audit_logs(action, user_id, target_id, target_type, severity) values ('soft_delete', '${B}', '${A}', 'profile', 'high')`); ko("severity 'high' acceptée") } catch (e) { /audit_logs_severity_check/.test(e.message) ? ok("severity 'high' → 23514 audit_logs_severity_check (comme en prod)") : ko(e.message) }
for (const sev of ["warning", "critical"]) {
  await as("service_role", null, `insert into public.audit_logs(action, user_id, target_id, target_type, metadata, severity) values ('soft_delete', '${B}', '${A}', 'profile', '{"reason_code":"fake_profile"}', '${sev}')`)
}
;(await db.query(`select count(*)::int n from public.audit_logs where severity in ('warning', 'critical')`)).rows[0].n === 2 ? ok("severity 'warning' et 'critical' (valeurs écrites par le code) acceptées") : ko("audit warning/critical")

console.log("— Sessions : révocation après le ban (QA P1) —")
await db.exec(`insert into auth.sessions(id, user_id) values ('0a000000-0000-4000-8000-00000000000a', '${A}'), ('0b000000-0000-4000-8000-00000000000b', '${B}');
  insert into auth.refresh_tokens(token, user_id, session_id) values ('t-a1', '${A}', '0a000000-0000-4000-8000-00000000000a'), ('t-a2', '${A}', null), ('t-b1', '${B}', '0b000000-0000-4000-8000-00000000000b');`)
await denied("authenticated", A, `select public.gwa_revoke_user_sessions('${A}')`, "EXECUTE revoke_user_sessions")
;(await one(`select public.gwa_revoke_user_sessions('${A}') v`)) === 1 ? ok("révocation : 1 session supprimée") : ko("révocation count")
{
  const r = (await db.query(`select (select count(*) from auth.sessions where user_id = '${A}')::int sa, (select count(*) from auth.refresh_tokens where user_id = '${A}')::int ta, (select count(*) from auth.sessions where user_id = '${B}')::int sb, (select count(*) from auth.refresh_tokens where user_id = '${B}')::int tb`)).rows[0]
  r.sa === 0 && r.ta === 0 && r.sb === 1 && r.tb === 1 ? ok("sessions et refresh tokens de la cible supprimés (y compris sans session), autres comptes intacts") : ko("révocation : " + JSON.stringify(r))
}
;(await one(`select public.gwa_revoke_user_sessions('${A}') v`)) === 0 ? ok("révocation idempotente") : ko("révocation 2")

console.log("— Garde central : un membre supprimé ne réécrit plus ses annonces (access token encore valide) —")
await denied("anon", null, `select public.gwa_current_member_blocked()`, "EXECUTE current_member_blocked (anon)")
;(await as("authenticated", A, `select public.gwa_current_member_blocked() v`)).rows[0].v === true ? ok("A supprimé : gwa_current_member_blocked() = true") : ko("A non bloqué")
;(await as("authenticated", C, `select public.gwa_current_member_blocked() v`)).rows[0].v === false ? ok("C actif : gwa_current_member_blocked() = false") : ko("C bloqué")
{
  const r = await as("authenticated", A, `update public.products set status = 'active' where seller_id = '${A}' returning id`)
  const st = (await db.query(`select count(*)::int n from public.products where seller_id = '${A}' and status = 'active'`)).rows[0].n
  r.rows.length === 0 && st === 0 ? ok("A : remise en active de ses annonces refusée (0 ligne, policy RESTRICTIVE)") : ko("A a réactivé une annonce")
}
try { await as("authenticated", A, `insert into public.products(seller_id, status) values ('${A}', 'active')`); ko("A a créé une annonce") } catch (e) { /row-level security/.test(e.message) ? ok("A : nouvelle annonce refusée (RLS)") : ko(e.message) }
{
  const r = await as("authenticated", A, `delete from public.products where seller_id = '${A}' returning id`)
  r.rows.length === 0 ? ok("A : suppression d'annonce refusée (preuves conservées pendant la grâce)") : ko("A a supprimé une annonce")
}
{
  const r = await as("authenticated", C, `update public.products set status = 'active' where seller_id = '${C}' returning id`)
  r.rows.length === 1 ? ok("C actif : met à jour sa propre annonce (policies prod inchangées)") : ko("C bloqué à tort")
}

console.log("— Réactivation : lève la suppression logique et annule la purge ouverte —")
await one(`select public.gwa_soft_delete_profile('${E}', '${B}', 'fake_profile', 'gwa') v`)
await as("service_role", null, `insert into public.profile_deletion_requests(target_user_id, kind, reason_code, initiated_by, grace_until) values ('${E}', 'hard', 'fake_profile', '${B}', now() + interval '30 days')`)
;(await as("authenticated", E, `update public.products set status = 'active' where seller_id = '${E}' returning id`)).rows.length === 0 ? ok("E supprimé : écriture refusée") : ko("E écrit")
await denied("authenticated", E, `select public.gwa_restore_profile('${E}')`, "EXECUTE restore_profile")
await as("service_role", null, `select public.gwa_restore_profile('${E}')`)
{
  const r = (await db.query(`select deleted_at, deleted_by, moderation_flag, is_suspended, suspended_reason from public.profiles where id = '${E}'`)).rows[0]
  r.deleted_at === null && r.deleted_by === null && r.moderation_flag === null && r.is_suspended === false && r.suspended_reason === null ? ok("réactivation : deleted_at, motif et suspension levés") : ko("réactivation : " + JSON.stringify(r))
  const q = (await db.query(`select status, last_error from public.profile_deletion_requests where target_user_id = '${E}'`)).rows[0]
  q.status === "cancelled" && q.last_error === "PROFILE_RESTORED" ? ok("réactivation : purge ouverte annulée (PROFILE_RESTORED)") : ko("purge E : " + JSON.stringify(q))
}
;(await as("authenticated", E, `update public.products set status = 'active' where seller_id = '${E}' returning id`)).rows.length === 1 ? ok("E réactivé : peut republier ses annonces") : ko("E toujours bloqué")
await as("service_role", null, `select public.gwa_restore_profile('${E}')`)
ok("réactivation idempotente")
try { await as("service_role", null, `select public.gwa_restore_profile('99999999-0000-0000-0000-000000000000')`); ko("réactivation d'un profil inconnu") } catch (e) { /PROFILE_NOT_FOUND/.test(e.message) ? ok("réactivation d'un profil purgé/inconnu → PROFILE_NOT_FOUND") : ko(e.message) }

console.log("— subscription_requests et FK bloquantes (QA P1) —")
;(await one(`select public.gwa_profile_has_accounting('${F}') v`)) === true ? ok("subscription_requests (amount_fcfa) → écriture : purge refusée, jamais effacée") : ko("subscription_requests ignorée")
String(await one(`select public.gwa_profile_accounting_retention_until('${F}')::text v`)).startsWith("2035-12-31") ? ok("F (demande 2025) → conservée jusqu'au 31/12/2035") : ko("retention F")
{
  const d = await one(`select public.gwa_profile_purge_fk_blockers('${D}') v`)
  Array.isArray(d) && d.includes("messages.sender_id") && d.includes("conversations.participant_1") ? ok("D : FK NO ACTION détectées (" + d.join(", ") + ")") : ko("fk blockers D : " + JSON.stringify(d))
  const c = await one(`select public.gwa_profile_purge_fk_blockers('${C}') v`)
  Array.isArray(c) && c.length === 1 && c[0] === "orders.buyer_id" ? ok("C : orders.buyer_id détectée (aussi couverte par le refus comptable)") : ko("fk blockers C : " + JSON.stringify(c))
  await db.exec(`update public.profiles set suspended_by = '${A}' where id = '${A}'`)
  const a = await one(`select public.gwa_profile_purge_fk_blockers('${A}') v`)
  Array.isArray(a) && a.length === 0 ? ok("A : aucune FK bloquante (sa propre ligne profiles exclue)") : ko("fk blockers A : " + JSON.stringify(a))
  await db.exec(`update public.profiles set suspended_by = null where id = '${A}'`)
}
await denied("authenticated", D, `select public.gwa_profile_purge_fk_blockers('${D}')`, "EXECUTE purge_fk_blockers")

console.log("— service_role : ni DELETE ni TRUNCATE sur les nouvelles tables (QA P2) —")
await denied("service_role", null, `delete from public.profile_deletion_requests`, "DELETE profile_deletion_requests")
await denied("service_role", null, `truncate public.profile_deletion_requests`, "TRUNCATE profile_deletion_requests")
await denied("service_role", null, `delete from public.profile_deletion_holds`, "DELETE profile_deletion_holds")
;(await db.query(`select count(*)::int n from public.orders where buyer_id = '${C}'`)).rows[0].n === 1 ? ok("écritures comptables intactes") : ko("écritures modifiées")

console.log("— Journal des demandes et purge —")
await as("service_role", null, `insert into public.profile_deletion_requests(target_user_id, kind, reason_code, initiated_by, grace_until) values ('${A}', 'hard', 'fake_profile', '${B}', now() + interval '30 days')`)
try { await as("service_role", null, `insert into public.profile_deletion_requests(target_user_id, kind, reason_code, initiated_by) values ('${A}', 'hard', 'abuse', '${B}')`); ko("2e purge ouverte acceptée") } catch (e) { /uq_profile_deletion_requests_open_hard|duplicate/.test(e.message) ? ok("une seule purge ouverte par profil") : ko(e.message) }
try { await as("service_role", null, `insert into public.profile_deletion_requests(target_user_id, kind, reason_code, initiated_by) values ('${C}', 'hard', 'texte libre', '${B}')`); ko("motif libre accepté dans le journal") } catch (e) { /reason_code_check|check/.test(e.message) ? ok("journal : code motif neutre obligatoire (pas de texte libre)") : ko(e.message) }
try { await as("service_role", null, `update public.profile_deletion_requests set last_error = 'texte libre avec espaces' where target_user_id = '${A}'`); ko("last_error libre accepté") } catch (e) { /last_error/.test(e.message) ? ok("last_error : code majuscule uniquement") : ko(e.message) }
try { await as("service_role", null, `update public.profile_deletion_requests set status = 'approved', approved_by = initiated_by where target_user_id = '${A}'`); ko("auto-approbation acceptée") } catch (e) { /distinct_approver/.test(e.message) ? ok("auto-approbation refusée (contrainte)") : ko(e.message) }
await as("service_role", null, `update public.profile_deletion_requests set status = 'approved', approved_by = '${C}', approved_at = now() - interval '8 days' where target_user_id = '${A}'`)
{
  const rid = (await db.query(`select id from public.profile_deletion_requests where target_user_id = '${A}' and kind = 'hard'`)).rows[0].id
  try { await as("service_role", null, `select public.gwa_mark_deletion_executed('${rid}')`); ko("approbation de 8 jours acceptée") } catch (e) { /APPROVAL_EXPIRED/.test(e.message) ? ok("approbation de plus de 7 jours → clôture refusée (APPROVAL_EXPIRED)") : ko(e.message) }
  ;(await one(`select public.gwa_deletion_approval_valid_days() v`)) === 7 ? ok("validité d'une approbation : 7 jours") : ko("validité")
}
await as("service_role", null, `update public.profile_deletion_requests set approved_at = now() where target_user_id = '${A}'`)
const reqId = (await db.query(`select id from public.profile_deletion_requests where target_user_id = '${A}'`)).rows[0].id
// auth.admin.deleteUser = DELETE FROM auth.users (GoTrue) → cascade profiles
await db.exec(`delete from auth.users where id = '${A}'`)
;(await db.query(`select count(*)::int n from public.profiles where id = '${A}'`)).rows[0].n === 0 ? ok("suppression du compte auth → profil supprimé en cascade (aucun orphelin)") : ko("profil orphelin")
await as("service_role", null, `select public.gwa_mark_deletion_executed('${reqId}')`)
const done = (await db.query(`select status, target_user_id, pseudo_id, audit_retention_until::text d, executed_at from public.profile_deletion_requests where id = '${reqId}'`)).rows[0]
done.status === "executed" && done.target_user_id === null && done.pseudo_id && done.executed_at && done.d === new Date(done.executed_at.getTime() + 0).toISOString().slice(0, 10).replace(/^(\d{4})/, (y) => String(+y + 5)) ? ok("clôture : cible effacée du journal, pseudo_id conservé, journal conservé 5 ans après la purge") : ko("clôture : " + JSON.stringify(done))
try { await as("service_role", null, `select public.gwa_mark_deletion_executed('99999999-0000-0000-0000-000000000000')`); ko("clôture d'une demande inconnue") } catch (e) { /REQUEST_NOT_FOUND/.test(e.message) ? ok("clôture d'une demande inconnue → REQUEST_NOT_FOUND_OR_APPROVAL_EXPIRED") : ko(e.message) }
try { await db.exec(`delete from auth.users where id = '${D}'`); ko("purge malgré FK bloquante") } catch (e) {
  ok("FK bloquante (messages) → suppression auth refusée : d'où le pré-contrôle gwa_profile_purge_fk_blockers avant deleteUser")
}
;(await db.query(`select (select count(*) from auth.users where id = '${D}')::int u, (select count(*) from public.profiles where id = '${D}')::int p`)).rows[0].u === 1 ? ok("échec atomique : compte auth et profil intacts, réessayable") : ko("état partiel après échec")

console.log("— Réapplication (idempotence) —")
await db.exec(`update public.feature_flags set is_active_public = true where name = 'profile_deletion'`)
await db.exec(sql093)
;(await db.query(`select is_active_public from public.feature_flags where name = 'profile_deletion'`)).rows[0].is_active_public === true ? ok("réapplication : drapeau non réinitialisé, aucune erreur") : ko("drapeau écrasé")
;(await db.query(`select count(*)::int n from pg_trigger where tgname = 'trg_1_protect_profile_deletion'`)).rows[0].n === 1 ? ok("réapplication : un seul trigger") : ko("trigger dupliqué")

console.log("— Rollback —")
await db.exec(sqlRb)
const afterRb = await snapshot()
afterRb === before ? ok("rollback : schéma, grants, triggers, fonctions, drapeaux identiques à l'origine") : (() => { ko("rollback non exact"); console.log(before); console.log(afterRb) })()
{
  const r = await verifyRows()
  r.find((x) => x.check === "columns").value === "0" && r.find((x) => x.check === "flag_profile_deletion_off").value === "absent" ? ok("verify après rollback = état d'avant") : ko("verify après rollback")
}
await db.exec(sqlRb)
ok("rollback rejouable sans erreur")
await db.exec(sql093)
;(await verifyRows()).every((x) => x.ok) ? ok("093 réappliquée après rollback : verify ok") : ko("réapplication après rollback")

const h = (s) => createHash("sha256").update(s).digest("hex")
console.log("sha256 093 :", h(sql093), "\nsha256 rollback :", h(sqlRb), "\nsha256 verify :", h(sqlVerify))
console.log(process.exitCode ? "ÉCHEC" : "TOUS LES TESTS OK")
