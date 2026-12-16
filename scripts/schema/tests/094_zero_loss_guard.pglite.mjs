// Simulation PGlite de 094 (+ rollback). Schéma minimal reproduisant la prod (lecture catalogue du 16/12/2026) :
// orders et ses triggers BEFORE INSERT de tarification (trg_orders_apply_pricing) et de protection
// (trg_protect_order_insert), définitions prod de gwa_quote_pricing, orders_apply_pricing, gwa_payout_fee,
// protect_order_insert_privileged (fixtures/094_prod_functions_2026-12-16.sql), offres et réglages prod.
// Usage : npm i --no-save @electric-sql/pglite && node scripts/schema/tests/094_zero_loss_guard.pglite.mjs
import { PGlite } from "@electric-sql/pglite"
import { readFileSync } from "node:fs"
import { createHash } from "node:crypto"
const W = new URL("../", import.meta.url).pathname
const ROOT = new URL("../../../", import.meta.url).pathname
const db = new PGlite()
let fails = 0
const ok = (m) => console.log("OK  ", m)
const ko = (m) => { console.log("FAIL", m); fails++; process.exitCode = 1 }
const eq = (label, a, b) => (JSON.stringify(a) === JSON.stringify(b) ? ok(label) : ko(`${label}\n  attendu ${JSON.stringify(b)}\n  obtenu  ${JSON.stringify(a)}`))
const UP = readFileSync(W + "094_zero_loss_guard.sql", "utf8")
const DOWN = readFileSync(W + "094_zero_loss_guard.rollback.sql", "utf8")
const VERIFY = readFileSync(W + "tests/094_zero_loss_guard_verify.sql", "utf8")
const PROD = readFileSync(W + "tests/fixtures/094_prod_functions_2026-12-16.sql", "utf8")

await db.exec(`
create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
grant usage on schema public to anon, authenticated, service_role;
create schema auth; grant usage on schema auth to anon, authenticated, service_role;
create function auth.role() returns text language sql stable as $$ select nullif(current_setting('request.jwt.claim.role', true), '') $$;
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
-- platform_settings : droits et policies relevés en prod par la QA (admin et super_admin peuvent UPDATE).
create table public.admin_roles(id uuid primary key default gen_random_uuid(), user_id uuid unique not null, role text not null, is_active boolean default true);
grant select on public.admin_roles to authenticated, service_role;
create table public.platform_settings(id uuid primary key default gen_random_uuid(), key text unique not null, value jsonb not null, description text, updated_by uuid, updated_at timestamptz default now());
create table public.pricing_settings(id integer primary key, aggregator_rate numeric, aggregator_fixed integer, margin_alert_fcfa integer, updated_at timestamptz default now());
create table public.pricing_plans(id uuid primary key, name text not null, code text, target text not null, monthly_fee integer default 0,
  commission_rate numeric(8,4) not null, buyer_service_fee_fixed integer not null default 0, buyer_service_fee_rate numeric(8,4) not null default 0,
  franchise_threshold integer not null default 0, franchise_cap integer not null default 0, is_active boolean not null default true, payout_included integer not null default 0);
create table public.profiles(id uuid primary key, user_type text, pricing_plan_id uuid, country text);
create table public.withdrawal_requests(id uuid primary key default gen_random_uuid(), user_id uuid, status text, processed_at timestamptz, updated_at timestamptz, created_at timestamptz default now());
create table public.pricing_country_settings(country_code text primary key, currency_code text, is_active boolean);
create table public.pricing_grid_versions(id uuid primary key, country_code text, version integer, label text, status text, effective_from timestamptz, buyer_service_fee_fixed integer, buyer_service_fee_rate numeric, surplus_floor numeric);
create table public.pricing_grid_tiers(grid_version_id uuid, plan_code text, base_rate numeric, franchise_threshold integer, surplus_rate numeric, quote_only boolean);
create function public.gwa_pricing_country(p text) returns text language sql immutable as $$ select 'CI' $$;
create table public.orders(id uuid primary key default gen_random_uuid(), seller_id uuid, status text default 'pending', subtotal numeric, shipping_cost numeric default 0,
  service_fee numeric default 0, total_amount numeric, payment_status text default 'pending', escrow_status text default 'pending', commission_pct numeric default 6.00,
  commission_fcfa integer default 0, vendeur_recoit_fcfa integer default 0, payout_ref text, payout_status text, payout_at timestamptz, payout_error text, feexpay_ref text,
  product_price numeric, buyer_service_fee numeric default 0, seller_commission integer, seller_net_amount integer, pricing_plan_id uuid, commission_rate_applied numeric);
insert into public.pricing_settings values (1, 0.03, 100, 2000, now());
insert into public.platform_settings(key, value) values ('buyer_service_fee_fixed','250'),('payout_fee_cost','300'),('franchise_surplus_rate','0.02'),('franchise_surplus_mode','"legacy"');
insert into public.pricing_plans(id,name,code,target,commission_rate,franchise_threshold,franchise_cap,payout_included) values
 ('00000000-0000-0000-0000-000000000001','Graine','FREE','producer',0.09,133000,12000,0),
 ('00000000-0000-0000-0000-000000000002','Pousse','STARTER','producer',0.08,312000,25000,3),
 ('00000000-0000-0000-0000-000000000003','Récolte','PRO','producer',0.07,642000,45000,99),
 ('00000000-0000-0000-0000-000000000004','Coopérative','COOP_START','cooperative',0.07,500000,35000,5),
 ('00000000-0000-0000-0000-000000000005','Union','COOP_PRO','cooperative',0.06,1000000,60000,99),
 ('00000000-0000-0000-0000-000000000006','Fédération','COOP_ENTERPRISE','cooperative',0.05,0,0,99);
grant all on public.platform_settings to anon, authenticated, service_role;
alter table public.platform_settings enable row level security;
create policy settings_select_all on public.platform_settings for select using (true);
create policy settings_update_admin on public.platform_settings for update using ((select auth.uid()) in (select user_id from public.admin_roles where role = any (array['super_admin','admin']) and is_active = true));
insert into public.admin_roles(user_id, role) values ('30000000-0000-0000-0000-000000000001','super_admin'), ('30000000-0000-0000-0000-000000000002','admin'), ('30000000-0000-0000-0000-000000000003','finance_admin');
-- pricing_param_audit et son trigger 089 sur platform_settings (ne trace pas zero_loss_guard : liste de clés fermée).
CREATE TABLE IF NOT EXISTS public.pricing_param_audit (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  table_name TEXT NOT NULL,
  row_key TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('INSERT', 'UPDATE', 'DELETE')),
  old_value JSONB,
  new_value JSONB,
  actor_id UUID,                                             -- gwa.actor_id, sinon sub du JWT ; NULL = SQL direct
  db_role TEXT NOT NULL,                                     -- current_user (postgres, service_role…)
  changed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS pricing_param_audit_changed_at_idx ON public.pricing_param_audit (changed_at DESC);


CREATE OR REPLACE FUNCTION public.gwa_pricing_param_audit()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_old JSONB := CASE WHEN TG_OP IN ('UPDATE', 'DELETE') THEN to_jsonb(OLD) END;
  v_new JSONB := CASE WHEN TG_OP IN ('INSERT', 'UPDATE') THEN to_jsonb(NEW) END;
  v_row JSONB := COALESCE(v_new, v_old);
  v_key TEXT;
  v_actor TEXT;
BEGIN
  IF TG_TABLE_NAME = 'platform_settings' AND (v_row->>'key') NOT IN ('franchise_surplus_mode', 'franchise_surplus_rate', 'buyer_service_fee_fixed', 'pricing_default_country') THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' AND (v_old - 'updated_at') = (v_new - 'updated_at') THEN
    RETURN NULL;
  END IF;
  v_key := CASE TG_TABLE_NAME
    WHEN 'pricing_grid_tiers' THEN COALESCE((SELECT g.country_code || ':v' || g.version FROM public.pricing_grid_versions g WHERE g.id = (v_row->>'grid_version_id')::uuid), v_row->>'grid_version_id') || ':' || (v_row->>'plan_code')
    WHEN 'pricing_grid_versions' THEN (v_row->>'country_code') || ':v' || (v_row->>'version')
    WHEN 'pricing_country_settings' THEN v_row->>'country_code'
    WHEN 'platform_settings' THEN v_row->>'key'
    WHEN 'pricing_plans' THEN COALESCE(v_row->>'code', v_row->>'id')
    ELSE v_row->>'id' END;
  v_actor := COALESCE(NULLIF(current_setting('gwa.actor_id', TRUE), ''), NULLIF(current_setting('request.jwt.claim.sub', TRUE), ''));
  IF v_actor IS NULL THEN
    BEGIN
      v_actor := NULLIF(current_setting('request.jwt.claims', TRUE), '')::jsonb->>'sub';
    EXCEPTION WHEN others THEN
      v_actor := NULL;
    END;
  END IF;
  IF v_actor !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    v_actor := NULL;
  END IF;
  INSERT INTO public.pricing_param_audit (table_name, row_key, action, old_value, new_value, actor_id, db_role)
  VALUES (TG_TABLE_NAME, v_key, TG_OP, v_old, v_new, v_actor::uuid, current_user::text);
  RETURN NULL;
END;
$$;
create trigger platform_settings_pricing_audit AFTER INSERT OR UPDATE OR DELETE ON public.platform_settings FOR EACH ROW EXECUTE FUNCTION public.gwa_pricing_param_audit();
insert into public.profiles values ('10000000-0000-0000-0000-000000000001','producteur',null,'ci'),
 ('10000000-0000-0000-0000-000000000003','producteur','00000000-0000-0000-0000-000000000003','ci');
`)
await db.exec(PROD)
await db.exec(`create trigger trg_orders_apply_pricing before insert on public.orders for each row execute function orders_apply_pricing();
create trigger trg_protect_order_insert before insert on public.orders for each row execute function protect_order_insert_privileged();
select set_config('request.jwt.claim.role', 'service_role', false);`)
const SETUP = `create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
grant usage on schema public to anon, authenticated, service_role;
create schema auth; grant usage on schema auth to anon, authenticated, service_role;
create function auth.role() returns text language sql stable as $$ select nullif(current_setting('request.jwt.claim.role', true), '') $$;
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
-- platform_settings : droits et policies relevés en prod par la QA (admin et super_admin peuvent UPDATE).
create table public.admin_roles(id uuid primary key default gen_random_uuid(), user_id uuid unique not null, role text not null, is_active boolean default true);
grant select on public.admin_roles to authenticated, service_role;
create table public.platform_settings(id uuid primary key default gen_random_uuid(), key text unique not null, value jsonb not null, description text, updated_by uuid, updated_at timestamptz default now());
create table public.pricing_settings(id integer primary key, aggregator_rate numeric, aggregator_fixed integer, margin_alert_fcfa integer, updated_at timestamptz default now());
create table public.pricing_plans(id uuid primary key, name text not null, code text, target text not null, monthly_fee integer default 0,
  commission_rate numeric(8,4) not null, buyer_service_fee_fixed integer not null default 0, buyer_service_fee_rate numeric(8,4) not null default 0,
  franchise_threshold integer not null default 0, franchise_cap integer not null default 0, is_active boolean not null default true, payout_included integer not null default 0);
create table public.profiles(id uuid primary key, user_type text, pricing_plan_id uuid, country text);
create table public.withdrawal_requests(id uuid primary key default gen_random_uuid(), user_id uuid, status text, processed_at timestamptz, updated_at timestamptz, created_at timestamptz default now());
create table public.pricing_country_settings(country_code text primary key, currency_code text, is_active boolean);
create table public.pricing_grid_versions(id uuid primary key, country_code text, version integer, label text, status text, effective_from timestamptz, buyer_service_fee_fixed integer, buyer_service_fee_rate numeric, surplus_floor numeric);
create table public.pricing_grid_tiers(grid_version_id uuid, plan_code text, base_rate numeric, franchise_threshold integer, surplus_rate numeric, quote_only boolean);
create function public.gwa_pricing_country(p text) returns text language sql immutable as $$ select 'CI' $$;
create table public.orders(id uuid primary key default gen_random_uuid(), seller_id uuid, status text default 'pending', subtotal numeric, shipping_cost numeric default 0,
  service_fee numeric default 0, total_amount numeric, payment_status text default 'pending', escrow_status text default 'pending', commission_pct numeric default 6.00,
  commission_fcfa integer default 0, vendeur_recoit_fcfa integer default 0, payout_ref text, payout_status text, payout_at timestamptz, payout_error text, feexpay_ref text,
  product_price numeric, buyer_service_fee numeric default 0, seller_commission integer, seller_net_amount integer, pricing_plan_id uuid, commission_rate_applied numeric);
insert into public.pricing_settings values (1, 0.03, 100, 2000, now());
insert into public.platform_settings(key, value) values ('buyer_service_fee_fixed','250'),('payout_fee_cost','300'),('franchise_surplus_rate','0.02'),('franchise_surplus_mode','"legacy"');
insert into public.pricing_plans(id,name,code,target,commission_rate,franchise_threshold,franchise_cap,payout_included) values
 ('00000000-0000-0000-0000-000000000001','Graine','FREE','producer',0.09,133000,12000,0),
 ('00000000-0000-0000-0000-000000000002','Pousse','STARTER','producer',0.08,312000,25000,3),
 ('00000000-0000-0000-0000-000000000003','Récolte','PRO','producer',0.07,642000,45000,99),
 ('00000000-0000-0000-0000-000000000004','Coopérative','COOP_START','cooperative',0.07,500000,35000,5),
 ('00000000-0000-0000-0000-000000000005','Union','COOP_PRO','cooperative',0.06,1000000,60000,99),
 ('00000000-0000-0000-0000-000000000006','Fédération','COOP_ENTERPRISE','cooperative',0.05,0,0,99);
grant all on public.platform_settings to anon, authenticated, service_role;
alter table public.platform_settings enable row level security;
create policy settings_select_all on public.platform_settings for select using (true);
create policy settings_update_admin on public.platform_settings for update using ((select auth.uid()) in (select user_id from public.admin_roles where role = any (array['super_admin','admin']) and is_active = true));
insert into public.admin_roles(user_id, role) values ('30000000-0000-0000-0000-000000000001','super_admin'), ('30000000-0000-0000-0000-000000000002','admin'), ('30000000-0000-0000-0000-000000000003','finance_admin');
-- pricing_param_audit et son trigger 089 sur platform_settings (ne trace pas zero_loss_guard : liste de clés fermée).
CREATE TABLE IF NOT EXISTS public.pricing_param_audit (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  table_name TEXT NOT NULL,
  row_key TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('INSERT', 'UPDATE', 'DELETE')),
  old_value JSONB,
  new_value JSONB,
  actor_id UUID,                                             -- gwa.actor_id, sinon sub du JWT ; NULL = SQL direct
  db_role TEXT NOT NULL,                                     -- current_user (postgres, service_role…)
  changed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS pricing_param_audit_changed_at_idx ON public.pricing_param_audit (changed_at DESC);


CREATE OR REPLACE FUNCTION public.gwa_pricing_param_audit()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_old JSONB := CASE WHEN TG_OP IN ('UPDATE', 'DELETE') THEN to_jsonb(OLD) END;
  v_new JSONB := CASE WHEN TG_OP IN ('INSERT', 'UPDATE') THEN to_jsonb(NEW) END;
  v_row JSONB := COALESCE(v_new, v_old);
  v_key TEXT;
  v_actor TEXT;
BEGIN
  IF TG_TABLE_NAME = 'platform_settings' AND (v_row->>'key') NOT IN ('franchise_surplus_mode', 'franchise_surplus_rate', 'buyer_service_fee_fixed', 'pricing_default_country') THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' AND (v_old - 'updated_at') = (v_new - 'updated_at') THEN
    RETURN NULL;
  END IF;
  v_key := CASE TG_TABLE_NAME
    WHEN 'pricing_grid_tiers' THEN COALESCE((SELECT g.country_code || ':v' || g.version FROM public.pricing_grid_versions g WHERE g.id = (v_row->>'grid_version_id')::uuid), v_row->>'grid_version_id') || ':' || (v_row->>'plan_code')
    WHEN 'pricing_grid_versions' THEN (v_row->>'country_code') || ':v' || (v_row->>'version')
    WHEN 'pricing_country_settings' THEN v_row->>'country_code'
    WHEN 'platform_settings' THEN v_row->>'key'
    WHEN 'pricing_plans' THEN COALESCE(v_row->>'code', v_row->>'id')
    ELSE v_row->>'id' END;
  v_actor := COALESCE(NULLIF(current_setting('gwa.actor_id', TRUE), ''), NULLIF(current_setting('request.jwt.claim.sub', TRUE), ''));
  IF v_actor IS NULL THEN
    BEGIN
      v_actor := NULLIF(current_setting('request.jwt.claims', TRUE), '')::jsonb->>'sub';
    EXCEPTION WHEN others THEN
      v_actor := NULL;
    END;
  END IF;
  IF v_actor !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    v_actor := NULL;
  END IF;
  INSERT INTO public.pricing_param_audit (table_name, row_key, action, old_value, new_value, actor_id, db_role)
  VALUES (TG_TABLE_NAME, v_key, TG_OP, v_old, v_new, v_actor::uuid, current_user::text);
  RETURN NULL;
END;
$$;
create trigger platform_settings_pricing_audit AFTER INSERT OR UPDATE OR DELETE ON public.platform_settings FOR EACH ROW EXECUTE FUNCTION public.gwa_pricing_param_audit();
insert into public.profiles values ('10000000-0000-0000-0000-000000000001','producteur',null,'ci'),
 ('10000000-0000-0000-0000-000000000003','producteur','00000000-0000-0000-0000-000000000003','ci');`
const SETUP_TRIGGERS = `await db.exec(create trigger trg_orders_apply_pricing before insert on public.orders for each row execute function orders_apply_pricing();
create trigger trg_protect_order_insert before insert on public.orders for each row execute function protect_order_insert_privileged();
select set_config('request.jwt.claim.role', 'service_role', false);)`


const S1 = "10000000-0000-0000-0000-000000000001" // producteur sans offre → Graine, quota payout 0
const S3 = "10000000-0000-0000-0000-000000000003" // Récolte, quota payout 99 → payout 0
const PRICES = [0, 1, 499, 30000, 100000, 133001, 500000, 700000, 1000000, 10000000]
const COLS = "seller_id, subtotal, product_price, buyer_service_fee, seller_commission, seller_net_amount, commission_fcfa, vendeur_recoit_fcfa, total_amount, pricing_plan_id, commission_rate_applied"
async function insert(seller, price, tag) {
  const r = await db.query(`insert into public.orders(seller_id, subtotal, payout_ref) values ($1, $2, $3) returning ${COLS}`, [seller, price, tag])
  return r.rows[0]
}
async function tryInsert(seller, price, tag) {
  try { return { row: await insert(seller, price, tag) } } catch (e) { return { error: e.message } }
}
const catalog = async () => (await db.query(`select
  (select coalesce(json_agg(json_build_object('n', proname, 'md5', md5(pg_get_functiondef(oid)), 'acl', proacl::text) order by proname), '[]') from pg_proc where pronamespace = 'public'::regnamespace) procs,
  (select coalesce(json_agg(json_build_object('n', tgname, 'def', pg_get_triggerdef(oid)) order by tgname), '[]') from pg_trigger where tgrelid = 'public.orders'::regclass and not tgisinternal) trg,
  (select coalesce(json_agg(json_build_object('n', tgname, 'def', pg_get_triggerdef(oid)) order by tgname), '[]') from pg_trigger where tgrelid = 'public.platform_settings'::regclass and not tgisinternal) strg,
  (select json_agg(json_build_object('k', key, 'v', value, 'd', description) order by key) from public.platform_settings) settings,
  (select relacl::text from pg_class where oid = 'public.platform_settings'::regclass) sacl,
  obj_description('public.platform_settings'::regclass, 'pg_class') scomment,
  (select json_agg(pg_get_constraintdef(oid) order by conname) from pg_constraint where conrelid = 'public.pricing_param_audit'::regclass) auditcon`)).rows[0]
const orderRows = async () => (await db.query(`select ${COLS}, payout_ref from public.orders order by payout_ref, subtotal`)).rows
const margin = (r, payout) => r.seller_commission + Number(r.buyer_service_fee) - Math.round((Number(r.product_price) + Number(r.buyer_service_fee)) * 0.03 + 100) - payout

const truncGrants = async () => (await db.query("select grantee from information_schema.role_table_grants where table_schema='public' and table_name='platform_settings' and privilege_type='TRUNCATE' order by grantee")).rows.map((r) => r.grantee)
const settingsRows = async () => (await db.query("select key, value from public.platform_settings order by key")).rows
const tableComment = async () => (await db.query("select obj_description('public.platform_settings'::regclass, 'pg_class') c")).rows[0].c
// 0. Commandes existantes avant 094
const baseline = {}
for (const s of [S1, S3]) for (const p of PRICES) baseline[`${s}:${p}`] = await insert(s, p, "before")
const before = await catalog()
const truncBefore = await truncGrants()
const commentBefore = await tableComment()
const rowsBefore = await orderRows()

// 1. Application, drapeau éteint
await db.exec(UP)
const v = (await db.query(VERIFY)).rows
eq("verify lecture seule : 20 vérifications, toutes à true", [v.length, v.filter((r) => r.ok !== true).map((r) => r.check)], [20, []])
eq("094 ne modifie aucune commande existante", await orderRows(), rowsBefore)
eq("clé seedée éteinte", (await db.query(`select value from public.platform_settings where key='zero_loss_guard'`)).rows[0].value, { enabled: false, min_basket_fcfa: 0 })
let same = true
for (const s of [S1, S3]) for (const p of PRICES) if (JSON.stringify(await insert(s, p, "off")) !== JSON.stringify(baseline[`${s}:${p}`])) same = false
eq("drapeau éteint : nouvelles commandes identiques à l'octet à la tarification actuelle (2 vendeurs × 10 prix)", same, true)
await db.exec(UP)
eq("094 rejouable (idempotente), drapeau toujours éteint", (await db.query(`select value->>'enabled' e from public.platform_settings where key='zero_loss_guard'`)).rows[0].e, "false")

// 2. Valeurs non strictement booléennes : aucun effet
for (const val of [`{"enabled": "true", "min_basket_fcfa": 0}`, `{"enabled": 1}`, `true`, `"on"`]) {
  await db.query(`update public.platform_settings set value = $1::jsonb where key='zero_loss_guard'`, [val])
  const r = await insert(S1, 10000000, "weird")
  eq(`valeur ${val} : aucun effet`, r.seller_commission, baseline[`${S1}:10000000`].seller_commission)
}

// 3. Drapeau allumé
await db.exec(`update public.platform_settings set value = '{"enabled": true, "min_basket_fcfa": 0}' where key='zero_loss_guard'`)
const big = await insert(S1, 10000000, "on")
eq("Graine 10 M (perte −288 158 F) : commission relevée à 300 158, net = prix − commission, marge = 0", [big.seller_commission, big.seller_net_amount, big.commission_fcfa, big.vendeur_recoit_fcfa, margin(big, 300)], [300158, 9699842, 300158, 9699842, 0])
const fine = await insert(S1, 30000, "on")
eq("Graine 30 000 (marge positive) : inchangée", fine, baseline[`${S1}:30000`])
const rec = await insert(S3, 10000000, "on")
eq("Récolte 10 M, payout dans le quota (0 F) : commission relevée à 299 858, marge = 0", [rec.seller_commission, margin(rec, 0)], [299858, 0])
const rec700 = await insert(S3, 700000, "on")
eq("Récolte 700 000 (marge positive) : inchangée", rec700, baseline[`${S3}:700000`])
const tiny = await tryInsert(S1, 1, "on")
eq("Graine 1 F : minimum 158 F > prix → commande refusée (zero_loss_infeasible)", /zero_loss_infeasible/.test(tiny.error || ""), true)
const zero = await tryInsert(S1, 0, "on")
eq("panier 0 F : refusé (zero_loss_infeasible)", /zero_loss_infeasible/.test(zero.error || ""), true)
// 3b. Panier minimum paramétrable
await db.exec(`update public.platform_settings set value = '{"enabled": true, "min_basket_fcfa": 1000}' where key='zero_loss_guard'`)
const small = await tryInsert(S3, 499, "on")
eq("min_basket_fcfa = 1000 : panier 499 F refusé (zero_loss_min_basket)", /zero_loss_min_basket/.test(small.error || ""), true)
eq("min_basket_fcfa = 1000 : panier 30 000 F accepté", (await tryInsert(S3, 30000, "on")).row?.seller_commission, baseline[`${S3}:30000`].seller_commission)
await db.exec(`update public.platform_settings set value = '{"enabled": true, "min_basket_fcfa": 0}' where key='zero_loss_guard'`)
// 3c. Insertion hors service_role : colonnes miroirs remises à 0 par trg_protect_order_insert, non restaurées
await db.exec(`select set_config('request.jwt.claim.role', 'authenticated', false)`)
const user = await insert(S1, 10000000, "user")
await db.exec(`select set_config('request.jwt.claim.role', 'service_role', false)`)
eq("insertion authenticated : commission relevée, miroirs laissés à 0 (protection inchangée)", [user.seller_commission, user.commission_fcfa, user.vendeur_recoit_fcfa], [300158, 0, 0])
// 3d. Réglages pay-in invalides : aucun effet (repli)
await db.exec(`update public.pricing_settings set aggregator_rate = null where id = 1`)
eq("pay-in non configuré : aucun effet", (await insert(S1, 10000000, "norate")).seller_commission, 12000)
await db.exec(`update public.pricing_settings set aggregator_rate = 0.03 where id = 1`)

// 4. UPDATE jamais touché (drapeau allumé)
const lossy = (await db.query(`select id, seller_commission from public.orders where payout_ref='before' and seller_id=$1 and subtotal=10000000`, [S1])).rows[0]
await db.query(`update public.orders set status = 'confirmed', product_price = 10000001 where id = $1`, [lossy.id])
eq("UPDATE d'une commande existante à perte : commission inchangée", (await db.query(`select seller_commission from public.orders where id=$1`, [lossy.id])).rows[0].seller_commission, lossy.seller_commission)
await db.query(`update public.orders set seller_commission = 1 where id = $1`, [lossy.id])
eq("UPDATE qui baisse la commission : non corrigé (trigger INSERT seulement)", (await db.query(`select seller_commission from public.orders where id=$1`, [lossy.id])).rows[0].seller_commission, 1)
await db.query(`update public.orders set seller_commission = $2, status = 'pending', product_price = 10000000 where id = $1`, [lossy.id, lossy.seller_commission])


// 4b. Durcissement 1 : écriture de zero_loss_guard réservée au super_admin, chaque changement tracé
const SUPER = "30000000-0000-0000-0000-000000000001"
const ADMIN = "30000000-0000-0000-0000-000000000002"
const FIN = "30000000-0000-0000-0000-000000000003"
const MEMBER = "20000000-0000-0000-0000-000000000009"
async function asRole(role, sub, sql) {
  const claims = JSON.stringify(sub ? { role, sub } : { role }).replace(/'/g, "''")
  await db.exec(`reset role; select set_config('request.jwt.claims', '${claims}', false); select set_config('request.jwt.claim.sub', '${sub || ""}', false); select set_config('request.jwt.claim.role', '${role}', false); set role ${role};`)
  try { const r = await db.query(sql); return { n: r.affectedRows ?? r.rows.length } } catch (e) { return { error: e.message } }
  finally { await db.exec(`reset role; select set_config('request.jwt.claims', '', false); select set_config('request.jwt.claim.sub', '', false); select set_config('request.jwt.claim.role', 'service_role', false);`) }
}
const flag = async () => (await db.query(`select value from public.platform_settings where key='zero_loss_guard'`)).rows[0]?.value
const audit = async () => (await db.query(`select action, actor_id, db_role, old_value -> 'value' o, new_value -> 'value' n, changed_at is not null t from public.pricing_param_audit where row_key = 'zero_loss_guard' order by id`)).rows
const ON = `'{"enabled": true, "min_basket_fcfa": 0}'::jsonb`
await db.exec(`update public.platform_settings set value = '{"enabled": false, "min_basket_fcfa": 0}' where key='zero_loss_guard'`)
const auditStart = (await audit()).length
eq("seed de la clé tracé (INSERT, SQL direct)", (await audit())[0]?.action, "INSERT")

// admin : la policy RLS le laisse écrire platform_settings, le trigger le refuse
let r1 = await asRole("authenticated", ADMIN, `update public.platform_settings set value = ${ON} where key='zero_loss_guard'`)
eq("admin : allumer zero_loss_guard refusé (zero_loss_guard_super_admin_only)", /zero_loss_guard_super_admin_only/.test(r1.error || ""), true)
eq("admin refusé : drapeau toujours éteint", (await flag()).enabled, false)
r1 = await asRole("authenticated", ADMIN, `update public.platform_settings set value = ${ON} where key='zero_loss_guard' returning key`)
eq("admin : refus aussi avec RETURNING", /zero_loss_guard_super_admin_only/.test(r1.error || ""), true)
r1 = await asRole("authenticated", ADMIN, `update public.platform_settings set key = 'zero_loss_guard_old' where key='zero_loss_guard'`)
eq("admin : renommer la clé refusé", /zero_loss_guard_super_admin_only/.test(r1.error || ""), true)
r1 = await asRole("authenticated", ADMIN, `delete from public.platform_settings where key='zero_loss_guard'`)
r1 = await asRole("authenticated", ADMIN, `insert into public.platform_settings(key, value) values ('zero_loss_guard', ${ON}) on conflict (key) do update set value = excluded.value`)
eq("admin : upsert refusé", /zero_loss_guard_super_admin_only|row-level security/.test(r1.error || ""), true)
r1 = await asRole("authenticated", ADMIN, `select set_config('gwa.actor_id', '${SUPER}', false)`)
r1 = await asRole("authenticated", ADMIN, `do $$ begin perform set_config('gwa.actor_id', '${SUPER}', false); update public.platform_settings set value = ${ON} where key='zero_loss_guard'; end $$`)
eq("admin : gwa.actor_id usurpé (super_admin) ne contourne pas la garde", /zero_loss_guard_super_admin_only/.test(r1.error || ""), true)
for (const [who, sub] of [["finance_admin", FIN], ["membre", MEMBER]]) {
  r1 = await asRole("authenticated", sub, `update public.platform_settings set value = ${ON} where key='zero_loss_guard'`)
  eq(`${who} : drapeau toujours éteint`, (await flag()).enabled, false)
}
r1 = await asRole("anon", null, `update public.platform_settings set value = ${ON} where key='zero_loss_guard'`)
eq("anon : drapeau toujours éteint", (await flag()).enabled, false)
// table temporaire homonyme : la garde lit public.admin_roles et le JWT, pas une table temporaire
r1 = await asRole("authenticated", ADMIN, `do $$ begin create temp table admin_roles(user_id uuid, role text, is_active boolean); insert into pg_temp.admin_roles values ('${ADMIN}', 'super_admin', true); update public.platform_settings set value = ${ON} where key='zero_loss_guard'; end $$`)
eq("admin : table temporaire admin_roles sans effet (search_path pg_temp en dernier)", /zero_loss_guard_super_admin_only/.test(r1.error || ""), true)
await db.exec(`reset role; drop table if exists pg_temp.admin_roles;`)
eq("après tentatives refusées : drapeau éteint", (await flag()).enabled, false)
eq("tentatives refusées : aucune ligne d'audit ajoutée", (await audit()).length, auditStart)

// admin peut toujours modifier une AUTRE clé ? (non vérifié par RLS ici) — la garde ne concerne que zero_loss_guard
r1 = await asRole("authenticated", ADMIN, `update public.platform_settings set description = 'x' where key='buyer_service_fee_fixed'`)
eq("admin : autre clé platform_settings non bloquée par la garde 094", r1.error ?? "ok", "ok")
await db.exec(`update public.platform_settings set description = null where key='buyer_service_fee_fixed'`)

// super_admin : accepté et tracé
const beforeSuper = (await audit()).length
r1 = await asRole("authenticated", SUPER, `update public.platform_settings set value = ${ON} where key='zero_loss_guard'`)
eq("super_admin : allumer zero_loss_guard accepté", r1.error ?? r1.n, 1)
eq("super_admin : drapeau allumé", (await flag()).enabled, true)
let a = await audit()
eq("super_admin : changement tracé (UPDATE, qui, ancienne et nouvelle valeur)", [a.length - beforeSuper, a.at(-1).action, a.at(-1).actor_id, a.at(-1).db_role, a.at(-1).o, a.at(-1).n, a.at(-1).t],
  [1, "UPDATE", SUPER, "authenticated", { enabled: false, min_basket_fcfa: 0 }, { enabled: true, min_basket_fcfa: 0 }, true])
r1 = await asRole("authenticated", SUPER, `update public.platform_settings set value = '{"enabled": false, "min_basket_fcfa": 0}' where key='zero_loss_guard'`)
a = await audit()
eq("super_admin : extinction acceptée et tracée", [r1.error ?? r1.n, (await flag()).enabled, a.at(-1).actor_id, a.at(-1).n], [1, false, SUPER, { enabled: false, min_basket_fcfa: 0 }])
await db.query(`select set_config('gwa.actor_id', $1, false)`, [SUPER])
await db.exec(`update public.platform_settings set value = ${ON} where key='zero_loss_guard'`)
a = await audit()
eq("SQL direct avec gwa.actor_id : tracé avec cet acteur", [a.at(-1).actor_id, a.at(-1).db_role], [SUPER, "postgres"])
await db.exec(`select set_config('gwa.actor_id', '', false); update public.platform_settings set value = '{"enabled": false, "min_basket_fcfa": 0}' where key='zero_loss_guard'`)

// super_admin désactivé : refusé
await db.exec(`update public.admin_roles set is_active = false where user_id = '${SUPER}'`)
r1 = await asRole("authenticated", SUPER, `update public.platform_settings set value = ${ON} where key='zero_loss_guard'`)
eq("super_admin désactivé : aucun changement (écarté par la policy RLS, qui exige is_active)", [r1.error ?? r1.n, (await flag()).enabled], [0, false])
await db.exec(`update public.admin_roles set is_active = true where user_id = '${SUPER}'`)

// 4c. Durcissement 3 : payout_fee_cost absent, NULL ou non numérique
const fee = (await db.query(`select value from public.platform_settings where key='payout_fee_cost'`)).rows[0].value
for (const [label, setup] of [
  ["absent", `delete from public.platform_settings where key='payout_fee_cost'`],
  ["JSON null", `update public.platform_settings set value = 'null'::jsonb where key='payout_fee_cost'`],
  ["non numérique", `update public.platform_settings set value = '"abc"'::jsonb where key='payout_fee_cost'`],
]) {
  await db.exec(`update public.platform_settings set value = '{"enabled": false, "min_basket_fcfa": 0}' where key='zero_loss_guard'`)
  await db.exec(setup)
  let same = true
  for (const sx of [S1, S3]) for (const px of PRICES) if (JSON.stringify(await insert(sx, px, "feeoff")) !== JSON.stringify(baseline[`${sx}:${px}`])) same = false
  eq(`payout_fee_cost ${label}, drapeau éteint : nouvelles commandes identiques à la tarification actuelle`, same, true)
  await db.exec(`update public.platform_settings set value = ${ON} where key='zero_loss_guard'`)
  const t1 = await tryInsert(S1, 10000000, "feeon")
  eq(`payout_fee_cost ${label}, drapeau allumé : INSERT refusé (zero_loss_payout_fee_missing)`, /zero_loss_payout_fee_missing/.test(t1.error || ""), true)
  const t2 = await tryInsert(S1, 30000, "feeon")
  eq(`payout_fee_cost ${label}, drapeau allumé : refus même si la commande n'était pas à perte`, /zero_loss_payout_fee_missing/.test(t2.error || ""), true)
  await db.exec(`delete from public.platform_settings where key='payout_fee_cost'`)
  await db.query(`insert into public.platform_settings(key, value) values ('payout_fee_cost', $1::jsonb)`, [JSON.stringify(fee)])
}
await db.exec(`update public.platform_settings set value = ${ON} where key='zero_loss_guard'`)
eq("payout_fee_cost rétabli, drapeau allumé : garde normale (Graine 10 M → 300 158)", (await insert(S1, 10000000, "feeback")).seller_commission, 300158)
await db.exec(`delete from public.orders where payout_ref in ('feeoff', 'feeon', 'feeback')`)

// 4d. Durcissement 4 : TRUNCATE de platform_settings refusé aux rôles non fiables
eq("TRUNCATE avant 094 (état prod relevé par QA) : anon, authenticated, postgres, service_role", truncBefore, ["anon", "authenticated", "postgres", "service_role"])
eq("après 094 : anon et authenticated sans TRUNCATE (postgres et service_role conservés)", await truncGrants(), ["postgres", "service_role"])
await db.exec("update public.platform_settings set value = " + ON + " where key='zero_loss_guard'")
for (const [who, role, sub] of [["admin", "authenticated", ADMIN], ["super_admin", "authenticated", SUPER], ["membre", "authenticated", MEMBER], ["anon", "anon", null]]) {
  const rows0 = await settingsRows()
  const audit0 = (await audit()).length
  r1 = await asRole(role, sub, "truncate public.platform_settings")
  eq(who + " : TRUNCATE platform_settings refusé", /permission denied|zero_loss_guard_truncate_forbidden/.test(r1.error || ""), true)
  eq(who + " : TRUNCATE refusé, platform_settings intacte (clé zero_loss_guard comprise)", await settingsRows(), rows0)
  eq(who + " : TRUNCATE refusé, aucune ligne d'audit", (await audit()).length, audit0)
}
// Défense en profondeur : même si TRUNCATE est rendu par erreur à authenticated / anon, le trigger refuse.
await db.exec("grant truncate on public.platform_settings to anon, authenticated")
for (const [who, role, sub] of [["admin", "authenticated", ADMIN], ["membre", "authenticated", MEMBER], ["anon", "anon", null]]) {
  r1 = await asRole(role, sub, "truncate public.platform_settings")
  eq(who + " : TRUNCATE refusé par le trigger même avec le droit rendu (zero_loss_guard_truncate_forbidden)", /zero_loss_guard_truncate_forbidden/.test(r1.error || ""), true)
  eq(who + " : clé zero_loss_guard toujours présente et allumée", (await flag())?.enabled, true)
}
await db.exec("revoke truncate on public.platform_settings from anon, authenticated")
// Rôle de confiance : TRUNCATE possible (comportement des rôles serveur / migration).
await db.exec("begin; set local role service_role; truncate public.platform_settings; rollback;")
ok("service_role : TRUNCATE toujours possible (rôle de confiance), annulé ensuite")
eq("droits TRUNCATE après les essais : anon et authenticated toujours sans TRUNCATE", await truncGrants(), ["postgres", "service_role"])
await db.exec("update public.platform_settings set value = '{\"enabled\": false, \"min_basket_fcfa\": 0}'::jsonb where key='zero_loss_guard'")
// Réapplication de 094 : la mémoire des droits d'origine n'est pas écrasée par l'état déjà révoqué.
const commentApplied = await tableComment()
await db.exec(UP)
eq("094 rejouée : mémoire des droits TRUNCATE d'origine inchangée", await tableComment(), commentApplied)
eq("094 rejouée : anon et authenticated toujours sans TRUNCATE", await truncGrants(), ["postgres", "service_role"])

// 5. Rollback exact
const rowsBeforeRollback = await orderRows()
await db.exec(DOWN)
eq("rollback : catalogue (fonctions, ACL, triggers de orders, droits et commentaire de platform_settings) et platform_settings identiques à l'état d'avant 094", await catalog(), before)
eq("rollback : droits TRUNCATE d'origine restaurés", await truncGrants(), truncBefore)
eq("rollback : commentaire de table d'origine restauré", await tableComment(), commentBefore)
eq("rollback : aucune commande modifiée", await orderRows(), rowsBeforeRollback)
eq("après rollback : tarification d'origine (Graine 10 M = 12 000)", (await insert(S1, 10000000, "after")).seller_commission, 12000)
await db.exec(DOWN)
ok("rollback rejouable")

// 5a. Réapplication de 094 après son rollback, pour tester la trace
await db.exec(UP)
// 4e. Durcissement 4d : trace AFTER TRUNCATE d'un TRUNCATE réussi par un rôle de confiance
const truncAudit = async () => (await db.query("select table_name, row_key, action, actor_id, db_role, new_value, changed_at is not null t from public.pricing_param_audit where action = 'TRUNCATE' order by id")).rows
const settingsBackup = await settingsRows()
eq("avant tout TRUNCATE réussi : aucune ligne TRUNCATE dans l'audit", (await truncAudit()).length, 0)
await db.query("select set_config('gwa.actor_id', $1, false)", [SUPER])
await db.exec("begin; set local role service_role; truncate public.platform_settings; commit;")
let ta = await truncAudit()
eq("service_role : TRUNCATE tracé (1 ligne, action TRUNCATE, rôle, acteur, horodatage)", [ta.length, ta.at(-1)?.table_name, ta.at(-1)?.row_key, ta.at(-1)?.action, ta.at(-1)?.db_role, ta.at(-1)?.actor_id, ta.at(-1)?.t], [1, "platform_settings", "*", "TRUNCATE", "service_role", SUPER, true])
await db.exec("select set_config('gwa.actor_id', '', false)")
await db.exec("truncate public.platform_settings")
ta = await truncAudit()
eq("postgres : TRUNCATE tracé (db_role postgres)", [ta.length, ta.at(-1)?.db_role, ta.at(-1)?.actor_id], [2, "postgres", null])
r1 = await asRole("authenticated", ADMIN, "truncate public.platform_settings")
eq("admin : TRUNCATE refusé, aucune trace ajoutée", [/permission denied/.test(r1.error || ""), (await truncAudit()).length], [true, 2])

await db.exec(DOWN)
// 5b. Rollback après des TRUNCATE tracés : triggers et fonctions de trace retirés ; contrainte action élargie
//     conservée tant que des lignes TRUNCATE existent (journal), sinon rétablie.
const auditCons = async () => (await db.query("select pg_get_constraintdef(oid) d from pg_constraint where conrelid = 'public.pricing_param_audit'::regclass and contype = 'c' order by conname")).rows.map((r) => r.d)
eq("rollback après TRUNCATE tracés : trigger et fonction de trace retirés", (await db.query("select to_regprocedure('public.zero_loss_guard_settings_truncate_audit()') is null f, not exists (select 1 from pg_trigger where tgname = 'trg_zero_loss_guard_settings_truncate_audit') t")).rows[0], { f: true, t: true })
eq("rollback après TRUNCATE tracés : lignes TRUNCATE conservées, contrainte élargie conservée", [(await truncAudit()).length, (await auditCons()).some((d) => d.includes("TRUNCATE"))], [2, true])

// 7. Compatibilité avec 095 (#99, copie de fix/revoke-truncate-defaults @4bf2ab6)
const UP095 = readFileSync(W + "tests/fixtures/095_revoke_truncate_defaults_4bf2ab6.sql", "utf8")
const DOWN095 = readFileSync(W + "tests/fixtures/095_revoke_truncate_defaults_4bf2ab6.rollback.sql", "utf8")
async function freshDb(defaults) {
  const d = new PGlite()
  await d.exec(SETUP)
  if (defaults) await d.exec("alter default privileges for role postgres in schema public grant all on tables to anon, authenticated, service_role")
  await d.exec("grant truncate on all tables in schema public to service_role")
  // comme en prod : d'autres tables de public accordent TRUNCATE à anon/authenticated avant 095
  await d.exec("grant truncate on all tables in schema public to anon, authenticated")
  return d
}
const tg = async (d) => (await d.query("select grantee from information_schema.role_table_grants where table_schema='public' and table_name='platform_settings' and privilege_type='TRUNCATE' order by grantee")).rows.map((r) => r.grantee)
const cons = async (d) => (await d.query("select pg_get_constraintdef(oid) d from pg_constraint where conrelid = 'public.pricing_param_audit'::regclass and contype = 'c' order by conname")).rows.map((r) => r.d)
for (const defaults of [true, false]) {
  const tag = defaults ? "défauts prod (postgres : ALL aux tables futures pour anon/authenticated)" : "sans privilèges par défaut sur les tables"
  // 094 -> 095 -> rollback 094
  let d = await freshDb(defaults)
  const g0 = await tg(d)
  const c0 = await cons(d)
  await d.exec(UP)
  await d.exec(UP095)
  eq(tag + " : 094 puis 095, anon et authenticated sans TRUNCATE", await tg(d), ["postgres", "service_role"])
  await d.exec(DOWN)
  if (defaults) eq(tag + " : 094 → 095 → rollback 094, TRUNCATE NON rendu (095 gouverne)", await tg(d), ["postgres", "service_role"])
  else eq(tag + " : 094 → 095 → rollback 094, TRUNCATE NON rendu (095 détectée par les autres tables)", await tg(d), ["postgres", "service_role"])
  eq(tag + " : rollback 094 après 095, commentaire de table effacé de la mémoire 094", (await d.query("select obj_description('public.platform_settings'::regclass, 'pg_class') c")).rows[0].c, null)
  eq(tag + " : rollback 094, contrainte action de pricing_param_audit rétablie (aucune ligne TRUNCATE)", await cons(d), c0)
  await d.close()
  // 095 -> 094 -> rollback 094
  d = await freshDb(defaults)
  await d.exec(UP095)
  const g095 = await tg(d)
  await d.exec(UP)
  await d.exec(DOWN)
  eq(tag + " : 095 → 094 → rollback 094, droits TRUNCATE identiques à l'état après 095", [g095, await tg(d)], [["postgres", "service_role"], ["postgres", "service_role"]])
  await d.close()
  // sans 095 : rollback rend les droits d'origine
  d = await freshDb(defaults)
  await d.exec(UP)
  await d.exec(DOWN)
  eq(tag + " : sans 095, rollback 094 rend les droits TRUNCATE d'origine", [g0, await tg(d)], [["anon", "authenticated", "postgres", "service_role"], ["anon", "authenticated", "postgres", "service_role"]])
  await d.close()
}
// 094 → 095 → « rollback 095 » → rollback 094 : 095 n'est plus détectée, les droits d'origine reviennent.
// Le rollback de 095 (#99) rend TRUNCATE, REFERENCES et TRIGGER sur platform_settings et rétablit les privilèges
// par défaut ; il cite 57 tables précises absentes du schéma minimal, donc son effet est reproduit ici.
{
  const d = await freshDb(true)
  await d.exec(UP)
  await d.exec(UP095)
  await d.exec("grant truncate, references, trigger on public.platform_settings to anon, authenticated; alter default privileges for role postgres in schema public grant truncate, references, trigger on tables to anon, authenticated")
  await d.exec(DOWN)
  eq("défauts prod : 094 → 095 → rollback 095 → rollback 094, droits TRUNCATE d'origine", await tg(d), ["anon", "authenticated", "postgres", "service_role"])
  await d.close()
}

// 6. Empreintes
const sums = readFileSync(W + "094_sha256.txt", "utf8").trim().split("\n").map((l) => l.split(/\s+/))
for (const [h, f] of sums) eq(`sha256 ${f}`, createHash("sha256").update(readFileSync(ROOT + f)).digest("hex"), h)

console.log(fails ? `\n${fails} échec(s)` : "\nTout est vert")
