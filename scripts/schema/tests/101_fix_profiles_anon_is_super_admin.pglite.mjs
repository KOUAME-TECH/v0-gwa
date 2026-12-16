// Simulation PGlite de 101 (+ rollback) : correctif de la lecture de public.profiles par anon et authenticated.
// Schéma : fixture du test 093 (éléments prod), puis 093 appliquée, puis droits prod sur is_super_admin
// (EXECUTE réservé à postgres et service_role, cf. 035 et relevé des droits prod), contrairement au test 093
// qui accordait EXECUTE à anon et authenticated.
// Usage : npm i --no-save @electric-sql/pglite && node scripts/schema/tests/101_fix_profiles_anon_is_super_admin.pglite.mjs
import { PGlite } from "@electric-sql/pglite"
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto"
import { readFileSync } from "node:fs"
import { createHash } from "node:crypto"
const W = new URL("../", import.meta.url).pathname
const db = new PGlite({ extensions: { pgcrypto } })
const ok = (m) => console.log("OK  ", m)
let failures = 0
const ko = (m) => { console.log("FAIL", m); failures++ }
const eq = (label, a, b) => (JSON.stringify(a) === JSON.stringify(b) ? ok(label) : ko(`${label}\n  attendu ${JSON.stringify(b)}\n  obtenu  ${JSON.stringify(a)}`))
const rd = (p) => readFileSync(W + p, "utf8")
const sql093 = rd("093_profile_soft_delete.sql")
const UP = rd("101_fix_profiles_anon_is_super_admin.sql")
const DOWN = rd("101_fix_profiles_anon_is_super_admin.rollback.sql")
const VERIFY = rd("tests/101_fix_profiles_anon_is_super_admin_verify.sql")

const A = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
const B = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb" // super_admin
const C = "cccccccc-cccc-cccc-cccc-cccccccccccc" // membre non admin
const D = "dddddddd-dddd-dddd-dddd-dddddddddddd"
const E = "eeeeeeee-0000-4000-8000-000000000001" // sera supprimé logiquement
const F = "eeeeeeee-0000-4000-8000-000000000002"

// Fixture 093 extraite de son test (bloc « await db.exec(`create role anon …`) »).
const src093 = rd("tests/093_profile_soft_delete.pglite.mjs")
const start = src093.indexOf("await db.exec(`\ncreate role anon")
const end = src093.indexOf("\n`)", start)
if (start < 0 || end < 0) throw new Error("fixture 093 introuvable")
let fixture = src093.slice(src093.indexOf("`", start) + 1, end)
for (const [k, v] of Object.entries({ A, B, C, D, E, F })) fixture = fixture.replaceAll("${" + k + "}", v)
await db.exec(fixture)
await db.exec(sql093)
await db.exec(`
  revoke all on function public.is_super_admin(uuid) from public, anon, authenticated;
  grant execute on function public.is_super_admin(uuid) to service_role;
  select public.gwa_soft_delete_profile('${E}', '${B}', 'fake_profile', 'gwa');
`)

async function as(role, uid, sql) {
  const claims = JSON.stringify(uid ? { role, sub: uid } : { role })
  await db.exec(`reset role; select set_config('request.jwt.claims', '${claims}', false); set role ${role};`)
  try { return { rows: (await db.query(sql)).rows } } catch (e) { return { error: e.message } } finally {
    await db.exec("reset role; select set_config('request.jwt.claims', '', false)")
  }
}
const ids = async (role, uid, table = "profiles") => {
  const r = await as(role, uid, `select id::text as id from public.${table} order by id`)
  return r.error ? "ERR " + r.error : r.rows.map((x) => x.id)
}
const READERS = [["anon", null], ["authenticated", C], ["authenticated", E], ["authenticated", B], ["authenticated", F]]
const TABLES = ["profiles", "profiles_public", "products", "reviews", "posts", "post_comments", "followers", "cooperative_members", "rfq_requests"]
async function visibleMatrix() {
  const out = {}
  for (const [role, uid] of READERS) for (const t of TABLES) out[`${role}:${uid ? uid.slice(-4) : "-"}:${t}`] = await ids(role, uid, t)
  return out
}
async function policies() {
  return (await db.query(`select polname, polpermissive, polcmd, polroles::regrole[]::text roles,
    pg_get_expr(polqual, polrelid) q from pg_policy where polrelid = 'public.profiles'::regclass order by polname`)).rows
}
async function verifyRows() {
  const res = await db.exec(VERIFY)
  return res.filter((r) => r.rows?.[0] && "check" in r.rows[0]).flatMap((r) => r.rows)
}
const show = (rows) => rows.map((r) => `${r.ok ? "ok " : "KO "} ${r.check}`).join("\n")

// Référence : état 093 avec les droits du test 093 (EXECUTE accordé à anon/authenticated), c'est-à-dire la
// sémantique voulue par 093.
await db.exec("grant execute on function public.is_super_admin(uuid) to anon, authenticated")
const reference = await visibleMatrix()
await db.exec("revoke execute on function public.is_super_admin(uuid) from anon, authenticated")
const policies093 = await policies()

// 1. Reproduction de l'incident
for (const [role, uid] of READERS) {
  const r = await ids(role, uid);
  /permission denied for function is_super_admin/.test(r) ? ok(`état 093 prod : ${role} ${uid ? uid.slice(-4) : ""} SELECT profiles → permission denied for function is_super_admin`) : ko(`état 093 prod : ${role} aurait dû échouer, obtenu ${JSON.stringify(r)}`)
}
const rpub = await ids("anon", null, "profiles_public");
/permission denied/.test(rpub) ? ok("état 093 prod : anon SELECT profiles_public → permission denied") : ko("profiles_public anon aurait dû échouer")
for (const t of TABLES.filter((t) => !t.startsWith("profiles"))) {
  const r = await ids("anon", null, t);
  Array.isArray(r) ? ok(`état 093 prod : anon SELECT ${t} fonctionne (passe par la fonction SECURITY DEFINER)`) : ko(`anon ${t} : ${r}`)
}
let v = await verifyRows()
console.log(show(v))
v.filter((r) => r.check.startsWith("avant")).every((r) => r.ok) ? ok("verify avant 101 : prérequis ok") : ko("verify avant 101 : prérequis KO")
v.find((r) => r.check.startsWith("après: profiles_hide_deleted_select utilise"))?.ok === false ? ok("verify avant 101 : contrôle « après » faux (attendu)") : ko("verify avant 101 : contrôle « après » inattendu")

// 2. Application de 101
await db.exec(UP)
const after = await visibleMatrix()
eq("après 101 : visibilité identique à la sémantique voulue par 093 (anon, membre, titulaire supprimé, super_admin, sur 9 relations)", after, reference)
const anonIds = after["anon:-:profiles"]
Array.isArray(anonIds) && anonIds.length > 0 && !anonIds.includes(E) ? ok("anon lit profiles sans erreur et ne voit pas le profil supprimé") : ko(`anon profiles : ${JSON.stringify(anonIds)}`)
const cIds = after["authenticated:cccc:profiles"]
Array.isArray(cIds) && !cIds.includes(E) ? ok("authenticated non admin lit profiles sans erreur et ne voit pas le profil supprimé d'un tiers") : ko(`authenticated C : ${JSON.stringify(cIds)}`)
const eIds = after["authenticated:0001:profiles"]
Array.isArray(eIds) && eIds.includes(E) ? ok("le titulaire supprimé voit toujours sa propre ligne (093)") : ko(`titulaire E : ${JSON.stringify(eIds)}`)
const bIds = after["authenticated:bbbb:profiles"]
Array.isArray(bIds) && bIds.includes(E) ? ok("le super_admin voit le profil supprimé (093)") : ko(`super_admin B : ${JSON.stringify(bIds)}`)
reference["anon:-:profiles"].includes?.(E) ? ko("référence : anon voit le profil supprimé") : ok("référence 093 : anon ne voit pas le profil supprimé")
v = await verifyRows()
console.log(show(v))
v.every((r) => r.ok) ? ok("verify après 101 : tous les contrôles ok") : ko("verify après 101 : contrôle KO")
const p101 = await policies()
eq("après 101 : seule l'expression de profiles_hide_deleted_select change", p101.filter((p) => p.polname !== "profiles_hide_deleted_select"), policies093.filter((p) => p.polname !== "profiles_hide_deleted_select"))
const hp = p101.find((p) => p.polname === "profiles_hide_deleted_select")
eq("après 101 : policy RESTRICTIVE, SELECT, anon + authenticated", [hp.polpermissive, hp.polcmd, hp.roles], [false, "r", "{anon,authenticated}" ])

// Contrôle fonctionnel lecture seule en tant qu'anon (comme proposé dans le verify)
await db.exec("begin read only; set local role anon;")
try { await db.query("select count(*) from public.profiles"); ok("BEGIN READ ONLY + SET LOCAL ROLE anon : SELECT profiles réussit") } catch (e) { ko("anon read only : " + e.message) }
await db.exec("rollback")

// 3. Idempotence
await db.exec(UP)
eq("rejeu de 101 : policies inchangées", await policies(), p101)
eq("rejeu de 101 : visibilité inchangée", await visibleMatrix(), after)

// 4. Rollback
await db.exec(DOWN)
eq("rollback : policies de profiles restaurées à l'état 093", await policies(), policies093)
const rb = await ids("anon", null);
/permission denied for function is_super_admin/.test(rb) ? ok("rollback : anon SELECT profiles échoue de nouveau (état 093)") : ko(`rollback : ${JSON.stringify(rb)}`)
await db.exec("grant execute on function public.is_super_admin(uuid) to anon, authenticated")
eq("rollback : avec les droits du test 093, visibilité identique à la référence", await visibleMatrix(), reference)
await db.exec("revoke execute on function public.is_super_admin(uuid) from anon, authenticated")
await db.exec(DOWN)
eq("rejeu du rollback : policies inchangées", await policies(), policies093)

// 5. Réapplication après rollback
await db.exec(UP)
eq("réapplication après rollback : visibilité corrigée", await visibleMatrix(), after)
v = await verifyRows()
v.every((r) => r.ok) ? ok("verify après réapplication : ok") : ko("verify après réapplication : KO")

// 6. Garde-fous : 101 refuse de s'appliquer si la fonction 093 n'est pas exécutable par anon
await db.exec(DOWN)
await db.exec("revoke execute on function public.gwa_deleted_profile_visible_to_reader(uuid) from anon")
try { await db.exec(UP); ko("101 aurait dû refuser (helper non exécutable par anon)") } catch (e) { /101:/.test(e.message) ? ok("101 refuse si anon ne peut pas exécuter gwa_deleted_profile_visible_to_reader") : ko("refus inattendu : " + e.message) }
await db.exec("rollback").catch(() => {})
await db.exec("grant execute on function public.gwa_deleted_profile_visible_to_reader(uuid) to anon")

const h = (s) => createHash("sha256").update(s).digest("hex")
console.log("sha256 101 :", h(UP), "\nsha256 rollback :", h(DOWN), "\nsha256 verify :", h(VERIFY))
console.log(failures === 0 ? "TOUS LES TESTS 101 OK" : `${failures} ÉCHEC(S)`)
process.exitCode = failures === 0 ? 0 : 1
