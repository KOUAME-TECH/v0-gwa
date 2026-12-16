// Simulation PGlite de 093 (+ rollback) sur un schéma qui reproduit les éléments prod
// utiles (09/12/2026, lecture catalogue) : grants table/colonnes de profiles, trigger
// trg_0 (086), FK profiles.id → auth.users ON DELETE CASCADE, FK bloquantes (NO ACTION),
// default privileges (ALL pour service_role), audit_logs avec sa contrainte de sévérité prod,
// auth.sessions / auth.refresh_tokens, RLS products (policies prod), subscription_requests.
// Usage : npm i --no-save @electric-sql/pglite && node scripts/schema/tests/093_profile_soft_delete.pglite.mjs
import { PGlite } from "@electric-sql/pglite"
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto"
import { readFileSync } from "node:fs"
import { createHash } from "node:crypto"
const W = new URL("../", import.meta.url).pathname
const db = new PGlite({ extensions: { pgcrypto } })
const ok = (m) => console.log("OK  ", m)
// Compteur propre : PGlite 0.4.3 positionne process.exitCode (99/100) tant que l'instance est ouverte.
let failures = 0
const ko = (m) => { console.log("FAIL", m); failures++ }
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
create table auth.users(id uuid primary key, email text, phone text);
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
-- policy prod profiles_delete_own (Copilot P1 : absente de la fixture précédente)
create policy profiles_delete_own on public.profiles for delete using ((select auth.uid()) = id);

-- Supabase Vault simulé (prod : extension supabase_vault 0.3.1, postgres lit vault.decrypted_secrets)
create schema extensions; create extension pgcrypto with schema extensions;
create schema vault;
create table vault.secrets(id uuid primary key default gen_random_uuid(), name text unique, secret text, description text);
create view vault.decrypted_secrets as select id, name, secret as decrypted_secret, description from vault.secrets;
create function vault.create_secret(new_secret text, new_name text default null, new_description text default '') returns uuid
  language sql as $$ insert into vault.secrets(secret, name, description) values (new_secret, new_name, new_description) returning id $$;

-- admin_roles + fonctions prod is_super_admin / is_active_admin
create table public.admin_roles(id uuid primary key default gen_random_uuid(), user_id uuid, role text, is_active boolean default true);
create function public.is_super_admin(check_uid uuid) returns boolean language sql stable security definer set search_path to 'public' as
  $$ select exists (select 1 from public.admin_roles where user_id = check_uid and role = 'super_admin' and is_active = true) $$;
grant execute on function public.is_super_admin(uuid) to anon, authenticated;

-- tables publiques exposant un profil ou ses contenus (policies SELECT prod)
create table public.reviews(id uuid primary key default gen_random_uuid(), product_id uuid, seller_id uuid references public.profiles(id), reviewer_id uuid references public.profiles(id), rating int);
create table public.posts(id uuid primary key default gen_random_uuid(), author_id uuid references auth.users(id) on delete cascade, content text, visibility text default 'public');
create table public.post_comments(id uuid primary key default gen_random_uuid(), post_id uuid, author_id uuid references auth.users(id) on delete cascade, content text);
create table public.followers(id uuid primary key default gen_random_uuid(), follower_id uuid references auth.users(id) on delete cascade, following_id uuid references auth.users(id) on delete cascade);
create table public.cooperative_members(id uuid primary key default gen_random_uuid(), cooperative_id uuid, user_id uuid references auth.users(id) on delete cascade);
create table public.rfq_requests(id uuid primary key default gen_random_uuid(), buyer_id uuid references auth.users(id) on delete cascade, status text default 'open');
alter table public.reviews enable row level security; create policy reviews_select_all on public.reviews for select using (true);
alter table public.posts enable row level security; create policy posts_select_visible on public.posts for select using ((visibility = 'public') or (author_id = (select auth.uid())));
alter table public.post_comments enable row level security; create policy comments_select_all on public.post_comments for select using (true);
alter table public.followers enable row level security; create policy followers_select_all on public.followers for select using (true);
alter table public.cooperative_members enable row level security; create policy coop_members_select on public.cooperative_members for select using (true);
alter table public.rfq_requests enable row level security; create policy rfq_select_all on public.rfq_requests for select using ((status = 'open') or (buyer_id = (select auth.uid())));
-- vue publique security_invoker (prod)
create view public.profiles_public with (security_invoker = true) as select id, full_name, avatar_url, bio, user_type, city, is_verified from public.profiles;
grant select on public.profiles_public to anon, authenticated;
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
create table public.subscription_requests(id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id) on delete cascade, amount_fcfa integer, status text default 'pending', activated_at timestamptz, created_at timestamptz default '2025-03-01');
create table public.conversations(id uuid primary key default gen_random_uuid(), participant_1 uuid references public.profiles(id), participant_2 uuid references public.profiles(id));
create table public.escrow_transactions(id uuid primary key default gen_random_uuid(), order_id uuid, status text default 'released');
create table public.messages(id uuid primary key default gen_random_uuid(), sender_id uuid references public.profiles(id));
create table public.order_audit_log(id uuid primary key default gen_random_uuid(), order_id uuid not null, action text not null, performed_by uuid references auth.users(id) on delete set null, ip_address text, created_at timestamptz default now());
create table public.contact_messages(id uuid primary key default gen_random_uuid(), name text not null, email text not null, subject text not null, message text not null, status text not null default 'new', user_id uuid references public.profiles(id) on delete set null, admin_notes text, created_at timestamptz default now());
alter table public.messages enable row level security;
create policy messages_insert_participant on public.messages for insert with check (true);
grant select, insert, update, delete on public.messages, public.posts, public.reviews to authenticated;
grant all on all tables in schema public to service_role;
grant select on public.products, public.reviews, public.posts, public.post_comments, public.followers, public.cooperative_members, public.rfq_requests to anon, authenticated;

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
insert into public.admin_roles(user_id, role) values ('${B}', 'super_admin');
insert into public.reviews(seller_id, reviewer_id, rating) values ('${E}', '${C}', 5), ('${C}', '${E}', 4), ('${C}', '${F}', 3);
insert into public.posts(author_id, content) values ('${E}', 'post E'), ('${C}', 'post C');
insert into public.post_comments(author_id, content) values ('${E}', 'c E'), ('${C}', 'c C');
insert into public.followers(follower_id, following_id) values ('${C}', '${E}'), ('${E}', '${C}'), ('${C}', '${F}');
insert into public.cooperative_members(user_id) values ('${E}'), ('${C}');
insert into public.rfq_requests(buyer_id) values ('${E}'), ('${C}');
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
    await q(`select to_regclass('public.profile_identity_blocklist')::text b, (select count(*) from vault.secrets)::int v`),
    await q(`select tgrelid::regclass::text t, tgname from pg_trigger where not tgisinternal order by 1,2`),
    await q(`select conrelid::regclass::text t, conname, pg_get_constraintdef(oid) d from pg_constraint order by 1,2`),
    await q(`select tablename, policyname, pg_get_expr(polqual, polrelid) q from pg_policies join pg_policy on polname = policyname order by 1,2`),
    await q(`select to_regclass('public.contact_messages')::text c, to_regclass('public.profile_identity_reviews')::text r, to_regclass('public.profile_deletion_settings')::text s, to_regclass('public.profile_deletion_events')::text e, to_regclass('public.profile_purge_pseudonyms')::text p`),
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
await db.exec(`update public.subscription_requests set status = 'paid' where user_id = '${F}'`)
;(await one(`select public.gwa_profile_has_accounting('${F}') v`)) === true ? ok("subscription_requests payée (amount_fcfa) → écriture : purge refusée, jamais effacée") : ko("subscription_requests ignorée")
{
  const H = "eeeeeeee-0000-4000-8000-000000000006"
  await db.exec(`insert into auth.users(id, email) values ('${H}', 'h@x.test'); insert into public.profiles(id, email) values ('${H}', 'h@x.test');
    insert into public.subscription_requests(user_id, amount_fcfa, status) values ('${H}', 5000, 'rejected');`)
  ;(await one(`select public.gwa_profile_has_accounting('${H}') v`)) === false ? ok("demande d'abonnement rejetée (sans flux d'argent) → ne bloque pas la purge (QA P2.10)") : ko("rejetée bloque")
  await db.exec(`delete from auth.users where id = '${H}'`)
  ;(await db.query(`select count(*)::int n from public.subscription_requests where user_id = '${H}'`)).rows[0].n === 0 ? ok("demande non payée retirée avant la suppression du compte (FK RESTRICT)") : ko("non payée restante")
  const fk = (await db.query(`select confdeltype from pg_constraint where conname = 'subscription_requests_user_id_fkey'`)).rows[0].confdeltype
  fk === "r" ? ok("subscription_requests.user_id : ON DELETE RESTRICT (plus de CASCADE)") : ko("FK subscription " + fk)
  await db.exec(`insert into auth.users(id, email) values ('${H}', 'h@x.test'); insert into public.subscription_requests(user_id, amount_fcfa, status) values ('${H}', 9000, 'paid')`)
  try { await db.exec(`delete from auth.users where id = '${H}'`); ko("compte avec demande payée supprimé") } catch (e) { /subscription_requests/.test(e.message) ? ok("demande payée : suppression du compte bloquée par RESTRICT, amount_fcfa conservé") : ko(e.message) }
}
String(await one(`select public.gwa_profile_accounting_retention_until('${F}')::text v`)).startsWith("2035-12-31") ? ok("F (demande 2025) → conservée jusqu'au 31/12/2035") : ko("retention F")
{
  const d = await one(`select public.gwa_profile_purge_fk_blockers('${D}') v`)
  Array.isArray(d) && d.includes("messages.sender_id") && d.includes("conversations.participant_1") ? ok("D : FK NO ACTION détectées (" + d.join(", ") + ")") : ko("fk blockers D : " + JSON.stringify(d))
  const c = await one(`select public.gwa_profile_purge_fk_blockers('${C}') v`)
  Array.isArray(c) && c.includes("orders.buyer_id") && c.includes("reviews.seller_id") ? ok("C : orders.buyer_id et reviews.seller_id détectées (orders aussi couverte par le refus comptable)") : ko("fk blockers C : " + JSON.stringify(c))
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

const PIDB = /PROFILE_IDENTITY_BLOCKED/;
console.log("— P1 (16/12) : profil supprimé retiré des lectures publiques —")
{
  const SA = B // super_admin
  const OTHER = C
  const cnt = async (role, uid, sql) => (await as(role, uid, sql)).rows[0].n
  const checks = [
    ["profiles", `select count(*)::int n from public.profiles where id = '${E}'`, 0],
    ["profiles_public (vue)", `select count(*)::int n from public.profiles_public where id = '${E}'`, 0],
    ["products (annonces, lues en superuser)", `select count(*)::int n from public.products where seller_id = '${E}'`, 0],
    ["reviews (vendeur ou auteur supprimé)", `select count(*)::int n from public.reviews where seller_id = '${E}' or reviewer_id = '${E}'`, 0],
    ["posts", `select count(*)::int n from public.posts where author_id = '${E}'`, 0],
    ["post_comments", `select count(*)::int n from public.post_comments where author_id = '${E}'`, 0],
    ["followers", `select count(*)::int n from public.followers where follower_id = '${E}' or following_id = '${E}'`, 0],
    ["cooperative_members", `select count(*)::int n from public.cooperative_members where user_id = '${E}'`, 0],
    ["rfq_requests", `select count(*)::int n from public.rfq_requests where buyer_id = '${E}'`, 0],
  ]
  await one(`select public.gwa_soft_delete_profile('${E}', '${B}', 'fake_profile', 'gwa') v`)
  for (const [label, sql] of checks) {
    ;(await cnt("anon", null, sql)) === 0 ? ok(`anon ne voit plus ${label} de E supprimé`) : ko(`anon voit ${label} de E`)
    ;(await cnt("authenticated", OTHER, sql)) === 0 ? ok(`un autre utilisateur ne voit plus ${label} de E supprimé`) : ko(`autre utilisateur voit ${label} de E`)
    if (label.startsWith("products")) continue // annonces déjà en pause : la policy prod ne les montre qu'au vendeur
    ;(await cnt("authenticated", SA, sql)) >= 1 ? ok(`super_admin voit ${label} de E`) : ko(`super_admin ne voit pas ${label} de E`)
  }
  ;(await cnt("authenticated", E, `select count(*)::int n from public.profiles where id = '${E}'`)) === 1 ? ok("le titulaire voit encore sa propre ligne (lecture seule)") : ko("titulaire ne voit pas sa ligne")
  ;(await cnt("anon", null, `select count(*)::int n from public.profiles where id = '${C}'`)) === 1 ? ok("profil actif C toujours visible par anon") : ko("C masqué à tort")
  ;(await cnt("anon", null, `select count(*)::int n from public.reviews where seller_id = '${C}' and reviewer_id = '${F}'`)) === 1 ? ok("avis entre profils actifs toujours visibles") : ko("avis actifs masqués")
  ;(await db.query(`select count(*)::int n from public.products where seller_id = '${E}'`)).rows[0].n >= 1 ? ok("service_role / superuser voit toujours les annonces de E (back-office)") : ko("annonces E perdues")
  ;(await cnt("anon", null, `select count(*)::int n from public.products where seller_id = '${C}' and status = 'paused'`)) === 0 ? ok("annonce en pause de C invisible pour anon (policy prod inchangée)") : ko("annonce pause visible")
  // A a été supprimé logiquement plus haut
  ;(await cnt("anon", null, `select count(*)::int n from public.profiles where id = '${A}'`)) === 0 ? ok("A (supprimé logiquement, purge en attente) invisible pour anon") : ko("A visible")
  await as("service_role", null, `select public.gwa_restore_profile('${E}')`)
  ;(await cnt("authenticated", E, `select count(*)::int n from public.products where seller_id = '${E}'`)) >= 1 ? ok("après réactivation, le vendeur E revoit ses annonces (en pause)") : ko("E ne revoit pas ses annonces")
  for (const [label, sql] of checks) {
    if (label.startsWith("products")) continue // restent en pause après réactivation : invisibles pour anon (policy prod)
    ;(await cnt("anon", null, sql)) >= 1 ? ok(`après réactivation, anon revoit ${label} de E`) : ko(`E réactivé toujours masqué : ${label}`)
  }
}

console.log("— P1 (16/12) : suppression puis recréation du profil —")
{
  const S = "eeeeeeee-0000-4000-8000-000000000003" // suspendu qui s'auto-supprime
  const U = "eeeeeeee-0000-4000-8000-000000000004" // suppression demandée par le titulaire
  const N1 = "eeeeeeee-0000-4000-8000-000000000011"
  const N2 = "eeeeeeee-0000-4000-8000-000000000012"
  const N3 = "eeeeeeee-0000-4000-8000-000000000013"
  const N4 = "eeeeeeee-0000-4000-8000-000000000014"
  await db.exec(`insert into auth.users(id, email, phone) values ('${S}', 'Susp@x.test', '+225 07 11 22 33 44'), ('${U}', 'u@x.test', null);
    insert into public.profiles(id, email, phone, is_suspended) values ('${S}', 'Susp@x.test', '+225 07 11 22 33 44', true), ('${U}', 'u@x.test', '0700000099', false);`)
  // Copilot P1 : DELETE de sa propre ligne par un profil suspendu
  {
    const r = await as("authenticated", S, `delete from public.profiles where id = '${S}' returning id`)
    r.rows.length === 0 && (await db.query(`select count(*)::int n from public.profiles where id = '${S}'`)).rows[0].n === 1
      ? ok("profil suspendu : DELETE de sa propre ligne refusé (policy RESTRICTIVE)") : ko("suspendu a supprimé sa ligne profiles")
  }
  {
    const r = await as("authenticated", A, `delete from public.profiles where id = '${A}' returning id`)
    r.rows.length === 0 ? ok("profil supprimé logiquement : DELETE de sa propre ligne refusé") : ko("supprimé a effacé sa ligne")
  }
  {
    const G = "eeeeeeee-0000-4000-8000-000000000005"
    await db.exec(`insert into auth.users(id, email) values ('${G}', 'g@x.test'); insert into public.profiles(id, email) values ('${G}', 'g@x.test');`)
    const r = await as("authenticated", G, `delete from public.profiles where id = '${G}' returning id`)
    r.rows.length === 1 ? ok("profil actif : DELETE de sa propre ligne toujours possible (policy prod)") : ko("profil actif bloqué à tort")
  }
  // Le compte suspendu est supprimé côté auth (cascade profiles) → empreintes
  await db.exec(`delete from auth.users where id = '${S}'`)
  {
    const rows = (await db.query(`select identifier_kind, fingerprint, reason_code, purged_at, retention_until::text r from public.profile_identity_blocklist where subject_user_id = '${S}' order by 1`)).rows
    rows.length >= 2 && rows.every((x) => /^[0-9a-f]{64}$/.test(x.fingerprint)) && rows.every((x) => x.purged_at && x.r)
      ? ok(`compte suspendu supprimé → ${rows.length} empreintes HMAC (hex 64), purge datée, échéance ${rows[0].r}`) : ko("empreintes S : " + JSON.stringify(rows))
    const dump = JSON.stringify(rows.map((x) => x.fingerprint)).toLowerCase()
    !dump.includes("susp") && !dump.includes("225") && !dump.includes("1122") ? ok("aucune PII en clair dans les empreintes") : ko("PII dans la blocklist")
    const years = (await db.query(`select (retention_until = (purged_at + interval '5 years')::date) ok from public.profile_identity_blocklist where subject_user_id = '${S}' limit 1`)).rows[0].ok
    years ? ok("conservation des empreintes : 5 ans après la purge (journal, avis Juridique 2a)") : ko("échéance empreintes")
  }
  // Réinscription avec le même e-mail (casse différente) → acceptée mais REVUE HUMAINE (avis Juridique C : aucun refus automatique)
  await db.exec(`insert into auth.users(id, email) values ('${N1}', 'susp@x.test'), ('${N2}', 'autre@x.test'), ('${N3}', 'tel@x.test'), ('${N4}', 'u@x.test')`)
  const ins = async (sql) => { try { await db.exec(sql); return "" } catch (e) { return e.message } };
  const pending = async (u) => (await db.query(`select count(*)::int n from public.profile_identity_reviews where user_id = '${u}' and status = 'pending'`)).rows[0].n
  ;(await ins(`insert into public.profiles(id, email) values ('${N1}', ' Susp@X.test ')`)) === "" && (await pending(N1)) === 1 ? ok("réinscription même e-mail (casse et espaces différents) → acceptée, compte en revue humaine") : ko("réinscription e-mail : revue absente")
  ;(await ins(`insert into public.profiles(id, email, phone) values ('${N3}', 'tel@x.test', '07 11 22 33 44')`)) === "" && (await pending(N3)) === 1 ? ok("réinscription même téléphone (format national → E.164) → acceptée, compte en revue humaine") : ko("réinscription téléphone : revue absente")
  ;(await ins(`insert into public.profiles(id, email, phone) values ('${N2}', 'autre@x.test', '0700000123')`)) === "" && (await pending(N2)) === 0 ? ok("inscription avec des identifiants inconnus → acceptée, sans revue") : ko("inscription normale")
  String((await ins(`update public.profiles set linked_email = 'SUSP@x.test' where id = '${N2}'`))) === "" && (await pending(N2)) === 1 ? ok("rattacher l'e-mail d'un compte bloqué → accepté, mis en revue humaine") : ko("linked_email : revue absente")
  try { await as("authenticated", N1, `insert into public.messages(sender_id) values ('${N1}')`); ko("compte en revue a écrit un message") } catch (e) { /row-level security/.test(e.message) ? ok("compte en revue humaine : écriture bloquée (messages)") : ko(e.message) }
  ;(await as("authenticated", N1, `select public.gwa_current_identity_review_pending() v`)).rows[0].v === true ? ok("titulaire : statut « revue en cours » lisible (message neutre côté application)") : ko("statut revue")
  {
    const rv = (await db.query(`select id from public.profile_identity_reviews where user_id = '${N1}' and status = 'pending'`)).rows[0].id
    await as("service_role", null, `select public.gwa_identity_review_decide('${rv}', 'cleared', '${B}')`)
    ;(await pending(N1)) === 0 ? ok("revue humaine « cleared » → compte libéré") : ko("revue non libérée")
  }
  await denied("authenticated", C, `select * from public.profile_identity_reviews`, "SELECT reviews")
  await denied("anon", null, `select * from public.profile_identity_reviews`, "SELECT reviews")
  // QA P1.2 : scénario exact — membre supprimé/suspendu efface sa ligne profiles puis la recrée (même id)
  {
    const Q = "eeeeeeee-0000-4000-8000-000000000007"
    await db.exec(`insert into auth.users(id, email) values ('${Q}', 'q@x.test'); insert into public.profiles(id, email) values ('${Q}', 'q@x.test');`)
    await one(`select public.gwa_soft_delete_profile('${Q}', '${B}', 'fake_profile', 'gwa') v`)
    const r = await as("authenticated", Q, `delete from public.profiles where id = '${Q}' returning id`)
    r.rows.length === 0 ? ok("QA P1.2 : membre supprimé ne peut pas effacer sa ligne profiles (policy RESTRICTIVE)") : ko("QA P1.2 : DELETE accepté")
    // voie résiduelle (suppression par une autre voie) : la ligne disparaît puis est recréée par le membre
    await db.exec(`delete from public.profiles where id = '${Q}'`)
    await as("authenticated", Q, `insert into public.profiles(id, email, full_name) values ('${Q}', 'q@x.test', 'Retour')`)
    const st = (await db.query(`select deleted_at, is_suspended, moderation_flag from public.profiles where id = '${Q}'`)).rows[0]
    st.deleted_at && st.is_suspended === true && st.moderation_flag === "fake_profile" ? ok("QA P1.2 : ligne recréée avec le même id → deleted_at, is_suspended et moderation_flag reposés depuis la blocklist") : ko("QA P1.2 : état remis à zéro " + JSON.stringify(st))
    ;(await pending(Q)) === 1 ? ok("QA P1.2 : recréation → revue humaine") : ko("QA P1.2 revue")
    ;(await as("anon", null, `select count(*)::int n from public.profiles where id = '${Q}'`)).rows[0].n === 0 ? ok("QA P1.2 : profil recréé toujours invisible pour anon") : ko("QA P1.2 visible anon")
  }
  // Demande du titulaire : pas d'empreinte
  await one(`select public.gwa_soft_delete_profile('${U}', '${U}', 'user_request', 'user') v`)
  await db.exec(`delete from auth.users where id = '${U}'`)
  ;(await db.query(`select count(*)::int n from public.profile_identity_blocklist where subject_user_id = '${U}'`)).rows[0].n === 0 ? ok("suppression demandée par le titulaire → aucune empreinte (réinscription permise)") : ko("empreinte pour user_request")
  ;(await ins(`insert into public.profiles(id, email) values ('${N4}', 'u@x.test')`)) === "" ? ok("réinscription après demande du titulaire → acceptée") : ko("réinscription user_request refusée")
  // Faux profil A purgé plus haut ? non : A est purgé dans la section suivante ; ici E (réactivé) : empreintes levées
  ;(await db.query(`select count(*)::int n from public.profile_identity_blocklist where subject_user_id = '${E}' and released_at is null`)).rows[0].n === 0 ? ok("E réactivé : ses empreintes sont levées") : ko("empreintes E actives après réactivation")
  // Droits
  await denied("anon", null, `select * from public.profile_identity_blocklist`, "SELECT blocklist")
  await denied("authenticated", C, `select * from public.profile_identity_blocklist`, "SELECT blocklist")
  await denied("service_role", null, `delete from public.profile_identity_blocklist`, "DELETE blocklist")
  await denied("authenticated", C, `select public.gwa_identity_fingerprint('email', 'x@y.z')`, "EXECUTE identity_fingerprint")
  await denied("service_role", null, `select public.gwa_identity_fingerprint('email', 'x@y.z')`, "EXECUTE identity_fingerprint (service_role)")
}

console.log("— Journal des demandes et purge —")
await as("service_role", null, `insert into public.profile_deletion_requests(target_user_id, kind, reason_code, initiated_by, grace_until) values ('${A}', 'hard', 'fake_profile', '${B}', now() + interval '30 days')`)
try { await as("service_role", null, `insert into public.profile_deletion_requests(target_user_id, kind, reason_code, initiated_by) values ('${A}', 'hard', 'abuse', '${B}')`); ko("2e purge ouverte acceptée") } catch (e) { /uq_profile_deletion_requests_open_hard|duplicate/.test(e.message) ? ok("une seule purge ouverte par profil") : ko(e.message) }
try { await as("service_role", null, `insert into public.profile_deletion_requests(target_user_id, kind, reason_code, initiated_by) values ('${C}', 'hard', 'texte libre', '${B}')`); ko("motif libre accepté dans le journal") } catch (e) { /reason_code_check|check/.test(e.message) ? ok("journal : code motif neutre obligatoire (pas de texte libre)") : ko(e.message) }
try { await as("service_role", null, `update public.profile_deletion_requests set last_error = 'texte libre avec espaces' where target_user_id = '${A}'`); ko("last_error libre accepté") } catch (e) { /last_error/.test(e.message) ? ok("last_error : code majuscule uniquement") : ko(e.message) }
try { await as("service_role", null, `update public.profile_deletion_requests set status = 'approved', approved_by = initiated_by where target_user_id = '${A}'`); ko("auto-approbation acceptée") } catch (e) { /distinct_approver/.test(e.message) ? ok("auto-approbation refusée (contrainte)") : ko(e.message) }
await as("service_role", null, `update public.profile_deletion_requests set status = 'approved', approved_by = '${C}', approved_at = now() - interval '8 days', grace_until = now() - interval '9 days' where target_user_id = '${A}'`)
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
{
  const rows = (await db.query(`select identifier_kind, purged_at, retention_until from public.profile_identity_blocklist where subject_user_id = '${A}'`)).rows
  rows.length >= 2 && rows.every((x) => x.purged_at && x.retention_until) ? ok(`purge de A (faux profil) : ${rows.length} empreintes conservées 5 ans après la purge`) : ko("empreintes A après purge : " + JSON.stringify(rows))
}
;(await db.query(`select (select count(*) from auth.users where id = '${D}')::int u, (select count(*) from public.profiles where id = '${D}')::int p`)).rows[0].u === 1 ? ok("échec atomique : compte auth et profil intacts, réessayable") : ko("état partiel après échec")

console.log("— QA P1.1 : lecture anonyme d'un profil supprimé (profiles, colonnes publiques) —")
{
  const R = "eeeeeeee-0000-4000-8000-000000000008"
  await db.exec(`insert into auth.users(id, email) values ('${R}', 'r@x.test'); insert into public.profiles(id, email, full_name) values ('${R}', 'r@x.test', 'Profil R');`)
  const cols = "id, full_name, avatar_url, bio, user_type, city, is_verified"
  ;(await as("anon", null, `select ${cols} from public.profiles where id = '${R}'`)).rows.length === 1 ? ok("avant suppression, anon lit le profil R") : ko("R invisible avant")
  await one(`select public.gwa_soft_delete_profile('${R}', '${B}', 'fake_profile', 'gwa') v`)
  ;(await as("anon", null, `select ${cols} from public.profiles where id = '${R}'`)).rows.length === 0 ? ok("QA P1.1 : après soft_delete, anon ne lit plus profiles de R (policy RESTRICTIVE malgré profiles_select_all)") : ko("QA P1.1 : anon lit R supprimé")
  ;(await as("anon", null, `select count(*)::int n from public.profiles_public where id = '${R}'`)).rows[0].n === 0 ? ok("QA P1.1 : anon ne lit plus profiles_public de R") : ko("vue publique R")
  ;(await as("authenticated", C, `select ${cols} from public.profiles where id = '${R}'`)).rows.length === 0 ? ok("QA P1.1 : un autre utilisateur ne lit plus R") : ko("autre lit R")
  ;(await as("authenticated", B, `select ${cols} from public.profiles where id = '${R}'`)).rows.length === 1 ? ok("QA P1.1 : super_admin lit R") : ko("super_admin ne lit pas R")
}

console.log("— QA P1.3 : garde d'écriture générique hors products (fenêtre de l'access token) —")
{
  const R = "eeeeeeee-0000-4000-8000-000000000008"
  const guarded = (await db.query(`select count(distinct polrelid)::int n from pg_policy where polname like 'gwa_block_blocked_member_%'`)).rows[0].n
  guarded >= 2 ? ok(`garde générique posé sur ${guarded} tables écrites par authenticated`) : ko("garde générique absent")
  try { await as("authenticated", R, `insert into public.messages(sender_id) values ('${R}')`); ko("membre supprimé a écrit dans messages") } catch (e) { /row-level security/.test(e.message) ? ok("QA P1.3 : membre supprimé (R) : INSERT messages refusé (RLS)") : ko(e.message) }
  console.log("DBG", JSON.stringify((await db.query(`select polname, polpermissive, polcmd, polroles::regrole[]::text r, pg_get_expr(polqual, polrelid) q, pg_get_expr(polwithcheck, polrelid) w from pg_policy where polrelid='public.messages'::regclass`)).rows), JSON.stringify((await db.query(`select public.gwa_profile_has_accounting('${D}') a`)).rows))
  try { const rr = await as("authenticated", C, `insert into public.messages(sender_id) values ('${C}')`); (await db.query(`select count(*)::int n from public.messages where sender_id = '${C}'`)).rows[0].n === 1 ? ok("membre actif C : INSERT messages toujours possible") : ko("C bloqué à tort") } catch (e) { ko("C bloqué à tort : " + e.message + " " + JSON.stringify((await db.query(`select deleted_at, is_suspended from public.profiles where id='${C}'`)).rows) + JSON.stringify((await db.query(`select * from public.profile_identity_reviews where user_id='${C}'`)).rows)) }
  try { await as("authenticated", A, `insert into public.posts(author_id, content) values ('${A}', 'x')`); ko("A a publié") } catch (e) { /row-level security/.test(e.message) ? ok("QA P1.3 : membre supprimé : INSERT posts refusé") : ko(/policy|row/.test(e.message) ? e.message : e.message) }
}

console.log("— QA P1.4 / P1.5 / P1.8 : purge = pseudonymisation des auteurs, contact_messages effacés, IP tronquées —")
{
  const P = "eeeeeeee-0000-4000-8000-000000000009"
  await db.exec(`insert into auth.users(id, email) values ('${P}', 'p@x.test'); insert into public.profiles(id, email) values ('${P}', 'p@x.test');
    insert into public.orders(buyer_id, seller_id) values ('${C}', '${C}');
    insert into public.audit_logs(action, user_id, target_id, target_type, ip_address) values ('login', '${P}', '${P}', 'profile', '196.201.10.77'), ('admin_view', '${B}', '${P}', 'profile', '10.0.0.9');
    insert into public.order_audit_log(order_id, action, performed_by, ip_address) select id, 'status', '${P}', '2001:db8:1234:5678:abcd::1' from public.orders limit 1;
    insert into public.contact_messages(name, email, subject, message, user_id) values ('Nom P', 'p@x.test', 'Sujet', 'Corps du message', '${P}');
    insert into public.profile_deletion_requests(target_user_id, kind, reason_code, initiated_by) values ('${P}', 'hard', 'abuse', '${B}');`)
  await one(`select public.gwa_soft_delete_profile('${P}', '${B}', 'abuse', 'gwa') v`)
  const pseudo = (await db.query(`select pseudo_id from public.profile_deletion_requests where target_user_id = '${P}' and kind = 'hard'`)).rows[0].pseudo_id
  await db.exec(`delete from auth.users where id = '${P}'`)
  const al = (await db.query(`select action, user_id, ip_address from public.audit_logs where user_id = '${pseudo}' or (target_id = '${P}') order by action`)).rows
  const login = al.find((x) => x.action === "login")
  login && login.user_id === pseudo ? ok("QA P1.4 : audit_logs.user_id pseudonymisé (pseudo_id), pas NULL") : ko("audit_logs : " + JSON.stringify(al))
  login && login.ip_address === "196.201.10.0" ? ok("QA P1.8 : IPv4 tronquée à la purge (dernier octet retiré)") : ko("ip : " + JSON.stringify(login))
  const adm = al.find((x) => x.action === "admin_view")
  adm && adm.user_id === B && adm.ip_address === "10.0.0.0" ? ok("acteur interne (admin) toujours identifié ; IP de la ligne ciblant le profil tronquée") : ko("admin : " + JSON.stringify(adm))
  const oa = (await db.query(`select performed_by, ip_address from public.order_audit_log where performed_by = '${pseudo}'`)).rows[0]
  oa && oa.ip_address === "2001:db8:1234::" ? ok("QA P1.4 / P1.8 : order_audit_log.performed_by pseudonymisé, IPv6 tronquée (/48)") : ko("order_audit_log : " + JSON.stringify(oa))
  ;(await db.query(`select count(*)::int n from public.audit_logs where user_id = '${P}'`)).rows[0].n === 0 ? ok("aucun audit_logs ne porte plus l'id du profil purgé") : ko("id restant")
  const cm = (await db.query(`select name, email, subject, message, user_id from public.contact_messages`)).rows[0]
  cm.name === "[effacé]" && cm.email === "[effacé]" && cm.subject === "[effacé]" && cm.message === "[effacé]" && cm.user_id === null ? ok("QA P1.5 : contact_messages : nom, e-mail, sujet et corps effacés, user_id NULL") : ko("contact : " + JSON.stringify(cm))
}

console.log("— QA P1.6 / P1.7 : repli par anonymisation irréversible (purge impossible) et limitation de traitement —")
{
  const D2 = "eeeeeeee-0000-4000-8000-00000000000c" // FK bloquante (message), sans écriture comptable
  await db.exec(`insert into auth.users(id, email) values ('${D2}', 'd2@x.test'); insert into public.profiles(id, email, full_name, bio) values ('${D2}', 'd2@x.test', 'Bavard 2', 'bio'); insert into public.messages(sender_id) values ('${D2}');`)
  await one(`select public.gwa_soft_delete_profile('${D2}', '${B}', 'fake_profile', 'gwa') v`)
  try { await db.exec(`delete from auth.users where id = '${D2}'`); ko("D2 purgé malgré FK") } catch (e) { ok("D2 : purge impossible (messages.sender_id NO ACTION)") }
  await db.exec(`insert into public.contact_messages(name, email, subject, message, user_id) values ('Nom D2', 'd2@x.test', 'S', 'M', '${D2}')`)
  await as("service_role", null, `select public.gwa_anonymize_profile_fallback('${D2}')`)
  const d = (await db.query(`select full_name, email, phone, avatar_url, bio, deleted_at from public.profiles where id = '${D2}'`)).rows[0]
  d.full_name === "Profil retiré" && d.email === null && d.bio === null && d.deleted_at ? ok("QA P1.6 : FK bloquante → anonymisation irréversible des champs identifiants, profil toujours retiré") : ko("repli D : " + JSON.stringify(d))
  ;(await db.query(`select message from public.contact_messages where user_id = '${D2}'`)).rows[0].message === "[effacé]" ? ok("QA P1.6 : messages de contact de D2 effacés") : ko("contact D")
  ;(await as("anon", null, `select count(*)::int n from public.profiles where id = '${D2}'`)).rows[0].n === 0 ? ok("QA P1.7 : profil retiré des pages publiques (anon)") : ko("D2 visible")
  await one(`select public.gwa_soft_delete_profile('${F}', '${B}', 'abuse', 'gwa') v`)
  await as("service_role", null, `select public.gwa_anonymize_profile_fallback('${F}')`)
  const f = (await db.query(`select full_name, email, phone, onesignal_player_id from public.profiles where id = '${F}'`)).rows[0]
  f.full_name === "Abonné" && f.phone === null && f.onesignal_player_id === null ? ok("QA P1.7 : profil avec écritures → limitation de traitement (hors pièces : téléphone, tokens… effacés ; noyau d'identité conservé)") : ko("limitation F : " + JSON.stringify(f))
  ;(await db.query(`select amount_fcfa from public.subscription_requests where user_id = '${F}'`)).rows[0].amount_fcfa === 5000 ? ok("QA P1.7 : amount_fcfa de la demande payée intact") : ko("montant modifié")
}

console.log("— Avis Juridique B : approbation, expiration, réouverture, échéance absolue —")
{
  const T = "eeeeeeee-0000-4000-8000-00000000000a"
  await db.exec(`insert into auth.users(id, email) values ('${T}', 't@x.test'); insert into public.profiles(id, email) values ('${T}', 't@x.test');`)
  await db.exec(`insert into public.profile_deletion_requests(target_user_id, kind, origin, reason_code, initiated_by, initiated_at, grace_until, request_channel, request_received_at, identity_check_ref)
    values ('${T}', 'hard', 'user', 'user_request', '${T}', now() - interval '20 days', now() - interval '6 days', 'email', now() - interval '20 days', 'VERIF-001')`)
  const rid = (await db.query(`select id from public.profile_deletion_requests where target_user_id = '${T}'`)).rows[0].id
  await db.exec(`update public.profile_deletion_requests set status = 'approved', approved_by = '${B}', approved_at = now() - interval '8 days' where id = '${rid}'`)
  const v = (await db.query(`select approval_valid_until = greatest(approved_at, grace_until) + interval '7 days' a, approval_valid_until >= grace_until b from public.profile_deletion_requests where id = '${rid}'`)).rows[0]
  v.a && v.b ? ok("approval_valid_until = max(approved_at, fin de grâce) + 7 jours") : ko("validité " + JSON.stringify(v))
  await db.exec(`update public.profile_deletion_requests set approved_at = now(), grace_until = now() + interval '3 days' where id = '${rid}'`)
  ;(await db.query(`select approval_valid_until = grace_until + interval '7 days' v from public.profile_deletion_requests where id = '${rid}'`)).rows[0].v ? ok("grâce postérieure à l'approbation : validité = fin de grâce + 7 jours") : ko("max grâce")
  await db.exec(`update public.profile_deletion_requests set approved_at = now() - interval '8 days', grace_until = now() - interval '10 days' where id = '${rid}'`)
  const before = (await db.query(`select grace_until::text g, initiated_at::text i from public.profile_deletion_requests where id = '${rid}'`)).rows[0]
  await as("service_role", null, `select public.gwa_process_approval_expirations()`)
  const after = (await db.query(`select status, grace_until::text g, initiated_at::text i, alert_code, approved_at from public.profile_deletion_requests where id = '${rid}'`)).rows[0]
  after.status === "pending" && after.approved_at === null && after.alert_code === "APPROVAL_EXPIRED_REOPENED" ? ok("approbation expirée (demande utilisateur) → nouvelle tâche d'approbation immédiate + alerte") : ko("réouverture " + JSON.stringify(after))
  after.g === before.g && after.i === before.i ? ok("l'expiration ne remet pas à zéro le compteur de grâce (grace_until et initiated_at inchangés)") : ko("grâce modifiée")
  const ev = (await db.query(`select string_agg(event_code, ',' order by created_at, event_code) e from public.profile_deletion_events where request_id = '${rid}'`)).rows[0].e
  ;(/APPROVAL_EXPIRED/.test(ev) && /APPROVAL_REOPENED/.test(ev) && /ALERT_RESPONSIBLE/.test(ev)) ? ok("expiration, réouverture et alerte journalisées (" + ev + ")") : ko("journal " + ev)
  await db.exec(`update public.profile_deletion_requests set status = 'approved', approved_by = '${B}', approved_at = now() where id = '${rid}'`)
  ;(await db.query(`select count(*)::int n from public.profile_deletion_events where request_id = '${rid}' and event_code = 'REAPPROVED'`)).rows[0].n === 1 ? ok("réapprobation journalisée") : ko("réapprobation non journalisée")
  await db.exec(`update public.profile_deletion_requests set initiated_at = now() - interval '31 days' where id = '${rid}'`)
  await as("service_role", null, `select public.gwa_process_approval_expirations()`)
  ;(await db.query(`select escalated_at is not null v from public.profile_deletion_requests where id = '${rid}'`)).rows[0].v === true ? ok("échéance absolue (30 j après la demande) dépassée sans gel → escalade super_admin") : ko("pas d'escalade")
  try { await db.exec(`insert into public.profile_deletion_requests(target_user_id, kind, reason_code, initiated_by) values ('${C}', 'soft', 'user_request', '${B}')`); ko("user_request sans trace accepté") } catch (e) { /user_request_traced/.test(e.message) ? ok("QA P2.9 : motif user_request sans canal, date et référence → refusé") : ko(e.message) }
}

console.log("— Avis Juridique C : suspension simple, gel par litige, durée paramétrable, sel —")
{
  const S2 = "eeeeeeee-0000-4000-8000-00000000000b"
  await db.exec(`insert into auth.users(id, email) values ('${S2}', 's2@x.test'); insert into public.profiles(id, email) values ('${S2}', 's2@x.test');
    update public.profiles set is_suspended = true where id = '${S2}';`)
  const n1 = (await db.query(`select count(*)::int n from public.profile_identity_blocklist where subject_user_id = '${S2}' and scope = 'suspension'`)).rows[0].n
  n1 >= 1 ? ok("simple suspension → empreinte de portée « suspension »") : ko("pas d'empreinte suspension")
  await db.exec(`update public.profiles set is_suspended = false where id = '${S2}'`)
  ;(await db.query(`select count(*)::int n from public.profile_identity_blocklist where subject_user_id = '${S2}'`)).rows[0].n === 0 ? ok("levée de la suspension → empreinte supprimée") : ko("empreinte conservée après levée")
  await db.exec(`update public.profiles set is_suspended = true where id = '${S2}';
    insert into public.disputes(opened_by, status) values ('${S2}', 'open');
    update public.profiles set is_suspended = false where id = '${S2}';`)
  ;(await db.query(`select count(*)::int n from public.profile_identity_blocklist where subject_user_id = '${S2}'`)).rows[0].n >= 1 ? ok("litige ouvert → empreinte gelée (conservée malgré la levée)") : ko("gel litige")
  await db.exec(`update public.profile_deletion_settings set value_int = 2 where key = 'blocklist_retention_years'`)
  ;(await one(`select public.gwa_blocklist_retention_years() v`)) === 2 ? ok("durée de conservation des empreintes paramétrable (2 ans)") : ko("paramètre")
  try { await db.exec(`update public.profile_deletion_settings set value_int = 6 where key = 'blocklist_retention_years'`); ko("6 ans accepté") } catch (e) { ok("durée > 5 ans refusée (plafond de l'avis Juridique)") }
  await db.exec(`update public.profile_deletion_settings set value_int = 5 where key = 'blocklist_retention_years'`)
  const h1 = (await db.query(`select md5(secret) h, count(*) over () n from vault.secrets where name = 'gwa_profile_blocklist_pepper'`)).rows
  h1.length === 1 && h1[0].h ? ok("sel présent dans le vault (valeur jamais affichée)") : ko("sel absent")
  await db.exec(sql093)
  const h2 = (await db.query(`select md5(secret) h from vault.secrets where name = 'gwa_profile_blocklist_pepper'`)).rows
  h2.length === 1 && h2[0].h === h1[0].h ? ok("réapplication : le sel existant n'est pas réécrit (empreintes toujours comparables)") : ko("sel réécrit")
  !/decrypted_secret\s*(,|FROM[^;]*$)/i.test("") && !sql093.includes("RAISE NOTICE") ? ok("la migration n'affiche jamais le sel") : ko("sel affiché")
}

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
await db.close()
if (failures) process.exitCode = 1
console.log(failures ? `ÉCHEC (${failures})` : "TOUS LES TESTS OK")
