// Rejeu PGlite de la migration 089 (grille tarifaire v2, mode 'grid') sur la définition PROD actuelle de
// gwa_quote_pricing (077 + 088, md5 pg_get_functiondef ba6dfdc7… relevé le 02/12/2026), avec les 6 offres prod
// (seuils de franchise prod), les réglages prod (frais acheteur 250, surplus coopératives 0,02, mode legacy)
// et les droits prod (EXECUTE : postgres et service_role). Même méthode que 088_surplus_mode.pglite.mjs.
// Usage : npm i --no-save @electric-sql/pglite && node scripts/schema/tests/089_grid.pglite.mjs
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
const refuses = async (sql) => { try { await db.exec(sql); return false } catch { try { await db.exec("rollback") } catch {} return true } }

const U088 = file("scripts/schema/088_franchise_surplus_mode.sql")
const UP = file("scripts/schema/089_pricing_grid_v2.sql")
const DOWN = file("scripts/schema/089_pricing_grid_v2.rollback.sql")
const ACT = file("scripts/schema/activation/089_activation_grid.sql")
const ACT_RB = file("scripts/schema/activation/089_activation_grid.rollback.sql")
const PROD_077 = file("scripts/schema/088_franchise_surplus_mode.rollback.sql").match(/CREATE OR REPLACE FUNCTION[\s\S]*?\$function\$;/)[0].replace(/;$/, "")
const PROD_MD5 = "ba6dfdc7b3fdf88a62183cc2636e17d9"
await db.exec(`
create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
grant usage on schema public to anon, authenticated, service_role;
create table public.platform_settings(id uuid primary key default gen_random_uuid(), key text unique not null, value jsonb, description text, updated_by uuid, updated_at timestamptz default now());
create table public.pricing_plans(id uuid primary key default gen_random_uuid(), name text not null, target text not null, monthly_fee integer not null default 0,
  commission_rate numeric(8,4) not null, buyer_service_fee_fixed integer not null default 0, buyer_service_fee_rate numeric(8,4) not null default 0,
  franchise_threshold integer not null default 0, franchise_cap integer not null default 0, switch_threshold integer, next_plan_id uuid,
  is_active boolean not null default true, created_at timestamptz default now(), updated_at timestamptz default now(), payout_included integer not null default 0,
  currency varchar not null default 'XOF', code text);
create table public.profiles(id uuid primary key, user_type text, pricing_plan_id uuid, country text);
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
insert into public.profiles(id,user_type,pricing_plan_id) values ('10000000-0000-0000-0000-000000000001','producteur',null),('10000000-0000-0000-0000-000000000002','cooperative',null),
 ('10000000-0000-0000-0000-000000000003','producteur','00000000-0000-0000-0000-000000000003'),('10000000-0000-0000-0000-000000000004','cooperative','00000000-0000-0000-0000-000000000005');
`)

await db.exec(PROD_077 + ";")
await db.exec(`revoke all on function public.gwa_quote_pricing(uuid,numeric,uuid) from public, anon, authenticated; grant execute on function public.gwa_quote_pricing(uuid,numeric,uuid) to service_role;`)
await db.exec(U088)
// Vendeurs avec les valeurs libres de profiles.country vues en prod (ci, Côte d’Ivoire, vide, NULL) + un pays non configuré
await db.exec(`update public.profiles set country = 'ci' where id = '10000000-0000-0000-0000-000000000001';
update public.profiles set country = 'Côte d’Ivoire' where id = '10000000-0000-0000-0000-000000000002';
update public.profiles set country = '' where id = '10000000-0000-0000-0000-000000000003';
insert into public.profiles(id,user_type,pricing_plan_id,country) values ('10000000-0000-0000-0000-000000000005','cooperative','00000000-0000-0000-0000-000000000006','SN');`)

const meta = async () => (await db.query(`select p.prosecdef, p.provolatile, p.proconfig, p.proacl::text acl, pg_get_function_identity_arguments(p.oid) args, p.prorettype::regtype::text rt,
  (select count(*)::int from pg_proc where proname='gwa_quote_pricing') n, md5(pg_get_functiondef(p.oid)) md5 from pg_proc p where proname='gwa_quote_pricing'`)).rows[0]
const PRICES = [0, 1, 499, 30000, 100000, 132999, 133000, 133001, 133007, 133013, 250000, 311999, 312000, 312001, 312050, 400000, 499999, 500000, 500001, 500025, 500050, 641999, 642000, 642001, 642009, 700000, 999999, 1000000, 1000001, 1000010, 1500000, 2000000, 2514250, 4014251, 10000000]
const PLAN_IDS = [1, 2, 3, 4, 5, 6].map((i) => `00000000-0000-0000-0000-00000000000${i}`)
const SELLERS = [1, 2, 3, 4, 5].map((i) => `10000000-0000-0000-0000-00000000000${i}`)
const q = async (seller, price, plan) => (await db.query(`select public.gwa_quote_pricing(${seller ? `'${seller}'` : "null"}, ${price}${plan ? `, '${plan}'` : ""})::text q`)).rows[0].q
async function grid() {
  const out = {}
  for (const price of PRICES) {
    for (const id of PLAN_IDS) out[`plan ${id.slice(-1)} ${price}`] = await q(null, price, id)
    for (const id of SELLERS) out[`seller ${id.slice(-1)} ${price}`] = await q(id, price)
  }
  return out
}
const same = (a, b) => Object.keys(a).filter((k) => a[k] !== b[k])
const setting = async (k) => (await db.query(`select value::text v from public.platform_settings where key='${k}'`)).rows.map((r) => r.v)
const setMode = (v) => db.exec(`update public.platform_settings set value='${v}'::jsonb where key='franchise_surplus_mode'`)
const audits = async () => (await db.query(`select count(*)::int n from public.pricing_param_audit`)).rows[0].n
const planSwitches = async () => (await db.query(`select code, switch_threshold sw from public.pricing_plans where code in ('FREE','STARTER','COOP_START') order by code`)).rows
const PROD_SWITCH = [{ code: "COOP_START", sw: 1000000 }, { code: "FREE", sw: 250000 }, { code: "STARTER", sw: 500000 }]
const V2_SWITCH = [{ code: "COOP_START", sw: 1200000 }, { code: "FREE", sw: 300000 }, { code: "STARTER", sw: 500000 }]


// 0. Définition prod (077 + 088) chargée
const prodMeta = await meta()
eq("définition prod chargée (077 + 088) : md5 pg_get_functiondef = prod", prodMeta.md5, PROD_MD5)
const baseline = await grid()
await setMode('"commission_minus_1pt"')
const baselineM1 = await grid()
await setMode('"legacy"')
ok(`devis de référence capturés : ${Object.keys(baseline).length} en legacy, ${Object.keys(baselineM1).length} en commission_minus_1pt`)

// 1. 089 : aucun changement de devis, mêmes caractéristiques et droits
await db.exec(UP)
const m1 = await meta()
eq("089 : une seule fonction, même signature", [m1.n, m1.args, m1.rt], [1, prodMeta.args, prodMeta.rt])
eq("089 : SECURITY DEFINER, STABLE, search_path et droits identiques à la prod", [m1.prosecdef, m1.provolatile, m1.proconfig, m1.acl], [prodMeta.prosecdef, prodMeta.provolatile, prodMeta.proconfig, prodMeta.acl])
eq("089 : mode toujours legacy, clé pricing_default_country = CI", [await setting("franchise_surplus_mode"), await setting("pricing_default_country")], [['"legacy"'], ['"CI"']])
eq("089 legacy : devis identiques à l'octet près (jsonb::text), 6 offres + 5 vendeurs × 35 prix", same(baseline, await grid()), [])
await setMode('"commission_minus_1pt"')
eq("089 commission_minus_1pt : devis identiques à l'octet près à avant 089", same(baselineM1, await grid()), [])
await setMode('"legacy"')
for (const v of ['"GRID"', '"grid "', "true", "null", '"autre"', "{}"]) {
  await setMode(v)
  eq(`mode ${v} → legacy (devis identiques)`, same(baseline, await grid()), [])
}
await setMode('"legacy"')
await db.exec(UP)
eq("089 rejouée : idempotente, devis identiques (1 version, 6 paliers)", [same(baseline, await grid()), (await db.query(`select count(*)::int n from public.pricing_grid_tiers`)).rows[0].n, (await db.query(`select count(*)::int n from public.pricing_grid_versions`)).rows[0].n], [[], 6, 1])
eq("089 : pricing_plans.switch_threshold inchangés (prod : 250 000 / 500 000 / 1 000 000)", await planSwitches(), PROD_SWITCH)

// 2. Paramètres : copie exacte de pricing_plans (seuils de franchise prod sans arrondi), surplus de la décision
const tiers = (await db.query(`select t.plan_code, t.rank, t.monthly_fee, t.base_rate::text r, t.franchise_threshold thr, t.surplus_rate::text s, t.switch_to_plan_code nx, t.switch_threshold sw, t.quote_only qo,
  p.franchise_threshold pthr, p.commission_rate::text pr, p.monthly_fee pfee from public.pricing_grid_tiers t join public.pricing_grid_versions g on g.id = t.grid_version_id join public.pricing_plans p on p.code = t.plan_code where g.country_code='CI' and g.version = 2 order by t.target desc, t.rank`)).rows
eq("paramètres CI : seuils de franchise = pricing_plans à l'identique (Fédération 0 → aucun)", tiers.map((t) => [t.plan_code, t.thr, t.pthr]), [["FREE", 133000, 133000], ["STARTER", 312000, 312000], ["PRO", 642000, 642000], ["COOP_START", 500000, 500000], ["COOP_PRO", 1000000, 1000000], ["COOP_ENTERPRISE", null, 0]])
eq("paramètres CI : taux et abonnements = pricing_plans (Fédération sur devis)", tiers.map((t) => [t.plan_code, Number(t.r) === Number(t.pr), t.monthly_fee]), [["FREE", true, 0], ["STARTER", true, 3000], ["PRO", true, 8000], ["COOP_START", true, 8000], ["COOP_PRO", true, 20000], ["COOP_ENTERPRISE", true, null]])
eq("paramètres CI : surplus 8/7/6/6/5 %, Fédération = plancher (NULL), bascules 300k/500k/1,2M", tiers.map((t) => [t.plan_code, t.s, t.nx, t.sw, t.qo]), [["FREE", "0.080000", "STARTER", 300000, false], ["STARTER", "0.070000", "PRO", 500000, false], ["PRO", "0.060000", null, null, false], ["COOP_START", "0.060000", "COOP_PRO", 1200000, false], ["COOP_PRO", "0.050000", null, null, false], ["COOP_ENTERPRISE", null, null, null, true]])
const check = JSON.parse((await db.query(`select public.gwa_pricing_grid_check('CI', 2)::text c`)).rows[0].c)
eq("gwa_pricing_grid_check('CI') : ok, aucune erreur, bascules calculées = stockées", [check.ok, check.errors, check.tiers.filter((t) => t.switch_threshold != null).map((t) => [t.plan_code, t.switch_computed])], [true, [], [["COOP_START", 1200000], ["FREE", 300000], ["STARTER", 500000]]])
eq("version CI v2 : libellé v2, brouillon sans date d'effet, frais acheteur = platform_settings (250), plancher 0,05, XOF", (await db.query(`select g.version, g.label, g.status, g.effective_from, g.buyer_service_fee_fixed f, g.surplus_floor::text fl, c.currency_code c from public.pricing_grid_versions g join public.pricing_country_settings c using (country_code)`)).rows, [{ version: 2, label: "v2", status: "draft", effective_from: null, f: 250, fl: "0.050000", c: "XOF" }])

// 3. Droits : aucun accès anon / authenticated ; journal en lecture seule pour service_role ; RLS active
const priv = (await db.query(`select r.rolname, t.tbl,
  has_table_privilege(r.rolname, 'public.'||t.tbl, 'SELECT') s, has_table_privilege(r.rolname, 'public.'||t.tbl, 'INSERT') i, has_table_privilege(r.rolname, 'public.'||t.tbl, 'UPDATE') u
  from (values ('anon'),('authenticated'),('service_role')) r(rolname), (values ('pricing_country_settings'),('pricing_grid_versions'),('pricing_grid_tiers'),('pricing_param_audit')) t(tbl) order by 1,2`)).rows
eq("anon et authenticated : aucun droit sur les 4 tables", priv.filter((p) => p.rolname !== "service_role" && (p.s || p.i || p.u)), [])
eq("service_role : lecture/écriture des paramètres, lecture seule du journal", priv.filter((p) => p.rolname === "service_role").map((p) => [p.tbl, p.s, p.i, p.u]), [["pricing_country_settings", true, true, true], ["pricing_grid_tiers", true, true, true], ["pricing_grid_versions", true, true, true], ["pricing_param_audit", true, false, false]])
eq("RLS active sur les 4 tables", (await db.query(`select relname, relrowsecurity from pg_class where relname in ('pricing_country_settings','pricing_grid_versions','pricing_grid_tiers','pricing_param_audit') order by 1`)).rows.map((r) => r.relrowsecurity), [true, true, true, true])
const fx = (await db.query(`select proname, has_function_privilege('anon', p.oid, 'EXECUTE') a, has_function_privilege('authenticated', p.oid, 'EXECUTE') au, prosecdef from pg_proc p where proname in ('gwa_pricing_country','gwa_pricing_grid_check','gwa_pricing_param_audit','gwa_pricing_floor_guard','gwa_quote_pricing') order by 1`)).rows
eq("fonctions : SECURITY DEFINER, aucun EXECUTE pour anon ni authenticated", fx.map((f) => [f.proname, f.a, f.au, f.prosecdef]), [["gwa_pricing_country", false, false, true], ["gwa_pricing_floor_guard", false, false, true], ["gwa_pricing_grid_check", false, false, true], ["gwa_pricing_param_audit", false, false, true], ["gwa_quote_pricing", false, false, true]])

// 4. Contraintes : plancher strictement > 4,5 %, surplus jamais sous le plancher
eq("CHECK : plancher 0,045 refusé", await refuses(`update public.pricing_grid_versions set surplus_floor = 0.045 where version = 2`), true)
eq("CHECK : plancher 0,04 refusé", await refuses(`update public.pricing_grid_versions set surplus_floor = 0.04 where version = 2`), true)
eq("garde-fou : plancher 0,055 refusé (Union 5 % passerait sous le plancher)", await refuses(`update public.pricing_grid_versions set surplus_floor = 0.055 where version = 2`), true)
eq("garde-fou : surplus Union 4,9 % refusé (sous le plancher 5 %)", await refuses(`update public.pricing_grid_tiers set surplus_rate = 0.049 where plan_code='COOP_PRO'`), true)
eq("CHECK : surplus au-dessus du taux de l'offre refusé", await refuses(`update public.pricing_grid_tiers set surplus_rate = 0.095 where plan_code='FREE'`), true)

// 5. Journal : qui, quand, avant, après ; rien si rien ne change ; clés hors tarification ignorées
const n0 = await audits()
await db.exec(`begin; select set_config('gwa.actor_id', 'aaaaaaaa-0000-0000-0000-000000000001', true); update public.pricing_grid_tiers set switch_threshold = 300000 where plan_code = 'FREE'; commit;`)
eq("journal : UPDATE sans changement → aucune ligne", await audits(), n0)
await db.exec(`begin; select set_config('gwa.actor_id', 'aaaaaaaa-0000-0000-0000-000000000001', true); update public.pricing_grid_versions set surplus_floor = 0.046 where version = 2; commit;`)
const a1 = (await db.query(`select table_name, row_key, action, old_value->>'surplus_floor' o, new_value->>'surplus_floor' n, actor_id::text actor, db_role, changed_at is not null t from public.pricing_param_audit order by id desc limit 1`)).rows[0]
eq("journal : modification du plancher (table, clé, ancienne/nouvelle valeur, acteur, rôle, date)", a1, { table_name: "pricing_grid_versions", row_key: "CI:v2", action: "UPDATE", o: "0.050000", n: "0.046000", actor: "aaaaaaaa-0000-0000-0000-000000000001", db_role: "postgres", t: true })
await db.exec(`update public.pricing_grid_versions set surplus_floor = 0.05 where version = 2`)
await db.exec(`insert into public.platform_settings(key,value) values ('autre_cle','1'); update public.platform_settings set value='2' where key='autre_cle'; delete from public.platform_settings where key='autre_cle';`)
const n1 = await audits()
await setMode('"legacy "'); await setMode('"legacy"')
await db.exec(`update public.pricing_plans set switch_threshold = 250000 where code = 'FREE'`)
await db.exec(`update public.pricing_plans set monthly_fee = 3001 where code = 'STARTER'; update public.pricing_plans set monthly_fee = 3000 where code = 'STARTER';`)
eq("journal : clé hors tarification ignorée ; mode (×2) et pricing_plans (×2) journalisés", (await audits()) - n1, 4)
eq("journal : seed 089 journalisé (1 pays, 1 version, 6 paliers « CI:v2:… », 1 clé)", (await db.query(`select count(*)::int n, count(*) filter (where row_key like 'CI:v2:%')::int t from public.pricing_param_audit where action='INSERT'`)).rows[0], { n: 9, t: 6 })
eq("devis toujours identiques après ces modifications annulées", same(baseline, await grid()), [])

// 5 bis. Versions : unicité (pays, version), une seule version active par pays et par date, date obligatoire
eq("UNIQUE (pays, version) : une 2e version 2 pour la CI refusée", await refuses(`insert into public.pricing_grid_versions(country_code, version, label, buyer_service_fee_fixed, surplus_floor) values ('CI', 2, 'doublon', 250, 0.05)`), true)
eq("version active sans date d'effet refusée", await refuses(`update public.pricing_grid_versions set status = 'active' where version = 2`), true)
await setMode('"grid"')
eq("mode grid mais v2 en brouillon : aucune version en vigueur → devis legacy identiques", same(baseline, await grid()), [])
await setMode('"legacy"')

// 6. Activation : montants attendus vérifiés à la main + formule indépendante sur toutes les offres et tous les prix
const FUTURE = "2099-01-01 00:00:00+00"
const ACT_FUTURE = ACT.replace("set_config('gwa.grid_effective_from', '', TRUE)", `set_config('gwa.grid_effective_from', '${FUTURE}', TRUE)`)
if (ACT_FUTURE === ACT) ko("paramètre de date d'effet introuvable dans le script d'activation")
const nAct = await audits()
await db.exec(ACT_FUTURE)
eq("activation avec date d'effet future : v2 active datée, mode grid, journalisée (version + mode, pas les seuils)", [await setting("franchise_surplus_mode"), (await db.query(`select status, effective_from::text e from public.pricing_grid_versions where version = 2`)).rows[0], (await audits()) - nAct], [['"grid"'], { status: "active", e: "2099-01-01 00:00:00+00" }, 2])
eq("date d'effet future : pricing_plans.switch_threshold encore aux valeurs prod (250 000 / 1 000 000)", await planSwitches(), PROD_SWITCH)
eq("AVANT la date d'effet : devis identiques à la prod (octet près)", same(baseline, await grid()), [])
await db.exec(`update public.pricing_grid_versions set effective_from = now() - interval '1 second' where version = 2`)
eq("après la date (sans relancer l'activation) : pricing_plans toujours aux valeurs prod (pas de job, la copie ne devance pas)", await planSwitches(), PROD_SWITCH)
eq("après la date (sans relancer l'activation) : les devis suivent déjà la v2", JSON.parse(await q(null, 500000, PLAN_IDS[0])).seller_commission, 41330)
await db.exec(`update public.pricing_grid_versions set effective_from = '${FUTURE}' where version = 2`)
await db.exec(ACT_RB)
eq("rollback d'activation (date encore future) : seuils de bascule prod conservés (250 000 / 500 000 / 1 000 000)", await planSwitches(), PROD_SWITCH)
await db.exec(`update public.pricing_grid_versions set effective_from = now() - interval '1 second' where version = 2`)
await db.exec(ACT)
eq("réactivation après rollback : version déjà active, date d'effet conservée (passée)", (await db.query(`select status, effective_from < now() p from public.pricing_grid_versions where version = 2`)).rows[0], { status: "active", p: true })
eq("réactivation à date déjà passée : pricing_plans aligné sur la grille v2 (300 000 / 1 200 000)", await planSwitches(), V2_SWITCH)
const active = await grid()
const planDefs = { 1: [0.09, 133000, 0.08], 2: [0.08, 312000, 0.07], 3: [0.07, 642000, 0.06], 4: [0.07, 500000, 0.06], 5: [0.06, 1000000, 0.05], 6: [0.05, null, 0.05] }
const roundRate = (amount, rate) => Math.floor((amount * Math.round(rate * 1e6) + 500000) / 1e6)
const expected = (id, price) => {
  const [r, thr, s] = planDefs[id]
  return thr != null && price > thr ? roundRate(thr, r) + roundRate(price - thr, s) : roundRate(price, r)
}
const bad = []
for (const price of PRICES) for (const id of [1, 2, 3, 4, 5, 6]) {
  const x = JSON.parse(active[`plan ${id} ${price}`])
  if (Number(x.seller_commission) !== expected(id, price) || Number(x.buyer_service_fee) !== 250 || Number(x.total_amount) !== price + 250 || Number(x.seller_net_amount) !== price - expected(id, price)) bad.push(`${id}@${price}: ${x.seller_commission} ≠ ${expected(id, price)}`)
}
eq("grid : commission = round(seuil × taux) + round(dépassement × surplus), frais 250, net et total cohérents (6 offres × 35 prix)", bad, [])
const c = (id, p) => JSON.parse(active[`plan ${id} ${p}`]).seller_commission
eq("cas limites à la main : Graine 133 000 / 133 001 / 133 007 / 133 013 = 11 970 / 11 970 / 11 971 / 11 971", [c(1, 133000), c(1, 133001), c(1, 133007), c(1, 133013)], [11970, 11970, 11971, 11971])
eq("cas limites à la main : Pousse 312 000 / 312 001 / 312 050 = 24 960 / 24 960 / 24 964", [c(2, 312000), c(2, 312001), c(2, 312050)], [24960, 24960, 24964])
eq("cas limites à la main : Récolte 642 000 / 642 001 / 642 009 = 44 940 / 44 940 / 44 941", [c(3, 642000), c(3, 642001), c(3, 642009)], [44940, 44940, 44941])
eq("cas limites à la main : Coopérative 500 000 / 500 001 / 500 025 = 35 000 / 35 000 / 35 002", [c(4, 500000), c(4, 500001), c(4, 500025)], [35000, 35000, 35002])
eq("cas limites à la main : Union 1 000 000 / 1 000 001 / 1 000 010 = 60 000 / 60 000 / 60 001", [c(5, 1000000), c(5, 1000001), c(5, 1000010)], [60000, 60000, 60001])
eq("cas à la main : Graine 500 000 = 41 330 ; Pousse 400 000 = 31 120 ; Récolte 700 000 = 48 420 ; Union 1,5 M = 85 000", [c(1, 500000), c(2, 400000), c(3, 700000), c(5, 1500000)], [41330, 31120, 48420, 85000])
eq("cas à la main : Coopérative 600 000 = 35 000 + round(100 000 × 0,06) = 41 000", JSON.parse(await q(null, 600000, PLAN_IDS[3])).seller_commission, 41000)
const fed = JSON.parse(active["plan 6 10000000"])
eq("Fédération : aucun seuil → 5 % de tout le panier (10 M → 500 000), quote_only, pas de surplus", [fed.seller_commission, fed.franchise_applied, fed.quote_only, fed.surplus_rate_applied], [500000, false, true, null])
eq("Fédération : commission identique au legacy pour tous les prix", PRICES.every((p) => JSON.parse(active[`plan 6 ${p}`]).seller_commission === JSON.parse(baseline[`plan 6 ${p}`]).seller_commission), true)
const below = []
for (const id of [1, 2, 3, 4, 5]) for (const price of PRICES.filter((p) => p <= planDefs[id][1])) if (JSON.parse(active[`plan ${id} ${price}`]).seller_commission !== JSON.parse(baseline[`plan ${id} ${price}`]).seller_commission) below.push(`${id}@${price}`)
eq("au seuil et en dessous : commission identique au legacy", below, [])
const g1 = JSON.parse(active["plan 1 500000"])
eq("APRÈS la date d'effet — réponse grid : clés legacy + pricing_mode, pays, devise, version, libellé, seuil, surplus appliqué", [g1.pricing_mode, g1.country_code, g1.currency_code, g1.grid_version, g1.grid_label, g1.franchise_threshold, g1.surplus_rate_applied, g1.franchise_applied, g1.commission_rate_applied], ["grid", "CI", "XOF", 2, "v2", 133000, 0.08, true, 0.09])
eq("pays : 'ci', 'Côte d’Ivoire', '', NULL et 'SN' (non configuré) → CI", [1, 2, 3, 4, 5].map((i) => JSON.parse(active[`seller ${i} 500000`]).country_code), ["CI", "CI", "CI", "CI", "CI"])
eq("vendeur Fédération assigné (pays SN → CI) : 5 %", JSON.parse(active["seller 5 2000000"]).seller_commission, 100000)
await db.exec(`update public.pricing_grid_tiers set surplus_rate = null where plan_code = 'COOP_PRO'`)
await db.exec(`update public.pricing_grid_versions set surplus_floor = 0.046 where version = 2`)
eq("plancher paramétrable : Union au plancher 4,6 % (1,5 M → 60 000 + 23 000)", JSON.parse(await q(null, 1500000, PLAN_IDS[4])).seller_commission, 83000)
await db.exec(`update public.pricing_grid_versions set surplus_floor = 0.05 where version = 2; update public.pricing_grid_tiers set surplus_rate = 0.05 where plan_code = 'COOP_PRO'`)
await db.exec(`update public.pricing_country_settings set is_active = false where country_code = 'CI'`)
eq("pays inactif → repli sur le bloc historique (devis legacy identiques)", same(baseline, await grid()), [])
await db.exec(`update public.pricing_country_settings set is_active = true where country_code = 'CI'`)
await db.exec(`delete from public.platform_settings where key = 'pricing_default_country'`)
eq("sans pays par défaut : vendeur 'SN' → legacy ; vendeur 'ci' → grid", [JSON.parse(await q(SELLERS[4], 2000000)).pricing_mode ?? "legacy", JSON.parse(await q(SELLERS[0], 500000)).pricing_mode], ["legacy", "grid"])
await db.exec(`insert into public.platform_settings(key,value) values ('pricing_default_country','"CI"')`)
// Version en vigueur à la date du devis : une v3 datée dans le futur ne s'applique pas ; datée dans le passé, si.
await db.exec(`insert into public.pricing_grid_versions(country_code, version, label, status, effective_from, buyer_service_fee_fixed, surplus_floor) values ('CI', 3, 'v3-test', 'active', '${FUTURE}', 300, 0.05);
insert into public.pricing_grid_tiers(grid_version_id, plan_code, target, rank, monthly_fee, base_rate, franchise_threshold, surplus_rate, switch_to_plan_code, switch_threshold, quote_only)
  select (select id from public.pricing_grid_versions where version = 3), plan_code, target, rank, monthly_fee, base_rate, franchise_threshold, surplus_rate, switch_to_plan_code, switch_threshold, quote_only
  from public.pricing_grid_tiers where grid_version_id = (select id from public.pricing_grid_versions where version = 2);`)
const atV = async () => { const x = JSON.parse(await q(null, 500000, PLAN_IDS[0])); return [x.grid_version, x.buyer_service_fee] }
eq("v3 active datée au futur : le devis applique encore la v2 (en vigueur)", await atV(), [2, 250])
eq("une seule version active par pays et par date : v3 à la même date que v2 refusée", await refuses(`update public.pricing_grid_versions set effective_from = (select effective_from from public.pricing_grid_versions where version = 2) where version = 3`), true)
await db.exec(`update public.pricing_grid_versions set effective_from = now() - interval '0.5 second' where version = 3`)
eq("v3 datée au passé (plus récente que v2) : le devis applique la v3", await atV(), [3, 300])
await db.exec(`update public.pricing_grid_versions set status = 'retired' where version = 3`)
eq("v3 retirée : retour à la v2", await atV(), [2, 250])
await db.exec(`delete from public.pricing_grid_versions where version = 3`)
const mAct = await meta()
eq("activation : fonction et droits non touchés", [mAct.md5, mAct.acl], [m1.md5, m1.acl])

// 7. Rollback d'activation (mode + restauration des seuils prod) puis refus hors état
await db.exec(ACT_RB)
eq("rollback d'activation : mode = legacy, devis identiques à la référence prod", [await setting("franchise_surplus_mode"), same(baseline, await grid())], [['"legacy"'], []])
eq("rollback d'activation : seuils de bascule = valeurs prod exactes (250 000 / 500 000 / 1 000 000)", await planSwitches(), PROD_SWITCH)
eq("rollback d'activation rejoué hors état : refusé", await refuses(ACT_RB), true)
eq("refus hors état : seuils de bascule toujours ceux de la prod", await planSwitches(), PROD_SWITCH)
await db.exec(`update public.pricing_grid_tiers set switch_threshold = 250000 where plan_code = 'FREE'`)
eq("activation refusée si la grille ne passe pas le contrôle (bascule ≠ abonnement / écart de taux)", [await refuses(ACT), await setting("franchise_surplus_mode"), await planSwitches()], [true, ['"legacy"'], PROD_SWITCH])
await db.exec(`update public.pricing_grid_tiers set switch_threshold = 300000 where plan_code = 'FREE'`)

// 8. Rollback 089 : refusé en grid ; sinon définition prod exacte, journal conservé
await db.exec(ACT)
eq("rollback 089 refusé tant que le mode vaut grid", await refuses(DOWN), true)
await db.exec(ACT_RB)
const nAud = await audits()
await db.exec(DOWN)
const m2 = await meta()
eq("rollback 089 : pg_get_functiondef = prod (md5)", m2.md5, PROD_MD5)
eq("rollback 089 : droits, SECURITY, volatilité, search_path = prod", [m2.prosecdef, m2.provolatile, m2.proconfig, m2.acl], [prodMeta.prosecdef, prodMeta.provolatile, prodMeta.proconfig, prodMeta.acl])
eq("rollback 089 : tables de paramètres, fonctions et clé retirées ; journal conservé (+1 : retrait de la clé)", [
  (await db.query(`select count(*)::int n from pg_class where relname in ('pricing_country_settings','pricing_grid_versions','pricing_grid_tiers')`)).rows[0].n,
  (await db.query(`select count(*)::int n from pg_proc where proname like 'gwa_pricing_%'`)).rows[0].n,
  await setting("pricing_default_country"), (await audits()) - nAud], [0, 0, [], 1])
eq("rollback 089 : devis identiques à la référence prod", same(baseline, await grid()), [])
await db.exec(UP)
eq("rejeu 089 après rollback (journal existant) : devis identiques", same(baseline, await grid()), [])

const sha = (s) => createHash("sha256").update(s).digest("hex")
console.log("sha256 089 up        ", sha(UP)); console.log("sha256 089 down      ", sha(DOWN))
console.log("sha256 089 activation", sha(ACT)); console.log("sha256 089 act. rb   ", sha(ACT_RB))
console.log(process.exitCode ? "ÉCHEC" : "TOUT OK")
