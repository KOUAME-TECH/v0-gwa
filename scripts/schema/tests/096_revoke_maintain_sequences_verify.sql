-- 096 : vérification LECTURE SEULE (SELECT uniquement). À lancer avant et après application.
-- Compatible PG < 17 : MAINTAIN est lu dans les ACL (aclexplode), sans appeler has_table_privilege(..., 'MAINTAIN').
-- « effectif » = droit direct, ou droit donné à PUBLIC, ou détenu par le propriétaire.
-- Après application : chaque ligne « après » doit afficher ok = true.
-- Révision du 16/12/2026 (suivi post-application) : le contrôle « service_role garde MAINTAIN » exclut les 9 tables créées par 093.

-- ===== Avant application (préconditions, état prod du 16/12/2026) =====
-- attendu : maintain_avant = 65 relations, seq_select_update_avant = 2 séquences.
-- SELECT
--   (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
--     WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','f')
--       AND EXISTS (SELECT 1 FROM aclexplode(c.relacl) a
--                   WHERE a.privilege_type = 'MAINTAIN' AND pg_get_userbyid(a.grantee) IN ('anon','authenticated'))) AS maintain_avant,
--   (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
--     WHERE n.nspname = 'public' AND c.relkind = 'S'
--       AND CASE WHEN c.relkind = 'S' THEN (has_sequence_privilege('anon', c.oid, 'SELECT') OR has_sequence_privilege('anon', c.oid, 'UPDATE')
--            OR has_sequence_privilege('authenticated', c.oid, 'SELECT') OR has_sequence_privilege('authenticated', c.oid, 'UPDATE')) END) AS seq_select_update_avant;

-- ===== Après application =====
WITH rel AS (
  SELECT c.oid, c.relname, c.relkind, c.relowner, c.relacl
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
)
SELECT 'après: aucun MAINTAIN direct ou via PUBLIC pour anon/authenticated dans public (PG 17+)' AS check,
       NOT EXISTS (
         SELECT 1 FROM rel CROSS JOIN aclexplode(rel.relacl) a
         WHERE rel.relkind IN ('r','p','v','m','f')
           AND a.privilege_type = 'MAINTAIN'
           AND (a.grantee = 0 OR pg_get_userbyid(a.grantee) IN ('anon','authenticated'))) AS ok
UNION ALL
SELECT 'après: service_role garde MAINTAIN sur toutes les tables public (hors 9 tables 093, voir commentaire)',
       NOT EXISTS (
         SELECT 1 FROM rel
         WHERE rel.relkind IN ('r','p','m')
           -- Suivi du 16/12/2026 : après 093, service_role n'a volontairement ni TRUNCATE ni MAINTAIN
           -- sur les 9 tables de la suppression de profils (093 fait REVOKE ALL … FROM service_role puis
           -- ne rend que SELECT / INSERT / UPDATE, pour protéger le journal). Ces 9 tables sont exclues
           -- de CE contrôle uniquement ; les contrôles anon / authenticated ci-dessus portent toujours sur elles.
           --   profile_deletion_events, profile_deletion_holds, profile_deletion_markers,
           --   profile_deletion_requests, profile_deletion_settings, profile_identity_blocklist,
           --   profile_identity_reviews, profile_purge_pseudonyms, profile_storage_erasure_queue
           AND rel.relname NOT IN (
           'profile_deletion_events', 'profile_deletion_holds', 'profile_deletion_markers',
           'profile_deletion_requests', 'profile_deletion_settings', 'profile_identity_blocklist',
           'profile_identity_reviews', 'profile_purge_pseudonyms', 'profile_storage_erasure_queue')
           AND NOT (rel.relowner = 'service_role'::regrole
                    OR EXISTS (SELECT 1 FROM aclexplode(rel.relacl) a
                               WHERE a.privilege_type = 'MAINTAIN'
                                 AND (a.grantee = 0 OR pg_get_userbyid(a.grantee) = 'service_role'))))
UNION ALL
SELECT 'après: anon/authenticated sans SELECT ni UPDATE sur les séquences de public',
       NOT EXISTS (
         SELECT 1 FROM rel CROSS JOIN (VALUES ('anon'), ('authenticated')) x(r) CROSS JOIN (VALUES ('SELECT'), ('UPDATE')) p(p)
         WHERE rel.relkind = 'S' AND CASE WHEN rel.relkind = 'S' THEN has_sequence_privilege(x.r, rel.oid, p.p) END)
UNION ALL
SELECT 'après: anon/authenticated gardent USAGE sur les 2 séquences de public',
       (SELECT count(*) FROM rel WHERE rel.relkind = 'S') = 2
       AND NOT EXISTS (
         SELECT 1 FROM rel CROSS JOIN (VALUES ('anon'), ('authenticated')) x(r)
         WHERE rel.relkind = 'S' AND CASE WHEN rel.relkind = 'S' THEN NOT has_sequence_privilege(x.r, rel.oid, 'USAGE') END)
UNION ALL
SELECT 'après: service_role garde SELECT, UPDATE, USAGE sur les séquences de public',
       NOT EXISTS (
         SELECT 1 FROM rel CROSS JOIN (VALUES ('SELECT'), ('UPDATE'), ('USAGE')) p(p)
         WHERE rel.relkind = 'S' AND CASE WHEN rel.relkind = 'S' THEN NOT has_sequence_privilege('service_role', rel.oid, p.p) END)
UNION ALL
SELECT 'après: défauts tables postgres/public sans MAINTAIN pour anon, authenticated, PUBLIC',
       NOT EXISTS (
         SELECT 1 FROM pg_default_acl d JOIN pg_namespace n ON n.oid = d.defaclnamespace CROSS JOIN aclexplode(d.defaclacl) a
         WHERE d.defaclrole = 'postgres'::regrole AND n.nspname = 'public' AND d.defaclobjtype = 'r'
           AND a.privilege_type = 'MAINTAIN'
           AND (a.grantee = 0 OR pg_get_userbyid(a.grantee) IN ('anon','authenticated')))
UNION ALL
SELECT 'après: par défaut, anon/authenticated peuvent utiliser les futures séquences (USAGE accordé ou PUBLIC)',
       EXISTS (
         SELECT 1 FROM pg_default_acl d JOIN pg_namespace n ON n.oid = d.defaclnamespace CROSS JOIN aclexplode(d.defaclacl) a
         WHERE d.defaclrole = 'postgres'::regrole AND n.nspname = 'public' AND d.defaclobjtype = 'S'
           AND a.privilege_type = 'USAGE' AND pg_get_userbyid(a.grantee) = 'anon')
       AND EXISTS (
         SELECT 1 FROM pg_default_acl d JOIN pg_namespace n ON n.oid = d.defaclnamespace CROSS JOIN aclexplode(d.defaclacl) a
         WHERE d.defaclrole = 'postgres'::regrole AND n.nspname = 'public' AND d.defaclobjtype = 'S'
           AND a.privilege_type = 'USAGE' AND pg_get_userbyid(a.grantee) = 'authenticated')
UNION ALL
SELECT 'après: défauts séquences postgres/public sans SELECT/UPDATE pour anon, authenticated, PUBLIC',
       NOT EXISTS (
         SELECT 1 FROM pg_default_acl d JOIN pg_namespace n ON n.oid = d.defaclnamespace CROSS JOIN aclexplode(d.defaclacl) a
         WHERE d.defaclrole = 'postgres'::regrole AND n.nspname = 'public' AND d.defaclobjtype = 'S'
           AND a.privilege_type IN ('SELECT','UPDATE')
           AND (a.grantee = 0 OR pg_get_userbyid(a.grantee) IN ('anon','authenticated')));

-- ===== Information : privilèges par défaut de supabase_admin dans public (non modifiables par postgres) =====
SELECT d.defaclobjtype AS type_objet, pg_get_userbyid(a.grantee) AS grantee,
       string_agg(a.privilege_type, ', ' ORDER BY a.privilege_type) AS default_privileges
FROM pg_default_acl d JOIN pg_namespace n ON n.oid = d.defaclnamespace CROSS JOIN aclexplode(d.defaclacl) a
WHERE pg_get_userbyid(d.defaclrole) = 'supabase_admin' AND n.nspname = 'public' AND d.defaclobjtype IN ('r', 'S')
  AND pg_get_userbyid(a.grantee) IN ('anon', 'authenticated')
GROUP BY 1, 2 ORDER BY 1, 2;

-- ===== Instantané : MAINTAIN par relation et droits par séquence de public =====
SELECT c.relname, c.relkind,
       concat_ws(',',
         CASE WHEN EXISTS (SELECT 1 FROM aclexplode(c.relacl) a WHERE a.privilege_type = 'MAINTAIN' AND pg_get_userbyid(a.grantee) = 'anon') THEN 'anon:MAINTAIN' END,
         CASE WHEN EXISTS (SELECT 1 FROM aclexplode(c.relacl) a WHERE a.privilege_type = 'MAINTAIN' AND pg_get_userbyid(a.grantee) = 'authenticated') THEN 'authenticated:MAINTAIN' END) AS maintain,
       array_to_string(c.relacl, ' ') AS acl
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','f','S')
ORDER BY c.relkind, c.relname;
