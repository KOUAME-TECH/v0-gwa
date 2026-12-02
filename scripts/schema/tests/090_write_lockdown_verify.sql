-- 090 — Vérification en LECTURE SEULE (SELECT uniquement, catalogues) : à lancer avant puis après 090 (et après rollback).
-- Aucune donnée applicative n'est lue.
--
-- Attendu pour (anon, authenticated) sur chacune des 3 tables :
--                      AVANT 090 (prod 02/12/2026)                        APRÈS 090                    APRÈS rollback
--   admin_roles        SELECT INSERT UPDATE DELETE TRUNCATE = t           SELECT = t, reste = f        identique à AVANT
--   audit_logs         SELECT TRUNCATE = t ; INSERT UPDATE DELETE = f     SELECT = t, reste = f        identique à AVANT
--   factoring_requests SELECT UPDATE DELETE TRUNCATE = t ; INSERT = f     SELECT = t, reste = f        identique à AVANT
-- service_role : SELECT INSERT UPDATE DELETE TRUNCATE = t (avant ET après).

-- 1. Matrice des privilèges effectifs (table ; colonne aussi pour SELECT/INSERT/UPDATE) — 3 tables × 3 rôles × 5 privilèges
SELECT t.t AS table_name, r.r AS role, p.p AS privilege,
       CASE WHEN p.p IN ('SELECT', 'INSERT', 'UPDATE') THEN has_any_column_privilege(r.r, ('public.' || t.t)::regclass, p.p)
            ELSE has_table_privilege(r.r, ('public.' || t.t)::regclass, p.p) END AS effective
FROM (VALUES ('admin_roles'), ('audit_logs'), ('factoring_requests')) t(t)
CROSS JOIN (VALUES ('anon'), ('authenticated'), ('service_role')) r(r)
CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE')) p(p)
ORDER BY 1, 2, 3;

-- 2. Verdict : nombre d'écritures encore ouvertes à anon/authenticated  — attendu APRÈS : 0 ; AVANT : 4 + 1 + 3 = 8 × 2 rôles = 16
SELECT count(*) AS writes_open_to_anon_authenticated
FROM (VALUES ('admin_roles'), ('audit_logs'), ('factoring_requests')) t(t)
CROSS JOIN (VALUES ('anon'), ('authenticated')) r(r)
CROSS JOIN (VALUES ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE')) p(p)
WHERE CASE WHEN p.p IN ('INSERT', 'UPDATE') THEN has_any_column_privilege(r.r, ('public.' || t.t)::regclass, p.p)
           ELSE has_table_privilege(r.r, ('public.' || t.t)::regclass, p.p) END;

-- 3. service_role garde l'écriture — attendu : 15 (3 tables × 5 privilèges), avant et après
SELECT count(*) AS service_role_privileges_kept
FROM (VALUES ('admin_roles'), ('audit_logs'), ('factoring_requests')) t(t)
CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE')) p(p)
WHERE has_table_privilege('service_role', ('public.' || t.t)::regclass, p.p);

-- 4. Aucun droit pour PUBLIC (grantee 0), ni au niveau colonne — attendu : 0 ligne avant et après
SELECT c.relname, a.privilege_type
FROM pg_class c, LATERAL aclexplode(c.relacl) a
WHERE c.oid IN ('public.admin_roles'::regclass, 'public.audit_logs'::regclass, 'public.factoring_requests'::regclass) AND a.grantee = 0
UNION ALL
SELECT c.relname, 'column ' || att.attname
FROM pg_attribute att JOIN pg_class c ON c.oid = att.attrelid
WHERE c.oid IN ('public.admin_roles'::regclass, 'public.audit_logs'::regclass, 'public.factoring_requests'::regclass)
  AND att.attnum > 0 AND NOT att.attisdropped AND att.attacl IS NOT NULL;

-- 5. ACL brute (comparaison avant/après/rollback) — après rollback : identique mot pour mot à l'avant
--    Avant : admin_roles {postgres=arwdDxtm,anon=arwdDxtm,authenticated=arwdDxtm,service_role=arwdDxtm}
--            audit_logs  {…,anon=rDxtm,authenticated=rDxtm,…}   factoring_requests {…,anon=rwdDxtm,authenticated=rwdDxtm,…}
--    Après 090 : anon/authenticated = r + x + t + m seulement (admin_roles : rxtm ; audit_logs : rxtm ; factoring_requests : rxtm)
SELECT relname, relrowsecurity AS rls, pg_get_userbyid(relowner) AS owner, relacl::text AS acl
FROM pg_class WHERE oid IN ('public.admin_roles'::regclass, 'public.audit_logs'::regclass, 'public.factoring_requests'::regclass) ORDER BY 1;

-- 6. RLS inchangé : policies attendues (inchangées avant/après)
--    admin_roles_select_own (SELECT, authenticated) ; "Admins can read audit logs" (SELECT, authenticated) ;
--    factoring_select_own (SELECT) ; factoring_insert_own (INSERT, inerte : INSERT non accordé)
SELECT tablename, policyname, cmd, roles::text FROM pg_policies
WHERE schemaname = 'public' AND tablename IN ('admin_roles', 'audit_logs', 'factoring_requests') ORDER BY 1, 2;

-- 7. Fonctions qui écrivent dans ces tables : SECURITY DEFINER, propriétaire avec droits conservés, EXECUTE fermé à anon/authenticated/PUBLIC.
--    Attendu (avant et après) : promote_to_admin(text,text) | prosecdef=t | owner=postgres | owner_can_write=t | executable_by_clients=f
SELECT p.oid::regprocedure::text AS fn, p.prosecdef, pg_get_userbyid(p.proowner) AS owner, p.proconfig::text AS search_path_cfg,
       (has_table_privilege(pg_get_userbyid(p.proowner), 'public.admin_roles', 'INSERT')
        AND has_table_privilege(pg_get_userbyid(p.proowner), 'public.admin_roles', 'UPDATE')) AS owner_can_write,
       (has_function_privilege('anon', p.oid, 'EXECUTE') OR has_function_privilege('authenticated', p.oid, 'EXECUTE')) AS executable_by_clients
FROM pg_proc p
WHERE p.pronamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
  AND p.prokind IN ('f', 'p')
  AND p.prosrc ~* '(insert\s+into|update|delete\s+from|truncate)\s+(only\s+)?(public\.)?"?(admin_roles|audit_logs|factoring_requests)'
ORDER BY 1;

-- 8. Triggers applicatifs (hors contraintes FK) : attendu avant et après : 1 ligne (factoring_requests / trg_protect_factoring_insert)
SELECT c.relname, t.tgname, t.tgfoid::regproc::text AS fn
FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
WHERE c.oid IN ('public.admin_roles'::regclass, 'public.audit_logs'::regclass, 'public.factoring_requests'::regclass) AND NOT t.tgisinternal AND t.tgname !~ '^RI_ConstraintTrigger';
