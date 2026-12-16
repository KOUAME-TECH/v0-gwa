// Simulation PGlite du lot 090 + 091 (application, idempotence, règlement, double règlement, rollback exact).
// Schéma réduit reproduisant la prod du 09/12/2026 : grants des 3 tables (090), contrainte payment_status,
// triggers protect_escrow_insert / protect_order_privileged_columns / sync_lifecycle, gwa_record_ledger_entry (077).
// Usage : npm i --no-save @electric-sql/pglite && node scripts/schema/tests/lot_090_091.pglite.mjs
import { PGlite } from "@electric-sql/pglite"
import { readFileSync } from "node:fs"
const W = new URL("../", import.meta.url).pathname
const rd = (p) => readFileSync(W + p, "utf8")
const db = new PGlite()
let fails = 0
const ok = (m) => console.log("OK  ", m)
const ko = (m) => { console.log("FAIL", m); fails++; process.exitCode = 1 }
const norm = (v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, norm(v[k])])) : Array.isArray(v) ? v.map(norm) : v)
const eq = (a, b, m) => (JSON.stringify(norm(a)) === JSON.stringify(norm(b)) ? ok(m) : ko(`${m} : ${JSON.stringify(a)} ≠ ${JSON.stringify(b)}`))
async function as(role, sql, params, legacy = role) {
  await db.exec(`reset role; select set_config('request.jwt.claims', '{"role":"${role}"}', false); select set_config('request.jwt.claim.role', '${legacy}', false); set role ${role};`)
  try { return await db.query(sql, params) } finally { await db.exec("reset role; select set_config('request.jwt.claims', '', false); select set_config('request.jwt.claim.role', '', false)") }
}
async function fails_with(fn, re, m) { try { await fn(); ko(`${m} : a réussi`) } catch (e) { re.test(e.message) ? ok(`${m} → ${e.message.slice(0, 70)}`) : ko(`${m} → autre erreur : ${e.message}`) } }
const O1 = "11111111-1111-1111-1111-111111111111", O2 = "22222222-2222-2222-2222-222222222222", O3 = "33333333-3333-3333-3333-333333333333"
const U = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", S = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"

await db.exec(`
create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
grant usage on schema public to anon, authenticated, service_role;
create schema auth; grant usage on schema auth to anon, authenticated, service_role;
create function auth.role() returns text language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role'))::text $$;
create table public.admin_roles(id uuid primary key default gen_random_uuid(), user_id uuid unique not null, role text not null);
create table public.audit_logs(id uuid primary key default gen_random_uuid(), action text);
create table public.factoring_requests(id uuid primary key default gen_random_uuid(), requester_id uuid not null);
revoke all on public.admin_roles, public.audit_logs, public.factoring_requests from public;
grant all on public.admin_roles to anon, authenticated, service_role;
grant select, truncate, references, trigger, maintain on public.audit_logs to anon, authenticated; grant all on public.audit_logs to service_role;
grant select, update, delete, truncate, references, trigger, maintain on public.factoring_requests to anon, authenticated; grant all on public.factoring_requests to service_role;

create table public.orders(id uuid primary key, buyer_id uuid not null, seller_id uuid not null, status text default 'pending'
  check (status = any (array['draft','pending','paid','paid_preorder','confirmed','processing','shipped','delivered','completed','cancelled','disputed'])),
  total_amount numeric not null, payment_method text, payment_status text default 'pending'
  check (payment_status = any (array['pending','paid','failed','refunded'])),
  escrow_status text default 'pending', payment_reference text, currency text not null default 'XOF', fulfillment_mode text,
  lifecycle_status text, updated_at timestamptz default now());
create table public.escrow_transactions(id uuid primary key default gen_random_uuid(), order_id uuid not null, tranche_numero int not null default 1,
  montant_fcfa int not null, pourcentage numeric not null, status text not null default 'pending', due_event text not null default 'a_la_commande',
  due_days int, paid_at timestamptz, payment_reference text, unique(order_id, tranche_numero));
create table public.financial_ledger(id uuid primary key default gen_random_uuid(), transaction_id uuid, account_debit text not null, account_credit text not null,
  amount int not null check (amount > 0), currency varchar not null default 'XOF', entry_type text not null default 'normal', created_at timestamptz not null default now());
create table public.order_audit_log(id uuid primary key default gen_random_uuid(), order_id uuid not null, action text not null, new_value text, performed_by uuid, notes text);
grant select, update, delete on public.escrow_transactions to anon, authenticated;
grant all on public.orders, public.escrow_transactions, public.financial_ledger, public.order_audit_log to service_role;
grant select, insert, update on public.orders, public.order_audit_log to authenticated;

create function public.protect_escrow_insert() returns trigger language plpgsql security definer set search_path to 'public' as $f$
declare jwt_role text := coalesce(current_setting('request.jwt.claim.role', true), auth.role());
begin if jwt_role = 'service_role' then return new; end if; raise exception 'escrow_insert_service_only' using errcode = '42501'; end $f$;
create trigger trg_protect_escrow_insert before insert on public.escrow_transactions for each row execute function public.protect_escrow_insert();
create function public.protect_order_privileged_columns() returns trigger language plpgsql security definer set search_path to 'public' as $f$
declare jwt_role text := coalesce(current_setting('request.jwt.claim.role', true), auth.role());
begin if jwt_role = 'service_role' then return new; end if; new.payment_status := old.payment_status; new.escrow_status := old.escrow_status; return new; end $f$;
create trigger trg_protect_order_privileged before update on public.orders for each row execute function public.protect_order_privileged_columns();
create function public.orders_sync_lifecycle() returns trigger language plpgsql as $f$
begin new.lifecycle_status := case when new.payment_status = 'paid' then 'paid' else 'pending' end; return new; end $f$;
create trigger trg_orders_sync_lifecycle before insert or update on public.orders for each row execute function public.orders_sync_lifecycle();
create function public.gwa_record_ledger_entry(p_transaction_id uuid, p_debit text, p_credit text, p_amount integer, p_currency text default 'XOF')
returns uuid language plpgsql security definer set search_path to 'public' as $f$
declare new_id uuid; begin if p_amount is null or p_amount <= 0 then raise exception 'montant invalide'; end if;
insert into public.financial_ledger(transaction_id, account_debit, account_credit, amount, currency) values (p_transaction_id, p_debit, p_credit, p_amount, coalesce(nullif(p_currency, ''), 'XOF')) returning id into new_id; return new_id; end $f$;
revoke all on function public.gwa_record_ledger_entry(uuid,text,text,integer,text) from public; grant execute on function public.gwa_record_ledger_entry(uuid,text,text,integer,text) to service_role;

insert into public.orders(id, buyer_id, seller_id, total_amount, payment_method, payment_reference) values
 ('${O1}', '${U}', '${S}', 2500, 'geniuspay', 'REF-1'), ('${O2}', '${U}', '${S}', 4000, 'geniuspay', 'REF-2'), ('${O3}', '${U}', '${S}', 1000, 'geniuspay', 'REF-3');
`)
await as("service_role", `insert into public.escrow_transactions(order_id, montant_fcfa, pourcentage) values ('${O1}', 2500, 100), ('${O2}', 4000, 100)`)

const verify = rd("lots/090-091/verify.sql")
const runVerify = async (phase) => {
  const rows = (await db.query(verify)).rows
  const bad = rows.filter((r) => !r[`ok_${phase}`])
  bad.length ? ko(`verify ${phase} : ${bad.map((b) => `${b.ordre} ${b.check_name}=${b.valeur} (attendu ${b[phase]})`).join(" | ")}`) : ok(`verify ${phase} : ${rows.length}/${rows.length} conformes`)
}
const acl = async () => (await db.query(`select relname, relacl::text from pg_class where relname in ('admin_roles','audit_logs','factoring_requests') order by 1`)).rows
const aclBefore = await acl()
await runVerify("avant")

console.log("— Correctifs bloquants (constat prod) —")
try { await as("service_role", `update public.orders set payment_status = 'processing' where id = '${O3}'`); ko("ancienne écriture /pay 'processing' acceptée ?!") }
catch (e) { e.code === "23514" ? ok("ancienne écriture /pay 'processing' → 23514 orders_payment_status_check (reproduit)") : ko("autre erreur : " + e.code + " " + e.message) }
{ // nouvelle écriture /pay (route corrigée) : référence + méthode, statut inchangé (pending), même filtre
  const r = await as("service_role", `update public.orders set payment_reference = 'REF-3', payment_method = 'geniuspay', updated_at = now() where id = '${O3}' and payment_status in ('pending','failed','processing') and payment_status <> 'paid' returning payment_status`)
  eq(r.rows, [{ payment_status: "pending" }], "nouvelle écriture /pay : 1 ligne, reste pending, contrainte respectée")
}
await fails_with(() => as("authenticated", `insert into public.escrow_transactions(order_id, montant_fcfa, pourcentage) values ('${O3}', 1000, 100)`), /permission denied|escrow_insert_service_only/, "séquestre inséré par authenticated refusé")

console.log("— 090 seule, puis 091 seule, deux fois chacune (idempotence) —")
for (const i of [1, 2]) { await db.exec(rd("090_write_lockdown_admin_audit_factoring.sql")); ok(`090 n°${i}`) }
eq((await db.query(verify)).rows.find((r) => r.ordre === 1).valeur, "0", "après 090 seule : §2 = 0")
for (const i of [1, 2]) { await db.exec(rd("091_atomic_geniuspay_settlement.sql")); ok(`091 n°${i}`) }
await runVerify("apres")

console.log("— RPC —")
const state = async (o) => (await db.query(`select o.payment_status, o.escrow_status, o.status, e.status es, (select count(*)::int from public.financial_ledger l where l.transaction_id = o.id) nl, (select count(*)::int from public.order_audit_log a where a.order_id = o.id) na from public.orders o left join public.escrow_transactions e on e.order_id = o.id where o.id = $1`, [o])).rows[0]
const settle = (role, o, ref, legacy) => as(role, `select public.gwa_settle_geniuspay_payment($1::uuid, $2) as r`, [o, ref], legacy)
await fails_with(() => settle("authenticated", O1, "REF-1"), /permission denied/, "authenticated ne peut pas exécuter la RPC")
await fails_with(() => settle("anon", O1, "REF-1"), /permission denied/, "anon ne peut pas exécuter la RPC")
{ // appel sans JWT (connexion directe, propriétaire) → refus, rien ne change
  await db.exec("reset role; select set_config('request.jwt.claims', '', false); select set_config('request.jwt.claim.role', '', false)")
  await fails_with(() => db.query(`select public.gwa_settle_geniuspay_payment('${O1}', 'REF-1')`), /service role required/, "appel sans JWT refusé")
  eq(await state(O1), { payment_status: "pending", escrow_status: "pending", status: "pending", es: "pending", nl: 0, na: 0 }, "sans JWT : commande non payée, séquestre inchangé, aucune écriture")
}
// claim legacy vide + claims service_role : la garde (NULLIF) passe, le trigger prod (sans NULLIF) neutralise payment_status
// → la garde de persistance annule toute la transaction (pas d'état partiel)
await fails_with(() => settle("service_role", O1, "REF-1", ""), /order payment state was not persisted/, "claim legacy vide : trigger neutralisant → transaction annulée")
eq(await state(O1), { payment_status: "pending", escrow_status: "pending", status: "pending", es: "pending", nl: 0, na: 0 }, "aucun état partiel après annulation")
let r = (await settle("service_role", O1, "REF-1")).rows[0].r
eq(r, { ok: true, already_paid: false, repaired: true }, "règlement O1")
eq(await state(O1), { payment_status: "paid", escrow_status: "held", status: "confirmed", es: "held", nl: 1, na: 1 }, "état O1 : payé, séquestre held, 1 écriture, 1 audit")
r = (await settle("service_role", O1, "REF-1")).rows[0].r
eq(r, { ok: true, already_paid: true, repaired: false }, "rejeu O1 idempotent")
eq(await state(O1), { payment_status: "paid", escrow_status: "held", status: "confirmed", es: "held", nl: 1, na: 1 }, "rejeu O1 : aucune écriture en plus")
console.log("— 092 optionnelle (hors fenêtre) —")
await db.exec(rd("092_payin_unique_index.sql")); await db.exec(rd("092_payin_unique_index.sql")); ok("092 appliquée deux fois (idempotente)")
await fails_with(() => as("service_role", `insert into public.financial_ledger(transaction_id, account_debit, account_credit, amount) values ('${O1}', 'GATEWAY_GENIUSPAY', 'ESCROW_GWA', 2500)`), /financial_ledger_payin_order_uidx|duplicate key/, "2e écriture pay-in directe refusée par l'index 092")
await db.exec(rd("092_payin_unique_index.rollback.sql")); await db.exec(rd("092_payin_unique_index.rollback.sql"))
eq((await db.query(`select count(*)::int n from pg_indexes where indexname = 'financial_ledger_payin_order_uidx'`)).rows[0].n, 0, "rollback 092 : index retiré (idempotent)")
await fails_with(() => settle("service_role", O2, "REF-X"), /payment reference mismatch/, "référence erronée refusée")
await fails_with(() => settle("service_role", O3, "REF-3"), /escrow transaction missing/, "séquestre absent → refus fail-closed")
eq(await state(O3), { payment_status: "pending", escrow_status: "pending", status: "pending", es: null, nl: 0, na: 0 }, "O3 : aucun état partiel")
// Atomicité : un échec après l'écriture du livre annule tout (montant d'écriture pay-in déjà présent mais différent)
await as("service_role", `insert into public.financial_ledger(transaction_id, account_debit, account_credit, amount, entry_type) values ('${O2}', 'GATEWAY_GENIUSPAY', 'ESCROW_GWA', 1, 'correction')`)
await fails_with(() => settle("service_role", O2, "REF-2"), /does not match/, "écriture pay-in incohérente → refus")
eq((await state(O2)).payment_status, "pending", "O2 : commande non modifiée après refus")
await fails_with(() => as("service_role", `select public.gwa_settle_geniuspay_payment('${O2}', 'REF-2')`, undefined, "authenticated"), /service role required/, "claim legacy non service_role → refus")

console.log("— Rollback 091 puis 090, deux fois —")
for (const i of [1, 2]) {
  await db.exec(rd("091_atomic_geniuspay_settlement.rollback.sql"))
  await db.exec(rd("090_write_lockdown_admin_audit_factoring.rollback.sql"))
  ok(`rollback n°${i}`)
}
await runVerify("apres_rollback")
eq(await acl(), aclBefore, "ACL des 3 tables identique mot pour mot à l'avant")
eq((await db.query(`select count(*)::int n from pg_proc where proname = 'gwa_settle_geniuspay_payment'`)).rows[0].n, 0, "RPC supprimée")
eq((await db.query(`select count(*)::int n from public.financial_ledger`)).rows[0].n, 2, "données du livre conservées par le rollback")
console.log(fails ? `ÉCHEC : ${fails}` : "TOUT VERT")
