// Simulation PGlite de 097 (suivi #90, QA @7c2bdf8 P2) après 093 (+ rollbacks).
// Fixture : celle de 093_profile_soft_delete.pglite.mjs. sur un schéma qui reproduit les éléments prod
// utiles (09/12/2026, lecture catalogue) : grants table/colonnes de profiles, trigger
// trg_0 (086), FK profiles.id → auth.users ON DELETE CASCADE, FK bloquantes (NO ACTION),
// default privileges (ALL pour service_role), audit_logs avec sa contrainte de sévérité prod,
// auth.sessions / auth.refresh_tokens, RLS products (policies prod), subscription_requests.
// Usage : node scripts/schema/tests/097_profile_deletion_admin_direct.pglite.mjs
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
const sql093bS = readFileSync(W + "093b_storage.sql", "utf8")
const sql093bSRb = readFileSync(W + "093b_storage.rollback.sql", "utf8")
const sql093bR = readFileSync(W + "093b_realtime.sql", "utf8")
const sql093bRRb = readFileSync(W + "093b_realtime.rollback.sql", "utf8")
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
create table auth.users(id uuid primary key, email text, phone text, encrypted_password varchar default 'hash', raw_user_meta_data jsonb default '{"full_name":"x"}', email_change varchar default '', phone_change text default '', banned_until timestamptz);
create table auth.identities(id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id) on delete cascade, identity_data jsonb);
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
create table public.messages(id uuid primary key default gen_random_uuid(), sender_id uuid references public.profiles(id),
  conversation_id uuid, content text not null default 'bonjour', is_read boolean default false, message_type text default 'text',
  media_url text, is_edited boolean default false, status text default 'sent', read_at timestamptz);
create table public.verification_requests(id uuid primary key default gen_random_uuid(), user_id uuid, request_type text not null default 'kyc', documents jsonb, notes text, status text default 'pending');
-- Fonctions SECURITY DEFINER prod (078, lecture catalogue 16/12) exécutables par authenticated
create function public.mark_messages_read(p_conversation_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.conversations c
    WHERE c.id = p_conversation_id
      AND (c.participant_1 = auth.uid() OR c.participant_2 = auth.uid())
  ) THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  UPDATE public.messages
  SET is_read = true,
      status = 'read',
      read_at = now()
  WHERE conversation_id = p_conversation_id
    AND sender_id IS DISTINCT FROM auth.uid()
    AND is_read IS NOT TRUE;
END;
$function$;
create function public.respond_to_price_offer(p_message_id uuid, p_status text)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_msg record;
  v_payload jsonb;
  v_content text;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF p_status IS NULL OR p_status NOT IN ('accepted', 'declined') THEN
    RAISE EXCEPTION 'invalid_status';
  END IF;

  SELECT m.id, m.sender_id, m.content, m.message_type, c.participant_1, c.participant_2
    INTO v_msg
  FROM public.messages m
  JOIN public.conversations c ON c.id = m.conversation_id
  WHERE m.id = p_message_id
  FOR UPDATE OF m;

  IF NOT FOUND
     OR auth.uid() NOT IN (v_msg.participant_1, v_msg.participant_2)
     OR v_msg.sender_id = auth.uid() THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF v_msg.message_type IS DISTINCT FROM 'offer' THEN
    RAISE EXCEPTION 'not_an_offer';
  END IF;

  BEGIN
    v_payload := v_msg.content::jsonb;
  EXCEPTION WHEN others THEN
    RAISE EXCEPTION 'not_an_offer';
  END;
  IF v_payload->>'kind' IS DISTINCT FROM 'price_offer' THEN
    RAISE EXCEPTION 'not_an_offer';
  END IF;
  IF coalesce(v_payload->>'status', 'pending') <> 'pending' THEN
    RAISE EXCEPTION 'offer_already_answered';
  END IF;

  v_content := jsonb_set(v_payload, '{status}', to_jsonb(p_status))::text;

  UPDATE public.messages
  SET content = v_content,
      is_edited = true
  WHERE id = p_message_id;

  RETURN v_content;
END;
$function$;
revoke all on function public.mark_messages_read(uuid) from public, anon;
revoke all on function public.respond_to_price_offer(uuid, text) from public, anon;
grant execute on function public.mark_messages_read(uuid), public.respond_to_price_offer(uuid, text) to authenticated, service_role;
-- Storage simulé (policies prod d'écriture « dossier = auth.uid() »)
create schema storage; grant usage on schema storage to anon, authenticated, service_role;
create table storage.buckets(id text primary key, public boolean default false);
create table storage.objects(id uuid primary key default gen_random_uuid(), bucket_id text, name text, owner uuid);
create function storage.foldername(name text) returns text[] language sql immutable as $$ select (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1) - 1] $$;
alter table storage.objects enable row level security;
create policy avatars_insert_own_folder on storage.objects for insert to authenticated with check (bucket_id = 'avatars' and (storage.foldername(name))[1] = (auth.uid())::text);
create policy avatars_update_own_folder on storage.objects for update to authenticated using (bucket_id = 'avatars' and (storage.foldername(name))[1] = (auth.uid())::text);
create policy avatars_delete_own_folder on storage.objects for delete to authenticated using (bucket_id = 'avatars' and (storage.foldername(name))[1] = (auth.uid())::text);
create policy own_objects_select on storage.objects for select to authenticated using ((storage.foldername(name))[1] = (auth.uid())::text);
grant select, insert, update, delete on storage.objects to anon, authenticated;
grant all on storage.objects, storage.buckets to service_role;
-- Realtime simulé (policies prod room_members_*, propriétaire distinct dans le test de propriété)
create schema realtime; grant usage on schema realtime to anon, authenticated, service_role;
create table realtime.messages(id uuid primary key default gen_random_uuid(), topic text, extension text, payload jsonb);
alter table realtime.messages enable row level security;
create policy room_members_send_broadcast on realtime.messages for insert to authenticated with check (extension in ('broadcast', 'presence'));
create policy room_members_receive_broadcast on realtime.messages for select to authenticated using (extension in ('broadcast', 'presence'));
grant select, insert, update on realtime.messages to anon, authenticated;
insert into storage.buckets(id) values ('avatars'), ('kyc-documents'), ('products'), ('posts'), ('community'), ('cooperatives'), ('chat-media'), ('documents'), ('orders');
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
    await q(`select proname, pg_get_functiondef(oid) d from pg_proc where proname in ('mark_messages_read', 'respond_to_price_offer') order by 1`),
    await q(`select polname, polpermissive, polcmd from pg_policy where polrelid = 'storage.objects'::regclass order by 1`),
    await q(`select polname, polpermissive, polcmd from pg_policy where polrelid = to_regclass('realtime.messages') order by 1`),
    await q(`select column_name from information_schema.columns where table_schema = 'auth' and table_name = 'users' order by 1`),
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
const sql097 = readFileSync(W + "097_profile_deletion_admin_direct.sql", "utf8")
const sql097Rb = readFileSync(W + "097_profile_deletion_admin_direct.rollback.sql", "utf8")
const sql097Verify = readFileSync(W + "tests/097_profile_deletion_admin_direct_verify.sql", "utf8")
const one = async (q) => (await db.query(q)).rows[0]
const schemaSnap = async () => JSON.stringify([
  (await db.query("select proname, md5(pg_get_functiondef(oid)) d, proacl::text a from pg_proc where pronamespace = 'public'::regnamespace order by 1, d")).rows,
  (await db.query("select tgrelid::regclass::text t, tgname from pg_trigger where not tgisinternal order by 1, 2")).rows,
  (await db.query("select conrelid::regclass::text t, conname, pg_get_constraintdef(oid) d from pg_constraint order by 1, 2, 3")).rows,
])
const h = (s) => createHash("sha256").update(s).digest("hex")

console.log("— Prérequis : 097 sans 093 —")
{
  const d0 = new PGlite({ extensions: { pgcrypto } })
  let m = "ok"
  try { await d0.exec(sql097) } catch (e) { m = e.message }
  /097 : 093 doit/.test(m) ? ok("097 sur une base sans 093 → échec explicite") : ko("097 sans 093 : " + m)
  await d0.close()
}

const after093 = await schemaSnap()
const fn093 = (await one("select pg_get_functiondef('public.gwa_execute_claimed_purge(uuid)'::regprocedure) d")).d

console.log("— Application 097 —")
await db.exec(sql097)
{
  const rows = (await db.query(sql097Verify)).rows
  const bad = rows.filter((x) => x.ok !== true)
  bad.length === 0 ? ok("verify 097 : " + rows.length + "/" + rows.length) : ko("verify 097 : " + JSON.stringify(bad))
  await db.exec(sql097)
  const rows2 = (await db.query(sql097Verify)).rows
  rows2.every((x) => x.ok === true) ? ok("097 réappliquée : idempotente, verify toujours vert") : ko("réapplication")
}

console.log("— QA @7c2bdf8 P2 : suppression admin directe d'un compte en attente de purge —")
let n = 0
const setup = async (status = "approved") => {
  const id = "eeeeeeee-0000-4000-8000-00000000a" + String(++n).padStart(3, "0")
  await db.exec("insert into auth.users(id, email) values ('" + id + "', 'ad" + n + "@x.test'); insert into public.profiles(id, email) values ('" + id + "', 'ad" + n + "@x.test');")
  await as("service_role", null, "select public.gwa_soft_delete_profile('" + id + "', '" + B + "', 'fake_profile', 'gwa')")
  await db.exec("insert into public.profile_deletion_requests(target_user_id, kind, reason_code, initiated_by, grace_until) values ('" + id + "', 'hard', 'fake_profile', '" + B + "', now() - interval '1 day')")
  const rid = await one("select id, pseudo_id from public.profile_deletion_requests where target_user_id = '" + id + "' and kind = 'hard'")
  if (status === "approved") await db.exec("update public.profile_deletion_requests set status = 'approved', approved_by = '" + C + "', approved_at = now() where id = '" + rid.id + "'")
  return { id, rid: rid.id, pseudo: rid.pseudo_id }
}
const req = async (rid) => one("select status, target_user_id, purge_claimed_at, executed_at is not null ex, audit_retention_until is not null ret from public.profile_deletion_requests where id = '" + rid + "'")
const queue = async (id) => one("select string_agg(bucket_id, ',' order by bucket_id) b, bool_and(prefix = '" + id + "/') p, bool_and(status = 'pending') s, count(*)::int n from public.profile_storage_erasure_queue where user_id = '" + id + "'")
const ev = async (rid, code) => (await one("select count(*)::int n from public.profile_deletion_events where request_id = '" + rid + "' and event_code = '" + code + "'")).n
const gone = async (id) => (await one("select count(*)::int n from auth.users where id = '" + id + "'")).n === 0
const exec = async (rid) => (await as("service_role", null, "select public.gwa_execute_claimed_purge('" + rid + "') v")).rows[0].v
const claim = async (rid) => (await as("service_role", null, "select public.gwa_claim_purge('" + rid + "') v")).rows[0].v
const ALL = "avatars,chat-media,community,cooperatives,documents,kyc-documents,orders,posts,products"
{
  const { id, rid, pseudo } = await setup()
  await db.exec("delete from auth.users where id = '" + id + "'")
  const q = await req(rid)
  const s = await queue(id)
  ;(await gone(id)) && q.status === "executed" && q.target_user_id === null && q.ex && q.ret ? ok("approved non réclamée + suppression admin → demande executed, target_user_id NULL, executed_at et conservation posés") : ko("approved : " + JSON.stringify(q))
  s.n === 9 && s.b === ALL && s.p === true && s.s === true ? ok("suppression admin → 9 préfixes Storage (uuid/) en file, pending, comme gwa_execute_claimed_purge") : ko("file : " + JSON.stringify(s))
  const e = await one("select count(*)::int n, bool_and(pseudo_id = '" + pseudo + "') ps, bool_and(actor is null) na from public.profile_deletion_events where request_id = '" + rid + "' and event_code = 'AUTH_USER_DELETED_OUTSIDE_PURGE'")
  e.n === 1 && e.ps === true && e.na === true ? ok("audit : 1 événement AUTH_USER_DELETED_OUTSIDE_PURGE (request_id + pseudo_id, actor NULL)") : ko("audit : " + JSON.stringify(e))
  const leak = (await one("select count(*)::int n from public.profile_deletion_events e where e.request_id = '" + rid + "' and (e.pseudo_id = '" + id + "' or e.actor = '" + id + "')")).n
  leak === 0 ? ok("audit : aucun identifiant du compte supprimé") : ko("audit : user_id présent")
  const later = await exec(rid)
  later === "ALREADY_DELETED" && (await ev(rid, "AUTH_USER_DELETED_OUTSIDE_PURGE")) === 1 ? ok("execute ultérieur → ALREADY_DELETED, pas de doublon") : ko("execute ultérieur : " + later)
}
{
  const { id, rid } = await setup()
  const c = await claim(rid)
  const claimed = (await req(rid)).purge_claimed_at !== null
  await db.exec("delete from auth.users where id = '" + id + "'")
  const q = await req(rid)
  c === "OK" && claimed && q.status === "executed" && q.purge_claimed_at === null && (await queue(id)).n === 9 ? ok("approved réclamée + suppression admin → executed, réclamation libérée, 9 préfixes en file") : ko("réclamée : " + c + " " + claimed + " " + JSON.stringify(q))
}
{
  const { id, rid } = await setup()
  await db.exec("delete from public.profiles where id = '" + id + "'")
  await db.exec("delete from auth.users where id = '" + id + "'")
  const q = await req(rid)
  q.status === "executed" && (await queue(id)).n === 9 ? ok("profil déjà retiré puis DELETE auth.users → executed, 9 préfixes en file") : ko("service_role : " + JSON.stringify(q))
}
{
  const { id, rid } = await setup("pending")
  await db.exec("delete from auth.users where id = '" + id + "'")
  const q = await req(rid)
  q.status === "cancelled" && q.target_user_id === null && (await queue(id)).n === 9 && (await ev(rid, "AUTH_USER_DELETED_OUTSIDE_PURGE")) === 1 ? ok("demande pending (jamais approuvée) + suppression admin → cancelled, cible NULL, 9 préfixes en file, audit") : ko("pending : " + JSON.stringify(q))
}
{
  const id = "eeeeeeee-0000-4000-8000-00000000afff"
  await db.exec("insert into auth.users(id, email) values ('" + id + "', 'none@x.test'); insert into public.profiles(id, email) values ('" + id + "', 'none@x.test'); delete from auth.users where id = '" + id + "'")
  ;(await gone(id)) && (await queue(id)).n === 0 ? ok("compte sans demande : suppression inchangée, rien en file") : ko("sans demande")
}

console.log("— Non-régression : purge normale —")
{
  const { id, rid } = await setup()
  await claim(rid)
  const r = await exec(rid)
  const q = await req(rid)
  r === "DELETED" && q.status === "approved" && q.target_user_id === id && (await queue(id)).n === 9 && (await ev(rid, "AUTH_USER_DELETED_SQL")) === 1 && (await ev(rid, "AUTH_USER_DELETED_OUTSIDE_PURGE")) === 0 ? ok("purge normale → DELETED, demande encore approved jusqu'à la clôture API, 9 préfixes, 1 AUTH_USER_DELETED_SQL, aucun événement 097") : ko("purge normale : " + r + " " + JSON.stringify(q))
  await as("service_role", null, "select public.gwa_mark_deletion_executed('" + rid + "')")
  const q2 = await req(rid)
  q2.status === "executed" && q2.target_user_id === null ? ok("clôture API gwa_mark_deletion_executed inchangée") : ko("clôture : " + JSON.stringify(q2))
  const again = await exec(rid)
  again === "ALREADY_DELETED" ? ok("second execute → ALREADY_DELETED") : ko("second : " + again)
}
{
  const a = await setup()
  await claim(a.rid)
  await exec(a.rid)
  const b = await setup()
  await db.exec("delete from auth.users where id = '" + b.id + "'")
  ;(await req(b.rid)).status === "executed" ? ok("après une purge normale (même session), suppression admin d'une autre demande → traitée par 097") : ko("marqueur résiduel")
}
{
  const { id, rid } = await setup()
  await claim(rid)
  await as("service_role", null, "select public.gwa_restore_profile('" + id + "')")
  let d = "deleted"
  try { await db.exec("delete from auth.users where id = '" + id + "'") } catch (e) { d = e.message }
  const q = await req(rid)
  d === "deleted" && q.status === "cancelled" && (await queue(id)).n === 0 ? ok("P1-1 : claim → restauration → suppression admin autorisée, demande cancelled inchangée") : ko("P1-1 : " + d + " " + JSON.stringify(q))
}
{
  const { id, rid } = await setup()
  await claim(rid)
  await as("service_role", null, "insert into public.profile_deletion_holds(target_user_id, hold_type, placed_by) values ('" + id + "', 'complaint', '" + B + "')")
  let d = "deleted"
  try { await db.exec("delete from auth.users where id = '" + id + "'") } catch (e) { d = e.message }
  /PURGE_ABORTED_STATE_CHANGED/.test(d) && !(await gone(id)) && (await req(rid)).status === "approved" && (await queue(id)).n === 0 ? ok("gel intercalé : DELETE refusé, demande approved conservée, rien en file") : ko("gel : " + d)
}
await denied("authenticated", A, "select public.gwa_profile_deletion_on_auth_delete()", "EXECUTE gwa_profile_deletion_on_auth_delete")

console.log("— QA @cfa2608 : marqueur infalsifiable (table privée) —")
{
  const priv = async (role) => (await one("select has_table_privilege('" + role + "', 'public.gwa_purge_in_progress', 'SELECT, INSERT, UPDATE, DELETE') v")).v
  !(await priv("anon")) && !(await priv("authenticated")) && !(await priv("service_role")) ? ok("gwa_purge_in_progress : aucun droit SELECT/INSERT/UPDATE/DELETE pour anon, authenticated, service_role") : ko("droits table privée")
  for (const role of ["anon", "authenticated"]) {
    await denied(role, A, "insert into public.gwa_purge_in_progress(txid, request_id) values (txid_current(), gen_random_uuid())", "INSERT gwa_purge_in_progress")
    await denied(role, A, "select * from public.gwa_purge_in_progress", "SELECT gwa_purge_in_progress")
  }
  // client qui pose l'ancien marqueur GUC (transaction puis session) : le trigger agit quand même
  {
    const { id, rid } = await setup()
    await db.exec("begin")
    await as("authenticated", A, "select set_config('gwa.purge_request', '" + rid + "', true)")
    await as("authenticated", A, "select set_config('gwa.purge_request', '" + rid + "', false)")
    await db.exec("delete from auth.users where id = '" + id + "'")
    await db.exec("commit")
    await db.exec("select set_config('gwa.purge_request', '', false)")
    const q = await req(rid)
    q.status === "executed" && (await queue(id)).n === 9 ? ok("authenticated pose gwa.purge_request (local et session) → suppression admin toujours traitée : executed, 9 préfixes") : ko("GUC falsifié : " + JSON.stringify(q))
  }
  {
    const { id, rid } = await setup()
    await as("anon", null, "select set_config('gwa.purge_request', '" + rid + "', false)")
    await db.exec("delete from auth.users where id = '" + id + "'")
    await db.exec("select set_config('gwa.purge_request', '', false)")
    ;(await req(rid)).status === "executed" ? ok("anon pose gwa.purge_request (session) → sans effet sur le trigger") : ko("GUC anon")
  }
  // ligne résiduelle d'une autre transaction (même demande) : ignorée
  {
    const { id, rid } = await setup()
    await db.exec("insert into public.gwa_purge_in_progress(txid, request_id) values (1, '" + rid + "')")
    await db.exec("delete from auth.users where id = '" + id + "'")
    ;(await req(rid)).status === "executed" && (await queue(id)).n === 9 ? ok("ligne privée d'une autre transaction → ignorée, suppression admin traitée") : ko("ligne résiduelle")
    await db.exec("delete from public.gwa_purge_in_progress")
  }
  ;(await one("select count(*)::int n from public.gwa_purge_in_progress")).n === 0 ? ok("table privée vide après les purges normales (ligne retirée dans la transaction)") : ko("table privée non vide")
}

console.log("— Rollbacks 097 —")
{
  const notices = []
  await db.exec(sql097Rb, { onNotice: (x) => notices.push(String(x.message || "")) })
  const t = (await one("select count(*)::int n from pg_trigger where tgname = 'trg_profile_deletion_outside_purge'")).n
  const f = (await one("select to_regprocedure('public.gwa_profile_deletion_on_auth_delete()') is null v")).v
  const fn = (await one("select pg_get_functiondef('public.gwa_execute_claimed_purge(uuid)'::regprocedure) d")).d
  t === 0 && f === true ? ok("rollback 097 : trigger et fonction retirés") : ko("rollback objets")
  fn === fn093 ? ok("rollback 097 : gwa_execute_claimed_purge identique à 093") : ko("rollback fonction différente")
  notices.some((x) => /contrainte conservée/.test(x)) ? ok("rollback 097 avec événements 097 présents : contrainte conservée (NOTICE), sans échec") : ko("notice rollback : " + notices.join("|"))
  const s = await setup()
  await db.exec("delete from auth.users where id = '" + s.id + "'")
  ;(await req(s.rid)).status === "approved" ? ok("après rollback : comportement 093 (demande reste approved)") : ko("comportement après rollback")
  await db.exec("delete from public.profile_deletion_events where event_code = 'AUTH_USER_DELETED_OUTSIDE_PURGE'")
  await db.exec(sql097)
  await db.exec(sql097Rb)
  const snap = await schemaSnap()
  snap === after093 ? ok("rollback 097 sans événement 097 : schéma identique à l'état après 093 (fonctions, ACL, triggers, contraintes)") : ko("rollback non exact")
  await db.exec(sql097Rb)
  ;(await schemaSnap()) === after093 ? ok("rollback 097 rejouable (idempotent)") : ko("rollback rejoué")
  await db.exec(sql097)
  let rb093 = "ok"
  try { await db.exec(sqlRb) } catch (e) { rb093 = e.message }
  console.log("rollback 093 après 097 :", rb093)
  rb093 === "ok" ? ok("rollback 093 après 097 (ordre déconseillé) : passe") : ko("rollback 093 après 097 : " + rb093)
  {
    const id = "eeeeeeee-0000-4000-8000-00000000ab00"
    let d = "deleted"
    try { await db.exec("insert into auth.users(id, email) values ('" + id + "', 'rb@x.test'); delete from auth.users where id = '" + id + "'") } catch (e) { d = e.message }
    d === "deleted" ? ok("après rollback 093 sans rollback 097 : le trigger 097 restant ne bloque pas la suppression d'un compte") : ko("trigger restant : " + d)
  }
}

await db.close()
if (failures) process.exitCode = 1
console.log(failures ? "ÉCHEC (" + failures + ")" : "TOUS LES TESTS OK")
console.log("sha256 097 :", h(sql097), "\nsha256 rollback :", h(sql097Rb), "\nsha256 verify :", h(sql097Verify), "\nsha256 PGlite :", h(readFileSync(new URL("./097_profile_deletion_admin_direct.pglite.mjs", import.meta.url), "utf8")))
