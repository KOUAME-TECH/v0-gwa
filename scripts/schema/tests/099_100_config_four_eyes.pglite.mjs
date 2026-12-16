// Simulation PGlite de 099 (lot A #104) puis 100 (D4 #105), avec rollbacks.
// Fixture minimale reproduisant les objets prod utiles : rôles Supabase (anon, authenticated, service_role BYPASSRLS),
// default privileges (ALL), admin_roles, feature_flags, platform_settings, country_configs, withdrawal_requests.
// Usage : node scripts/schema/tests/099_100_config_four_eyes.pglite.mjs
import { PGlite } from "@electric-sql/pglite"
import { readFileSync } from "node:fs"
import { createHash } from "node:crypto"
const W = new URL("../", import.meta.url).pathname
const rd = (f) => readFileSync(W + f, "utf8")
const s099 = rd("099_config_registry.sql"), r099 = rd("099_config_registry.rollback.sql"), v099 = rd("tests/099_config_registry_verify.sql")
const s100 = rd("100_four_eyes_pricing_payouts.sql"), r100 = rd("100_four_eyes_pricing_payouts.rollback.sql"), v100 = rd("tests/100_four_eyes_pricing_payouts_verify.sql")
const V = JSON.parse(rd("tests/fixtures/099_vectors.json"))
const db = new PGlite()
let failures = 0
const ok = (m) => console.log("OK  ", m)
const ko = (m) => { console.log("FAIL", m); failures++ }
const check = (c, m) => (c ? ok(m) : ko(m))
const one = async (q, p) => (await db.query(q, p)).rows[0]
async function as(role, q, p) {
  await db.exec("set role " + role)
  try { return await db.query(q, p) } finally { await db.exec("reset role") }
}
async function fails(role, q, re, label, p) {
  try { await as(role, q, p); ko(label + " : a réussi") }
  catch (e) { re.test(e.message) ? ok(label + " → " + e.message.slice(0, 90)) : ko(label + " → autre erreur : " + e.message) }
}
const S1 = "11111111-1111-4111-8111-111111111111", S2 = "22222222-2222-4222-8222-222222222222"
const F1 = "33333333-3333-4333-8333-333333333333", F2 = "44444444-4444-4444-8444-444444444444"
const A1 = "55555555-5555-4555-8555-555555555555", SP = "66666666-6666-4666-8666-666666666666", U = "77777777-7777-4777-8777-777777777777"
const W1 = "88888888-8888-4888-8888-888888888881", W2 = "88888888-8888-4888-8888-888888888882"

await db.exec([
  "create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;",
  "grant usage on schema public to anon, authenticated, service_role;",
  "alter default privileges in schema public grant all on tables to anon, authenticated, service_role;",
  "alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;",
  "alter default privileges in schema public grant all on functions to anon, authenticated, service_role;",
  "create table public.admin_roles(id uuid primary key default gen_random_uuid(), user_id uuid not null unique, role text not null, is_active boolean default true);",
  "create table public.feature_flags(name text primary key, is_active_public boolean, is_active_beta boolean, description text);",
  "insert into public.feature_flags values ('factoring', false, false, null), ('profile_deletion', false, false, null), ('wallet', false, false, null), ('video_calls', false, false, null), ('rfq_aggregation', true, false, null), ('eudr_tracking', true, false, null);",
  "create table public.platform_settings(id uuid primary key default gen_random_uuid(), key text unique not null, value jsonb not null, description text, updated_by uuid, updated_at timestamptz default now());",
  "insert into public.platform_settings(key, value) values ('buyer_service_fee_fixed', '250'), ('franchise_surplus_rate', '\"0.02\"'), ('franchise_surplus_mode', '\"legacy\"'), ('payout_fee_cost', '300'), ('commission_rate', '{\"free\": 8}');",
  "create table public.country_configs(id uuid primary key default gen_random_uuid(), country_code text not null unique, currency varchar(3) not null default 'XOF', payment_provider text not null default 'geniuspay', is_active boolean not null default true);",
  "insert into public.country_configs(country_code) values ('CI');",
  "create table public.withdrawal_requests(id uuid primary key, user_id uuid, amount_fcfa integer, status text not null, processing_by uuid);",
  "insert into public.withdrawal_requests values ('" + W1 + "', '" + U + "', 10000, 'processing', '" + F1 + "'), ('" + W2 + "', '" + U + "', 5000, 'pending', null);",
  "insert into public.admin_roles(user_id, role) values ('" + S1 + "', 'super_admin'), ('" + S2 + "', 'super_admin'), ('" + F1 + "', 'finance_admin'), ('" + F2 + "', 'finance_admin'), ('" + A1 + "', 'admin'), ('" + SP + "', 'support');",
].join("\n"))

const snap = async () => JSON.stringify((await db.query(
  "select 'rel:' || c.relname::text || ':' || c.relkind::text || ':' || coalesce(c.relacl::text, '') s from pg_class c where c.relnamespace = 'public'::regnamespace " +
  "union all select 'fn:' || p.oid::regprocedure::text from pg_proc p where p.pronamespace = 'public'::regnamespace " +
  "union all select 'con:' || conname::text || ':' || pg_get_constraintdef(oid) from pg_constraint where connamespace = 'public'::regnamespace " +
  "union all select 'ff:' || name || ':' || coalesce(is_active_public::text, '') from public.feature_flags " +
  "union all select 'ps:' || key || ':' || value::text from public.platform_settings " +
  "union all select 'wr:' || id::text || ':' || status || ':' || coalesce(processing_by::text, '') from public.withdrawal_requests order by 1")).rows.map((r) => r.s))
const before = await snap()

console.log("— 099 —")
await db.exec(s099)
const vr = (await db.query(v099)).rows
check(vr.every((r) => r.ok === true), "verify 099 : " + vr.filter((r) => !r.ok).map((r) => r.check + "=" + r.value).join(",") || "tout ok")
const imp = (await db.query("select v.key, v.value::text v, ps.value::text p from public.config_parameter_values v join public.config_parameters c on c.key = v.key join public.platform_settings ps on 'platform_settings.' || ps.key = c.legacy_source")).rows
check(imp.length === 4 && imp.every((r) => r.v === r.p), "import à l'identique (4 clés, jsonb identique, y compris une valeur texte)")
check((await one("select count(*)::int n from public.feature_flags where name in ('config_registry','maintenance_mode') and is_active_public = false")).n === 2, "drapeaux config_registry et maintenance_mode créés éteints")
check((await one("select code, currency, timezone, phone_prefix from public.countries where code = 'CI'")) !== undefined, "pays CI importé depuis country_configs")

console.log("— Parité SQL / TS (vecteurs partagés) —")
await db.exec("set session_replication_role = replica")
await db.exec("insert into public.countries(code, name_fr, currency, locale, timezone, phone_prefix, status) values ('SN', 'Sénégal', 'XOF', 'fr-SN', 'Africa/Dakar', '+221', 'draft')")
await db.exec("insert into public.config_parameters(key, domain, value_schema, scopes, sensitivity, default_value, description_fr) values ('test.fee', 'pricing', '{}', '{country,plan_code}', 'normal', null, 't'), ('test.with_default', 'limits', '{}', '{}', 'normal', '7', 't')")
let ver = 0
for (const v of V.params.rows) {
  ver++
  await db.query("insert into public.config_parameter_values(key, country_code, scope, value, version, effective_from, effective_to, status) values ($1, $2, $3, $4, $5, $6, $7, $8)",
    [v.key, v.country_code, JSON.stringify(v.scope), JSON.stringify(v.value), ver, v.effective_from, v.effective_to, v.status])
}
for (const r of V.flags.rules) {
  await db.query("insert into public.feature_flag_rules(id, flag_key, priority, country_code, user_types, admin_roles, audience, allowlist, rollout_percent, enabled, valid_from, valid_to, status, created_by) overriding system value values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)",
    [r.id, r.flag_key, r.priority, r.country_code, r.user_types, r.admin_roles, r.audience, r.allowlist, r.rollout_percent, r.enabled, r.valid_from, r.valid_to, r.status, S1])
}
await db.exec("set session_replication_role = origin")
let pf = 0
for (const c of V.flags.cases) {
  const got = (await as("service_role", "select public.gwa_flag_enabled($1, $2::jsonb, $3::timestamptz) v", [c.key, JSON.stringify(c.ctx), c.at])).rows[0].v
  if (got !== c.expected) { pf++; ko("flag " + c.key + " " + c.why + " : " + got) }
}
check(pf === 0, "gwa_flag_enabled = vecteurs (" + V.flags.cases.length + " cas)")
const bk = (await one("select public.gwa_flag_bucket('video_calls', '00000000-0000-4000-8000-00000000000b') b")).b
const bkTs = createHash("sha256").update("video_calls:00000000-0000-4000-8000-00000000000b").digest().readUInt32BE(0) % 100
check(bk === bkTs, "seau déterministe SQL = Node (" + bk + ")")
pf = 0
for (const c of V.params.cases) {
  const got = (await as("service_role", "select public.gwa_param($1, $2, $3::jsonb, $4::timestamptz) v", [c.key, c.country, JSON.stringify(c.scope), c.at])).rows[0].v
  if (JSON.stringify(got ?? null) !== JSON.stringify(c.expected)) { pf++; ko("param " + JSON.stringify(c) + " : " + JSON.stringify(got)) }
}
check(pf === 0, "gwa_param = vecteurs (" + V.params.cases.length + " cas)")
pf = 0
for (const c of V.validate) {
  const got = (await one("select public.gwa_config_validate($1::jsonb, $2::jsonb) v", [JSON.stringify(c.schema), JSON.stringify(c.value)])).v
  if (got !== c.expected) { pf++; ko("validate " + JSON.stringify(c) + " : " + got) }
}
check(pf === 0, "gwa_config_validate = vecteurs (" + V.validate.length + " cas)")
await db.exec("set session_replication_role = replica; delete from public.feature_flag_rules; delete from public.config_parameter_values where key like 'test.%'; delete from public.config_parameters where key like 'test.%'; delete from public.countries where code = 'SN'; set session_replication_role = origin")

console.log("— Quatre yeux (099) —")
const KEY = "pricing.buyer_service_fee_fixed"
const ins = "insert into public.change_requests(kind, target_id, payload, reason, requested_by) values ($1, $2, $3::jsonb, $4, $5) returning id"
await fails("service_role", ins, /initiateur non administrateur/, "demande par un non-admin", ["config_parameter_value", KEY, '{"value": 275}', "hausse test", U])
const cr1 = (await as("service_role", ins, ["config_parameter_value", KEY, '{"value": 275}', "hausse test", S1])).rows[0].id
ok("demande créée (pending) par super_admin")
await fails("service_role", ins, /change_requests_one_open|duplicate/, "2e demande ouverte sur la même cible", ["config_parameter_value", KEY, '{"value": 280}', "doublon", F1])
const dec = "update public.change_requests set status = $2, decided_by = $3, decision_reason = $4 where id = $1"
await fails("service_role", dec, /four_eyes: l'approbateur doit être différent/, "auto-approbation", [cr1, "approved", S1, null])
await fails("service_role", dec, /rôle approbateur requis/, "approbation par admin simple", [cr1, "approved", A1, null])
await fails("service_role", dec, /rôle approbateur requis/, "approbation par support", [cr1, "approved", SP, null])
await fails("service_role", dec, /change_requests_reject_reason/, "refus sans motif", [cr1, "rejected", F1, null])
await fails("service_role", "update public.change_requests set payload = '{\"value\": 1}' where id = $1", /champs immuables/, "payload modifié", [cr1])
await fails("service_role", "insert into public.config_parameter_values(key, value, version, effective_from, status, created_by) values ($1, '275', 9, now(), 'active', $2)", /demande approuvée requise/, "valeur sensible sans demande approuvée", [KEY, F1])
await as("service_role", dec, [cr1, "approved", F1, null])
ok("approbation par finance_admin distinct")
await as("service_role", "select public.gwa_config_set_value($1, null, '{}', '275', '2027-01-01T00:00:00Z', $2, $3)", [KEY, cr1, F1])
await as("service_role", "update public.change_requests set status = 'applied', apply_result = '{\"ok\": true}' where id = $1", [cr1])
const now = (await as("service_role", "select public.gwa_param($1, 'CI', '{}', '2026-12-16T00:00:00Z')::text v", [KEY])).rows[0].v
const later = (await as("service_role", "select public.gwa_param($1, 'CI', '{}', '2027-02-01T00:00:00Z')::text v", [KEY])).rows[0].v
check(now === "250" && later === "275", "date d'effet : 250 avant le 01/01/2027, 275 après (valeur précédente fermée)")
await fails("service_role", "update public.change_requests set status = 'pending' where id = $1", /transition applied -> pending/, "retour en arrière", [cr1])
await fails("service_role", "delete from public.change_requests where id = $1", /append-only|permission denied/, "suppression d'une demande", [cr1])
const cr2 = (await as("service_role", ins, ["config_parameter_value", KEY, '{"value": 260}', "chevauchement", S1])).rows[0].id
await as("service_role", dec, [cr2, "approved", S2, null])
await fails("service_role", "insert into public.config_parameter_values(key, value, version, effective_from, status, change_request_id, created_by) values ($1, '260', 9, '2026-01-01', 'active', $2, $3)", /chevauchement/, "deux valeurs actives qui se chevauchent", [KEY, cr2, S2])
await fails("service_role", "select public.gwa_config_set_value($1, null, '{}', '260', '2026-12-20T00:00:00Z', $2, $3)", /prend déjà effet/, "pose avant une valeur future", [KEY, cr2, S2])
await fails("service_role", "insert into public.config_parameter_values(key, value, version, effective_from, status, change_request_id, created_by) values ($1, '\"260\"', 9, '2030-01-01', 'active', $2, $3)", /valeur invalide/, "valeur hors schéma", [KEY, cr2, S2])
await fails("service_role", "update public.config_parameter_values set value = '1', closed_by = $2 where key = $1", /immuable/, "valeur modifiée en place", [KEY, S2])
const cr3 = (await as("service_role", ins, ["config_parameter_value", "payout.fee_cost", '{"value": 1}', "annulation", S1])).rows[0].id
await fails("service_role", dec, /seul l'initiateur peut annuler/, "annulation par un tiers", [cr3, "cancelled", F1, null])
await as("service_role", dec, [cr3, "cancelled", S1, null]); ok("annulation par l'initiateur")

console.log("— Règles de drapeaux —")
const rule = "insert into public.feature_flag_rules(flag_key, enabled, change_request_id, created_by) values ($1, $2, $3, $4)"
await fails("service_role", rule, /demande approuvée requise/, "règle d'activation sans quatre yeux", ["video_calls", true, null, S1])
await as("service_role", rule, ["video_calls", false, null, S1]); ok("règle qui éteint (coupe-circuit) appliquée directement")
const cf = (await as("service_role", ins, ["feature_flag_rule", "factoring", '{"enabled": true}', "test verrou", S1])).rows[0].id
await as("service_role", dec, [cf, "approved", S2, null])
await fails("service_role", rule, /verrouillé/, "activation de factoring même approuvée", ["factoring", true, cf, S1])
check((await as("service_role", "select public.gwa_flag_enabled('factoring', '{}') v")).rows[0].v === false, "factoring reste éteint")
const cv = (await as("service_role", ins, ["feature_flag_rule", "rfq_aggregation", '{"enabled": true}', "activation", S1])).rows[0].id
await as("service_role", dec, [cv, "approved", F1, null])
await as("service_role", rule, ["rfq_aggregation", true, cv, S1]); ok("règle d'activation avec demande approuvée")
await fails("service_role", "update public.feature_flag_rules set priority = 1 where flag_key = 'video_calls'", /seul le retrait/, "règle modifiée en place")
await as("service_role", "update public.feature_flag_rules set status = 'retired', retired_by = $1 where flag_key = 'video_calls'", [S2]); ok("retrait d'une règle")
await fails("service_role", "delete from public.feature_flag_rules", /append-only|permission denied/, "suppression de règle")

console.log("— Journaux append-only chaînés —")
for (const j of ["config_parameter_changes", "feature_flag_changes", "change_request_events"]) {
  await fails("postgres", "update public." + j + " set actor_id = null", /append-only/, j + " UPDATE (propriétaire)")
  await fails("postgres", "delete from public." + j, /append-only/, j + " DELETE (propriétaire)")
  await fails("postgres", "truncate public." + j, /append-only/, j + " TRUNCATE (propriétaire)")
  await fails("service_role", "update public." + j + " set actor_id = null", /permission denied/, j + " UPDATE service_role")
  await fails("service_role", "insert into public." + j + "(id) values (1)", /permission denied/, j + " INSERT forgé service_role")
  const v = (await as("service_role", "select * from public.gwa_journal_verify($1)", [j])).rows[0]
  check(v.ok === true && Number(v.rows_checked) > 0, j + " : chaîne intacte (" + v.rows_checked + " lignes)")
}
await db.exec("set timezone = 'Asia/Tokyo'")
check((await one("select ok from public.gwa_journal_verify('change_request_events')")).ok === true, "vérification indépendante du TimeZone de session")
const orig = (await one("select actor_id::text a from public.change_request_events where id = 2")).a
await db.exec("reset timezone; set session_replication_role = replica; update public.change_request_events set actor_id = '" + U + "' where id = 2; set session_replication_role = origin")
const t = await one("select * from public.gwa_journal_verify('change_request_events')")
check(t.ok === false && Number(t.first_broken_id) === 2, "falsification détectée (id 2)")
await db.exec("set session_replication_role = replica; update public.change_request_events set actor_id = " + (orig ? "'" + orig + "'" : "null") + " where id = 2; set session_replication_role = origin")
check((await one("select ok from public.gwa_journal_verify('change_request_events')")).ok === true, "chaîne de nouveau intacte après restauration")
check((await as("service_role", "select count(*)::int n from public.admin_audit_journal")).rows[0].n > 0, "journal unifié lisible par service_role")

console.log("— Droits membres —")
for (const r of ["anon", "authenticated"]) {
  await fails(r, "select * from public.change_requests", /permission denied/, r + " lit change_requests")
  await fails(r, "select public.gwa_param('payout.fee_cost')", /permission denied/, r + " exécute gwa_param")
  await fails(r, "select public.gwa_flag_enabled('video_calls')", /permission denied/, r + " exécute gwa_flag_enabled")
}

console.log("— 100 (D4) —")
await db.exec(s100)
const v1 = (await db.query(v100)).rows
check(v1.filter((r) => r.check !== "rpc_versement_inchangee_presente").every((r) => r.ok === true), "verify 100 (hors RPC 065/079 absente de la fixture) : " + v1.filter((r) => !r.ok).map((r) => r.check).join(","))
const wrBefore = JSON.stringify((await db.query("select * from public.withdrawal_requests order by id")).rows)
await fails("service_role", ins, /rôle finance requis/, "demande de grille par support", ["pricing_plan_update", "plan-1", '{"patch": {}}', "grille", SP])
await fails("service_role", ins, /rôle finance requis/, "demande de grille par admin simple", ["pricing_plan_update", "plan-1", '{"patch": {}}', "grille", A1])
const cp = (await as("service_role", ins, ["pricing_plan_update", "plan-1", '{"patch": {"monthly_fee": 1}}', "grille", F1])).rows[0].id
await fails("service_role", dec, /différent de l'initiateur/, "auto-approbation de grille", [cp, "approved", F1, null])
await as("service_role", dec, [cp, "approved", S1, null]); ok("grille approuvée par une 2e personne")
await fails("service_role", ins, /transition/, "paiement proposé pour un versement non en cours", ["payout_mark_paid", W2, '{"payout_reference": "R"}', "paiement", S1])
await fails("service_role", ins, /rôle finance requis/, "paiement proposé par admin simple", ["payout_mark_paid", W1, '{"payout_reference": "R"}', "paiement", A1])
const cw = (await as("service_role", ins, ["payout_mark_paid", W1, '{"payout_reference": "R"}', "paiement", S1])).rows[0].id
await fails("service_role", dec, /différent de la personne qui a pris en charge/, "approbation par processing_by", [cw, "approved", F1, null])
await fails("service_role", dec, /différent de l'initiateur/, "auto-approbation du paiement", [cw, "approved", S1, null])
await as("service_role", dec, [cw, "approved", F2, null]); ok("paiement approuvé par une 3e personne (≠ initiateur, ≠ processing_by)")
check(JSON.stringify((await db.query("select * from public.withdrawal_requests order by id")).rows) === wrBefore, "withdrawal_requests non modifiée par 100")

console.log("— Rollbacks —")
const notices = []
await db.exec(r100, { onNotice: (n) => notices.push(String(n.message || "")) })
check(notices.some((n) => /contrainte change_requests_kind_check élargie conservée/.test(n)), "rollback 100 avec demandes D4 : contrainte conservée (NOTICE)")
await db.exec(r099)
check((await snap()) === before, "rollback 099 après 100 : schéma, ACL, drapeaux, platform_settings et withdrawal_requests identiques à l'état initial")
await db.exec(r099); await db.exec(r100)
check((await snap()) === before, "rollbacks rejouables")
await db.exec(s099); const mid = await snap(); await db.exec(s100); await db.exec(r100)
check((await snap()) === mid, "rollback 100 sans demande D4 : état exact après 099")
await db.exec(r099)
check((await snap()) === before, "rollback 099 : état initial exact")

await db.close()
if (failures) process.exitCode = 1
const h = (s) => createHash("sha256").update(s).digest("hex")
console.log(failures ? "ÉCHEC (" + failures + ")" : "TOUS LES TESTS OK")
console.log("sha256 099 :", h(s099), "\nsha256 100 :", h(s100))
