// Rejeu PGlite de la migration 088 (mode du surplus) et de son rollback sur la définition PROD de
// gwa_quote_pricing relevée le 02/12/2026 (pg_get_functiondef, md5 3f587d4c...), avec les 6 offres prod,
// les réglages prod (frais acheteur 250, surplus coopératives 0,02) et les droits prod (EXECUTE : service_role).
// Usage : npm i --no-save @electric-sql/pglite && node scripts/schema/tests/088_surplus_mode.pglite.mjs
// (REPO=/chemin/du/repo si le script est lancé depuis un autre dossier.)
import { PGlite } from "@electric-sql/pglite"
import { readFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { fileURLToPath } from "node:url"
const REPO = process.env.REPO || fileURLToPath(new URL("../../../", import.meta.url))
const file = (p) => readFileSync(REPO + "/" + p, "utf8")
const db = new PGlite()
const ok = (m) => console.log("OK  ", m)
const ko = (m) => { console.log("FAIL", m); process.exitCode = 1 }
const eq = (label, got, want) => (JSON.stringify(got) === JSON.stringify(want) ? ok(label) : ko(`${label} : ${JSON.stringify(got)} ≠ ${JSON.stringify(want)}`))

const UP = file("scripts/schema/088_franchise_surplus_mode.sql")
const DOWN = file("scripts/schema/088_franchise_surplus_mode.rollback.sql")
const ACT = file("scripts/schema/activation/088_activation_surplus_commission_minus_1pt.sql")
const ACT_RB = file("scripts/schema/activation/088_activation_surplus_commission_minus_1pt.rollback.sql")
const PROD_DEF = readFileSync(REPO + "/scripts/schema/088_franchise_surplus_mode.rollback.sql", "utf8")
  .match(/CREATE OR REPLACE FUNCTION[\s\S]*?\$function\$;/)[0].replace(/;$/, "")

await db.exec(`
create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
grant usage on schema public to anon, authenticated, service_role;
create table public.platform_settings(id uuid primary key default gen_random_uuid(), key text unique not null, value jsonb, description text, updated_by uuid, updated_at timestamptz default now());
create table public.pricing_plans(id uuid primary key default gen_random_uuid(), name text not null, target text not null, monthly_fee integer not null default 0,
  commission_rate numeric(8,4) not null, buyer_service_fee_fixed integer not null default 0, buyer_service_fee_rate numeric(8,4) not null default 0,
  franchise_threshold integer not null default 0, franchise_cap integer not null default 0, switch_threshold integer, next_plan_id uuid,
  is_active boolean not null default true, created_at timestamptz default now(), updated_at timestamptz default now(), payout_included integer not null default 0,
  currency varchar not null default 'XOF', code text);
create table public.profiles(id uuid primary key, user_type text, pricing_plan_id uuid);
insert into public.pricing_plans(id,name,code,target,monthly_fee,commission_rate,franchise_threshold,franchise_cap,switch_threshold,payout_included) values
 ('00000000-0000-0000-0000-000000000001','FREE','FREE','producer',0,0.09,133000,12000,250000,0),
 ('00000000-0000-0000-0000-000000000002','STARTER','STARTER','producer',3000,0.08,312000,25000,500000,3),
 ('00000000-0000-0000-0000-000000000003','PRO','PRO','producer',8000,0.07,642000,45000,null,99),
 ('00000000-0000-0000-0000-000000000004','COOP_START','COOP_START','cooperative',8000,0.07,500000,35000,1000000,5),
 ('00000000-0000-0000-0000-000000000005','COOP_PRO','COOP_PRO','cooperative',20000,0.06,1000000,60000,null,99),
 ('00000000-0000-0000-0000-000000000006','COOP_ENTERPRISE','COOP_ENTERPRISE','cooperative',0,0.05,0,0,null,99);
insert into public.platform_settings(key,value,description) values
 ('buyer_service_fee_fixed','250','Frais fixe payé par l’acheteur, en FCFA'),
 ('franchise_surplus_rate','0.02','Part du montant au-dessus du seuil, ajoutée au plafond pour les plans coopératifs');
insert into public.profiles values ('10000000-0000-0000-0000-000000000001','producteur',null),('10000000-0000-0000-0000-000000000002','cooperative',null),
 ('10000000-0000-0000-0000-000000000003','producteur','00000000-0000-0000-0000-000000000003'),('10000000-0000-0000-0000-000000000004','cooperative','00000000-0000-0000-0000-000000000005');
`)
await db.exec(PROD_DEF + ";")
await db.exec(`revoke all on function public.gwa_quote_pricing(uuid,numeric,uuid) from public, anon, authenticated; grant execute on function public.gwa_quote_pricing(uuid,numeric,uuid) to service_role;`)

const meta = async () => (await db.query(`select p.prosecdef, p.provolatile, p.proconfig, p.proacl::text acl, pg_get_function_identity_arguments(p.oid) args, p.prorettype::regtype::text rt,
  (select count(*)::int from pg_proc where proname='gwa_quote_pricing') n, md5(pg_get_functiondef(p.oid)) md5 from pg_proc p where proname='gwa_quote_pricing'`)).rows[0]
const PRICES = [0, 1, 499, 30000, 100000, 132999, 133000, 133001, 133007, 250000, 311999, 312000, 312001, 312050, 400000, 499999, 500000, 500001, 500025, 500050, 641999, 642000, 642001, 700000, 999999, 1000000, 1000001, 1000010, 1500000, 2000000, 2514250, 4014251, 10000000]
const PLAN_IDS = [1, 2, 3, 4, 5, 6].map((i) => `00000000-0000-0000-0000-00000000000${i}`)
const SELLERS = [1, 2, 3, 4].map((i) => `10000000-0000-0000-0000-00000000000${i}`)
async function grid() {
  const out = {}
  for (const price of PRICES) {
    for (const id of PLAN_IDS) out[`plan ${id.slice(-1)} ${price}`] = (await db.query(`select public.gwa_quote_pricing(null, ${price}, '${id}')::text q`)).rows[0].q
    for (const id of SELLERS) out[`seller ${id.slice(-1)} ${price}`] = (await db.query(`select public.gwa_quote_pricing('${id}', ${price})::text q`)).rows[0].q
  }
  return out
}
const same = (a, b) => Object.keys(a).filter((k) => a[k] !== b[k])
const setting = async (k) => (await db.query(`select value::text v from public.platform_settings where key='${k}'`)).rows.map((r) => r.v)

// 0. Contrôle de la définition prod chargée
const prodMeta = await meta()
eq("définition prod chargée : md5 pg_get_functiondef = prod", prodMeta.md5, "3f587d4cbaa8c0980b10e304d32c76bc")
const baseline = await grid()
ok(`devis de référence capturés : ${Object.keys(baseline).length}`)

// 1. 088 : aucun changement de devis, mêmes caractéristiques et droits
await db.exec(UP)
const m1 = await meta()
eq("088 : une seule fonction, même signature", [m1.n, m1.args, m1.rt], [1, prodMeta.args, prodMeta.rt])
eq("088 : SECURITY DEFINER, STABLE, search_path et droits identiques à la prod", [m1.prosecdef, m1.provolatile, m1.proconfig, m1.acl], [prodMeta.prosecdef, prodMeta.provolatile, prodMeta.proconfig, prodMeta.acl])
eq("088 : franchise_surplus_mode = legacy", await setting("franchise_surplus_mode"), ['"legacy"'])
eq("088 : franchise_surplus_rate et buyer_service_fee_fixed intacts", [await setting("franchise_surplus_rate"), await setting("buyer_service_fee_fixed")], [["0.02"], ["250"]])
eq("088 legacy : devis identiques à l'octet près (jsonb::text), plans et vendeurs", same(baseline, await grid()), [])
await db.exec(UP)
eq("088 rejouée : idempotente (1 ligne, legacy)", await setting("franchise_surplus_mode"), ['"legacy"'])
eq("088 rejouée : devis toujours identiques", same(baseline, await grid()), [])

// 2. Valeurs inconnues du mode = legacy
for (const v of ['"COMMISSION_MINUS_1PT"', '"commission_minus_1pt "', "true", "1", "null", '"autre"', "{}"]) {
  await db.exec(`update public.platform_settings set value='${v}'::jsonb where key='franchise_surplus_mode'`)
  eq(`mode ${v} → legacy (devis identiques)`, same(baseline, await grid()), [])
}
await db.exec(`update public.platform_settings set value='"legacy"'::jsonb where key='franchise_surplus_mode'`)
await db.exec(`delete from public.platform_settings where key='franchise_surplus_mode'`)
eq("clé absente → legacy (devis identiques)", same(baseline, await grid()), [])
await db.exec(`insert into public.platform_settings(key,value) values ('franchise_surplus_mode','"legacy"')`)

// 3. Activation (script séparé) : valeurs attendues, formule entière, Fédération et sous-seuil inchangés
await db.exec(ACT)
eq("activation : mode = commission_minus_1pt", await setting("franchise_surplus_mode"), ['"commission_minus_1pt"'])
const active = await grid()
const planDefs = { 1: [0.09, 133000, 12000], 2: [0.08, 312000, 25000], 3: [0.07, 642000, 45000], 4: [0.07, 500000, 35000], 5: [0.06, 1000000, 60000], 6: [0.05, 0, 0] }
const expected = (id, price) => {
  const [c, thr, cap] = planDefs[id]
  if (thr > 0 && cap > 0 && price > thr) {
    const bp = Math.round(c * 10000)
    return cap + Math.floor(((price - thr) * Math.max(0, bp - 100) + 5000) / 10000)
  }
  return Math.floor(price * Math.round(c * 10000) / 10000 + 0.5)
}
const bad = []
for (const price of PRICES) for (const id of [1, 2, 3, 4, 5, 6]) {
  const q = JSON.parse(active[`plan ${id} ${price}`])
  if (Number(q.seller_commission) !== expected(id, price)) bad.push(`${id}@${price}: ${q.seller_commission} ≠ ${expected(id, price)}`)
}
eq("activation : commission SQL = plafond + (commission − 1 pt) × dépassement, pour 6 offres × tous les paliers de prix", bad, [])
const fed = PRICES.every((p) => active[`plan 6 ${p}`] === baseline[`plan 6 ${p}`])
eq("activation : Fédération identique à l'octet près pour tous les prix", fed, true)
const below = []
for (const id of [1, 2, 3, 4, 5]) for (const price of PRICES.filter((p) => p <= planDefs[id][1])) if (active[`plan ${id} ${price}`] !== baseline[`plan ${id} ${price}`]) below.push(`${id}@${price}`)
eq("activation : au seuil et en dessous, devis identiques", below, [])
eq("activation : Graine 500 000 = 41 360, Coopérative 600 000 (vendeur coop par défaut) = 41 000", [
  JSON.parse(active["plan 1 500000"]).seller_commission,
  JSON.parse((await db.query(`select public.gwa_quote_pricing('10000000-0000-0000-0000-000000000002', 600000)::text q`)).rows[0].q).seller_commission,
], [41360, 41000])
const mAct = await meta()
eq("activation : fonction et droits non touchés", [mAct.md5, mAct.acl], [m1.md5, m1.acl])

// 4. Rollback d'activation
await db.exec(ACT_RB)
eq("rollback d'activation : mode = legacy", await setting("franchise_surplus_mode"), ['"legacy"'])
eq("rollback d'activation : devis identiques à la référence", same(baseline, await grid()), [])
// Les scripts refusent de s'exécuter hors de leur état attendu
let refused = false
try { await db.exec(ACT_RB) } catch { refused = true }
await db.exec("rollback")
eq("rollback d'activation rejoué hors état : refusé", refused, true)
await db.exec(`update public.platform_settings set value='0.03'::jsonb where key='franchise_surplus_rate'`)
refused = false
try { await db.exec(ACT) } catch { refused = true }
await db.exec("rollback")
eq("activation refusée si franchise_surplus_rate ≠ 0.02 (transaction annulée)", [refused, await setting("franchise_surplus_mode")], [true, ['"legacy"']])
await db.exec(`update public.platform_settings set value='0.02'::jsonb where key='franchise_surplus_rate'`)

// 5. Rollback de 088 : définition prod exacte, clé retirée, devis identiques
await db.exec(DOWN)
const m2 = await meta()
eq("rollback 088 : pg_get_functiondef = prod (md5)", m2.md5, "3f587d4cbaa8c0980b10e304d32c76bc")
eq("rollback 088 : droits, SECURITY, volatilité, search_path = prod", [m2.prosecdef, m2.provolatile, m2.proconfig, m2.acl], [prodMeta.prosecdef, prodMeta.provolatile, prodMeta.proconfig, prodMeta.acl])
eq("rollback 088 : clé franchise_surplus_mode retirée (valeur legacy)", await setting("franchise_surplus_mode"), [])
eq("rollback 088 : devis identiques à la référence", same(baseline, await grid()), [])
// Rollback quand le mode est activé : la clé est conservée
await db.exec(UP)
await db.exec(`update public.platform_settings set value='"commission_minus_1pt"'::jsonb where key='franchise_surplus_mode'`)
await db.exec(DOWN)
eq("rollback 088 avec mode activé : clé conservée, fonction prod restaurée (devis legacy)", [await setting("franchise_surplus_mode"), same(baseline, await grid())], [['"commission_minus_1pt"'], []])
// Rejeu complet après rollback
await db.exec(`delete from public.platform_settings where key='franchise_surplus_mode'`)
await db.exec(UP)
eq("rejeu 088 après rollback : devis identiques", same(baseline, await grid()), [])
const sha = (s) => createHash("sha256").update(s).digest("hex")
console.log("sha256 088 up  ", sha(UP)); console.log("sha256 088 down", sha(DOWN))
console.log(process.exitCode ? "ÉCHEC" : "TOUT OK")
