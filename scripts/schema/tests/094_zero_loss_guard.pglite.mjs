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
create schema auth;
create function auth.role() returns text language sql stable as $$ select nullif(current_setting('request.jwt.claim.role', true), '') $$;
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
insert into public.profiles values ('10000000-0000-0000-0000-000000000001','producteur',null,'ci'),
 ('10000000-0000-0000-0000-000000000003','producteur','00000000-0000-0000-0000-000000000003','ci');
`)
await db.exec(PROD)
await db.exec(`create trigger trg_orders_apply_pricing before insert on public.orders for each row execute function orders_apply_pricing();
create trigger trg_protect_order_insert before insert on public.orders for each row execute function protect_order_insert_privileged();
select set_config('request.jwt.claim.role', 'service_role', false);`)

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
  (select json_agg(json_build_object('k', key, 'v', value, 'd', description) order by key) from public.platform_settings) settings`)).rows[0]
const orderRows = async () => (await db.query(`select ${COLS}, payout_ref from public.orders order by payout_ref, subtotal`)).rows
const margin = (r, payout) => r.seller_commission + Number(r.buyer_service_fee) - Math.round((Number(r.product_price) + Number(r.buyer_service_fee)) * 0.03 + 100) - payout

// 0. Commandes existantes avant 094
const baseline = {}
for (const s of [S1, S3]) for (const p of PRICES) baseline[`${s}:${p}`] = await insert(s, p, "before")
const before = await catalog()
const rowsBefore = await orderRows()

// 1. Application, drapeau éteint
await db.exec(UP)
const v = (await db.query(VERIFY)).rows
eq("verify lecture seule : 6 vérifications, toutes à true", [v.length, v.filter((r) => r.ok !== true).map((r) => r.check)], [6, []])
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

// 5. Rollback exact
const rowsBeforeRollback = await orderRows()
await db.exec(DOWN)
eq("rollback : catalogue (fonctions, ACL, triggers de orders) et platform_settings identiques à l'état d'avant 094", await catalog(), before)
eq("rollback : aucune commande modifiée", await orderRows(), rowsBeforeRollback)
eq("après rollback : tarification d'origine (Graine 10 M = 12 000)", (await insert(S1, 10000000, "after")).seller_commission, 12000)
await db.exec(DOWN)
ok("rollback rejouable")

// 6. Empreintes
const sums = readFileSync(W + "094_sha256.txt", "utf8").trim().split("\n").map((l) => l.split(/\s+/))
for (const [h, f] of sums) eq(`sha256 ${f}`, createHash("sha256").update(readFileSync(ROOT + f)).digest("hex"), h)

console.log(fails ? `\n${fails} échec(s)` : "\nTout est vert")
