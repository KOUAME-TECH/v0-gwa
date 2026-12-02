// Rejeu de 085, 086 et 087 (et de leurs rollbacks) sous PGlite sur le schéma de PROD relevé le 02/12/2026 en lecture seule
// (colonnes, policies, grants par colonne, vue profiles_public, triggers et fonctions prod ; 083 et 084 DÉJÀ appliquées).
// Usage : npm i --no-save @electric-sql/pglite && node scripts/schema/tests/replay_prod_2026-12-02.pglite.mjs
import { PGlite } from "@electric-sql/pglite"
import { readFileSync } from "node:fs"
import { createHash } from "node:crypto"
const W = new URL("../", import.meta.url).pathname
const F = (n) => readFileSync(W + n, "utf8")
const db = new PGlite()
const ok = (m) => console.log("OK  ", m)
const ko = (m) => { console.log("FAIL", m); process.exitCode = 1 }
const eq = (label, got, want) => (JSON.stringify(got) === JSON.stringify(want) ? ok(label) : ko(`${label} : ${JSON.stringify(got)} ≠ ${JSON.stringify(want)}`))
async function as(role, uid, sql) {
  const claims = JSON.stringify({ role, sub: uid })
  await db.exec(`reset role; select set_config('request.jwt.claims', '${claims}', false); set role ${role};`)
  try { return await db.query(sql) } finally { await db.exec("reset role; select set_config('request.jwt.claims', '', false)") }
}
const denied = async (label, role, sql) => { try { await as(role, U, sql); ko(label + " : AUTORISÉ") } catch (e) { /permission denied|does not exist|42501|42703/.test(String(e.message)) ? ok(label + " → " + String(e.message).split("\n")[0]) : ko(label + " : erreur inattendue " + e.message) } }
const U = "11111111-1111-1111-1111-111111111111", V = "22222222-2222-2222-2222-222222222222"
const cols = JSON.parse(F("tests/fixtures/profiles_select_columns_prod_2026-12-02.json"))
const prodFns = JSON.parse(F("tests/fixtures/prod_funcs_2026-12-02.json"))
const grantCols = [...cols.profiles_select_columns_safe, ...cols.scg_columns].sort().join(", ")

console.log("— Schéma de prod du 02/12/2026 —")
await db.exec(`
create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
grant usage on schema public to anon, authenticated, service_role;
create schema auth; grant usage on schema auth to anon, authenticated, service_role;
create function auth.uid() returns uuid language sql stable as $$ select nullif(nullif(current_setting('request.jwt.claims', true),'')::jsonb->>'sub','')::uuid $$;
create function auth.role() returns text language sql stable as $$ select nullif(current_setting('request.jwt.claims', true),'')::jsonb->>'role' $$;
`)
await db.exec(F("tests/fixtures/scg_5c_prod_columns.sql"))
await db.exec(`
alter table public.profiles
  alter column is_verified set default false, alter column rating set default 0, alter column total_reviews set default 0,
  alter column created_at set default now(), alter column updated_at set default now(), alter column is_suspended set default false,
  alter column scg_criteria set default '{"kyc": 0, "network": 0, "quality": 0, "reviews": 0, "activity": 0, "transactions": 0}'::jsonb,
  alter column scg_score set default 0, alter column scg_badge set default 'debut', alter column scg_bancable set default false,
  alter column profile_completion_pct set default 0, alter column rccm_verified set default false,
  alter column subscription_tier set default 'free', alter column phone_verified set default false,
  alter column notify_push set default true, alter column notify_sms set default true;
alter table public.verification_requests alter column id set default gen_random_uuid(), alter column status set default 'pending';
alter table public.scg_scores alter column id set default gen_random_uuid();
create table public.scg_history(id uuid primary key default gen_random_uuid(), profile_id uuid references public.profiles(id) on delete cascade, score_total integer, badge text, snapshot_date date default current_date, unique(profile_id, snapshot_date));
alter table public.scg_scores add constraint scg_scores_user_fk foreign key (user_id) references public.profiles(id) on delete cascade;
alter table public.profiles enable row level security; alter table public.verification_requests enable row level security;
alter table public.scg_scores enable row level security; alter table public.scg_history enable row level security;
create policy profiles_select_all on public.profiles for select using (true);
create policy profiles_insert_own on public.profiles for insert with check ((select auth.uid()) = id);
create policy profiles_update_own on public.profiles for update using ((select auth.uid()) = id);
create policy profiles_delete_own on public.profiles for delete using ((select auth.uid()) = id);
create policy verification_insert on public.verification_requests for insert with check ((select auth.uid()) = user_id);
create policy verification_select_admin on public.verification_requests for select using ((select auth.uid()) = user_id);
create policy scg_scores_select_own on public.scg_scores for select using ((select auth.uid()) = user_id);
create policy scg_history_owner on public.scg_history for select using ((select auth.uid()) = profile_id);
-- grants prod : profiles = privilèges de colonnes seulement pour SELECT (anon et authenticated), pas de SELECT au niveau table
grant select (${grantCols}) on public.profiles to anon, authenticated;
grant insert, update, delete, truncate, references, trigger on public.profiles to authenticated;
grant all on public.profiles, public.verification_requests, public.scg_scores, public.scg_history to service_role;
grant all on public.verification_requests to anon, authenticated;
grant select on public.scg_scores, public.scg_history to anon, authenticated;
-- vue prod
create view public.profiles_public with (security_invoker = true) as
  select id, full_name, avatar_url, bio, user_type, country, city, is_verified, rating, total_reviews, production_type, scg_score, scg_badge, scg_bancable, created_at, sub_type, profile_completion_pct from public.profiles;
grant all on public.profiles_public to anon, authenticated, service_role;
-- profile_self (prod)
create function public.profile_self() returns setof public.profiles language sql stable security definer set search_path to 'public' as $$ select * from public.profiles where id = auth.uid() $$;
revoke execute on function public.profile_self() from public, anon; grant execute on function public.profile_self() to authenticated, service_role;
`)
// fonctions et triggers prod (relevés)
await db.exec(prodFns.protect_profile_privileged_columns + ";")
await db.exec(prodFns.calc_profile_completion + ";")
await db.exec(`create function public.snapshot_scg_daily() returns trigger language plpgsql set search_path to 'public' as $f$
begin insert into public.scg_history (profile_id, score_total, badge, snapshot_date) values (new.user_id, new.score_total, new.badge, current_date) on conflict (profile_id, snapshot_date) do update set score_total = excluded.score_total, badge = excluded.badge; return new; end $f$;
create trigger trg_scg_snapshot after insert or update on public.scg_scores for each row execute function public.snapshot_scg_daily();
create trigger trg_profile_completion before insert or update on public.profiles for each row execute function calc_profile_completion();
create trigger trg_protect_profile_privileged before update on public.profiles for each row execute function protect_profile_privileged_columns();`)
// 083 et 084 : appliquées en prod (registre 20261125130619 / 20261125130627) → rejeu des fichiers du dépôt
await db.exec(F("083_scg_max_1000.sql")); await db.exec(F("084_scg_write_lockdown.sql"))
const norm = (s) => s.replace(/\s+/g, " ").replace(/;\s*$/, "").trim()
const dep = (await db.query(`select pg_get_functiondef('public.protect_profile_scg_on_insert'::regproc) d`)).rows[0].d
eq("fonction 084 du dépôt = fonction relevée en prod le 02/12/2026", norm(dep), norm(prodFns.protect_profile_scg_on_insert))
const trg = async () => (await db.query(`select string_agg(tgname, ',' order by tgname) t from pg_trigger where tgrelid='public.profiles'::regclass and not tgisinternal`)).rows[0].t
eq("triggers profiles = prod (complétion, protection UPDATE, 084 INSERT)", await trg(), "trg_profile_completion,trg_protect_profile_privileged,trg_protect_profile_scg_insert")

await db.exec(`insert into public.profiles(id, email, full_name, user_type) values ('${U}','u@x.ci','Awa','producteur'),('${V}','v@x.ci','Bintou','acheteur')`)
await as("service_role", null, `update public.profiles set scg_score = 640, scg_badge = 'actif', scg_bancable = true where id = '${U}'`)
await as("service_role", null, `insert into public.scg_scores(user_id, score_total, badge) values ('${U}', 640, 'actif'), ('${V}', 200, 'insuffisant')`)

console.log("— Exposition AVANT 087 (prod aujourd'hui) —")
let r = await as("anon", null, `select id, scg_score, scg_badge, scg_bancable, scg_criteria from public.profiles where id = '${U}'`)
r.rows[0]?.scg_score === 640 ? ok("FAILLE reproduite : anon lit scg_score/badge/bancable/criteria de n'importe quel profil (PostgREST GET /profiles?select=scg_score)") : ko("faille non reproduite")
r = await as("anon", null, `select scg_score from public.profiles_public where id = '${U}'`)
r.rows[0]?.scg_score === 640 ? ok("FAILLE reproduite : anon lit scg_score via profiles_public") : ko("profiles_public non reproduite")

console.log("— Application 085, 086 (deux fois), 087 (deux fois) —")
await db.exec(F("085_scg_5c.sql")); await db.exec(F("085_scg_5c.sql"))
await db.exec(F("086_profile_privileged_fields_lockdown.sql")); await db.exec(F("086_profile_privileged_fields_lockdown.sql"))
await db.exec(F("087_scg_exposure_lockdown.sql")); await db.exec(F("087_scg_exposure_lockdown.sql"))
ok("085, 086, 087 appliquées (idempotentes)")
eq("triggers profiles après 086", await trg(), "trg_0_protect_profile_privileged,trg_profile_completion")

console.log("— Après 087 : simulation PostgREST anon —")
await denied("anon : GET /profiles?select=scg_score", "anon", `select scg_score from public.profiles`)
await denied("anon : GET /profiles?select=scg_badge,scg_bancable,scg_criteria,scg_calculated_at", "anon", `select scg_badge, scg_bancable, scg_criteria, scg_calculated_at from public.profiles`)
await denied("anon : GET /profiles?select=* (échoue entièrement)", "anon", `select * from public.profiles`)
await denied("anon : GET /profiles_public?select=scg_score (colonne absente)", "anon", `select scg_score from public.profiles_public`)
await denied("anon : GET /profiles_public?select=scg_bancable", "anon", `select scg_bancable from public.profiles_public`)
await denied("anon : GET /scg_scores", "anon", `select * from public.scg_scores`)
await denied("anon : GET /scg_history", "anon", `select * from public.scg_history`)
await denied("anon : EXECUTE scg_5c_inputs", "anon", `select public.scg_5c_inputs('${U}')`)
r = await as("anon", null, `select id, full_name, user_type, rating, is_verified from public.profiles where id = '${U}'`)
eq("anon : colonnes publiques du profil toujours lisibles", r.rows[0].full_name, "Awa")
r = await as("anon", null, `select id, full_name, sub_type, profile_completion_pct from public.profiles_public where id = '${U}'`)
eq("anon : profiles_public (sans scg) lisible", r.rows[0].full_name, "Awa")
eq("profiles_public : aucune colonne scg*", (await db.query(`select count(*)::int n from information_schema.columns where table_name='profiles_public' and column_name like 'scg%'`)).rows[0].n, 0)
eq("profiles_public : security_invoker", (await db.query(`select reloptions r from pg_class where oid='public.profiles_public'::regclass`)).rows[0].r, ["security_invoker=true"])

console.log("— Après 087 : authenticated —")
await denied("authenticated : GET /profiles?select=scg_score", "authenticated", `select scg_score from public.profiles`)
await denied("authenticated : GET /profiles?select=*", "authenticated", `select * from public.profiles`)
await denied("authenticated : GET /profiles_public?select=scg_score", "authenticated", `select scg_score from public.profiles_public`)
r = await as("authenticated", U, `select score_total from public.scg_scores`)
eq("authenticated : lit seulement SON score dans scg_scores (RLS)", r.rows.map((x) => x.score_total), [640])
r = await as("authenticated", U, `select score_total from public.scg_history`)
eq("authenticated : lit seulement SON historique", r.rows.map((x) => x.score_total), [640])
r = await as("authenticated", U, `select scg_score, scg_badge, scg_bancable from public.profile_self()`)
eq("authenticated : son propre score via profile_self()", r.rows[0], { scg_score: 640, scg_badge: "actif", scg_bancable: true })
r = await as("authenticated", V, `select scg_score from public.profile_self()`)
eq("authenticated : profile_self() ne renvoie pas le score d'un autre", r.rows[0].scg_score, 0)
await as("authenticated", U, `update public.profiles set full_name = 'Awa K.', city = 'Daloa', bio = 'ok' where id = '${U}'`)
r = await as("authenticated", U, `select full_name, city, user_type, rating from public.profiles where id = '${U}'`)
eq("authenticated : édition du profil et lecture des colonnes publiques OK", [r.rows[0].full_name, r.rows[0].city], ["Awa K.", "Daloa"])
await as("authenticated", U, `update public.profiles set scg_score = 1000 where id = '${U}'`)
eq("authenticated : UPDATE scg_score sans effet (086)", (await as("service_role", null, `select scg_score from public.profiles where id='${U}'`)).rows[0].scg_score, 640)

console.log("— Service role (moteur 5C et drapeau bancable côté serveur) —")
r = await as("service_role", null, `select scg_score, scg_bancable, scg_badge from public.profiles where id = '${U}'`)
eq("service_role : lit scg_* sur profiles", r.rows[0], { scg_score: 640, scg_bancable: true, scg_badge: "actif" })
r = await as("service_role", null, `select public.scg_5c_inputs('${U}') j`)
eq("service_role : scg_5c_inputs OK", typeof r.rows[0].j, "object")
await as("service_role", null, `update public.profiles set scg_score = 700, scg_bancable = true where id = '${U}'`)
await as("service_role", null, `insert into public.scg_scores(user_id, score_total, badge, model_version, c_character) values ('${U}', 700, 'actif', 'v2', 70)`)
ok("service_role : écrit scg_* et scg_scores (5C)")
eq("policies SELECT scg_* réservées à authenticated", (await db.query(`select string_agg(policyname||':'||roles::text, ',' order by policyname) p from pg_policies where tablename in ('scg_scores','scg_history')`)).rows[0].p, "scg_history_owner:{authenticated},scg_scores_select_own:{authenticated}")

console.log("— Rollbacks (087, 086, 085) puis ré-application —")
await db.exec(F("087_scg_exposure_lockdown.rollback.sql"))
r = await as("anon", null, `select scg_score from public.profiles where id = '${U}'`)
r.rows[0].scg_score === 700 ? ok("rollback 087 : état prod d'avant (score lisible par anon) rétabli") : ko("rollback 087")
r = await as("anon", null, `select scg_score from public.profiles_public where id = '${U}'`)
ok("rollback 087 : profiles_public avec scg_*")
eq("rollback 087 : policies en rôle public", (await db.query(`select string_agg(roles::text, ',') p from pg_policies where tablename in ('scg_scores','scg_history')`)).rows[0].p, "{public},{public}")
await db.exec(F("086_profile_privileged_fields_lockdown.rollback.sql"))
eq("rollback 086 : triggers prod + 084", await trg(), "trg_profile_completion,trg_protect_profile_privileged,trg_protect_profile_scg_insert")
await db.exec(F("085_scg_5c.rollback.sql"))
eq("rollback 085 : colonnes 5C supprimées", (await db.query(`select count(*)::int n from information_schema.columns where table_name='scg_scores' and column_name like 'c\\_%'`)).rows[0].n, 0)
for (const f of ["085_scg_5c", "086_profile_privileged_fields_lockdown", "087_scg_exposure_lockdown"]) await db.exec(F(f + ".sql"))
await denied("ré-application 087 : anon ne lit plus scg_score", "anon", `select scg_score from public.profiles`)
await db.exec(F("087_scg_exposure_lockdown.rollback.sql")); await db.exec(F("087_scg_exposure_lockdown.sql"))
ok("087 : rollback puis ré-application OK")

console.log("— sha256 des fichiers SQL —")
for (const f of ["085_scg_5c", "086_profile_privileged_fields_lockdown", "087_scg_exposure_lockdown"])
  for (const s of [".sql", ".rollback.sql"]) console.log(createHash("sha256").update(readFileSync(W + f + s)).digest("hex"), f + s)
console.log(process.exitCode ? "ÉCHEC" : "TOUT OK")
