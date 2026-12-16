-- 095 : vérification LECTURE SEULE (SELECT uniquement). À lancer avant et après application.
-- Révision du 16/12/2026 (suivi post-application) : le contrôle « service_role garde TRUNCATE » exclut les 9 tables créées par 093.
-- Sections « avant » et « après » : chaque ligne doit afficher ok = true.
-- Section « instantané » : liste des droits par relation, à comparer au relevé du 16/12/2026 (description de la PR).

-- ===== Avant application (préconditions) =====
-- TRUNCATE pour anon/authenticated attendu sur 59 relations ; REFERENCES ou TRIGGER sur 62.
-- SELECT 'avant: relations public avec TRUNCATE anon/authenticated' AS check, count(*) AS valeur, count(*) = 59 AS ok
-- FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
-- WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','f')
--   AND (has_table_privilege('anon', c.oid, 'TRUNCATE') OR has_table_privilege('authenticated', c.oid, 'TRUNCATE'))
-- UNION ALL
-- SELECT 'avant: défauts postgres/public accordent TRUNCATE à anon et authenticated',
--        count(*), count(*) = 2
-- FROM pg_default_acl d JOIN pg_namespace n ON n.oid = d.defaclnamespace CROSS JOIN aclexplode(d.defaclacl) a
-- WHERE d.defaclrole = 'postgres'::regrole AND n.nspname = 'public' AND d.defaclobjtype = 'r'
--   AND a.privilege_type = 'TRUNCATE' AND pg_get_userbyid(a.grantee) IN ('anon','authenticated');

-- ===== Après application =====
WITH rel AS (
  SELECT c.oid, c.relname, c.relkind
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','f')
),
roles AS (SELECT unnest(ARRAY['anon','authenticated']) AS r),
privs AS (SELECT unnest(ARRAY['TRUNCATE','REFERENCES','TRIGGER']) AS p)
SELECT 'après: aucun TRUNCATE/REFERENCES/TRIGGER anon/authenticated dans public' AS check,
       NOT EXISTS (SELECT 1 FROM rel, roles, privs WHERE has_table_privilege(roles.r, rel.oid, privs.p)) AS ok
UNION ALL
SELECT 'après: aucun TRUNCATE/REFERENCES/TRIGGER pour PUBLIC dans public',
       NOT EXISTS (
         SELECT 1 FROM rel JOIN pg_class c ON c.oid = rel.oid CROSS JOIN aclexplode(c.relacl) a
         WHERE a.grantee = 0 AND a.privilege_type IN ('TRUNCATE','REFERENCES','TRIGGER'))
UNION ALL
SELECT 'après: service_role garde TRUNCATE sur toutes les tables public (hors 9 tables 093, voir commentaire)',
       NOT EXISTS (SELECT 1 FROM rel WHERE rel.relkind IN ('r','p')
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
         AND NOT has_table_privilege('service_role', rel.oid, 'TRUNCATE'))
UNION ALL
SELECT 'après: platform_settings lisible par anon/authenticated comme avant (SELECT conservé)',
       has_table_privilege('anon', 'public.platform_settings', 'SELECT')
       AND has_table_privilege('authenticated', 'public.platform_settings', 'SELECT')
UNION ALL
SELECT 'après: anon/authenticated gardent SELECT sur profiles_self_pii',
       has_table_privilege('authenticated', 'public.profiles_self_pii', 'SELECT')
UNION ALL
SELECT 'après: défauts postgres/public sans TRUNCATE/REFERENCES/TRIGGER pour anon, authenticated, PUBLIC',
       NOT EXISTS (
         SELECT 1 FROM pg_default_acl d JOIN pg_namespace n ON n.oid = d.defaclnamespace CROSS JOIN aclexplode(d.defaclacl) a
         WHERE d.defaclrole = 'postgres'::regrole AND n.nspname = 'public' AND d.defaclobjtype = 'r'
           AND a.privilege_type IN ('TRUNCATE','REFERENCES','TRIGGER')
           AND (a.grantee = 0 OR pg_get_userbyid(a.grantee) IN ('anon','authenticated')))
UNION ALL
SELECT 'après: défauts postgres/public gardent SELECT/INSERT/UPDATE/DELETE pour anon et authenticated',
       (SELECT count(*) FROM pg_default_acl d JOIN pg_namespace n ON n.oid = d.defaclnamespace CROSS JOIN aclexplode(d.defaclacl) a
        WHERE d.defaclrole = 'postgres'::regrole AND n.nspname = 'public' AND d.defaclobjtype = 'r'
          AND a.privilege_type IN ('SELECT','INSERT','UPDATE','DELETE')
          AND pg_get_userbyid(a.grantee) IN ('anon','authenticated')) = 8
UNION ALL
SELECT 'info: défauts supabase_admin/public (non modifiables par postgres) — attendu : encore présents',
       true;

-- ===== Information : privilèges par défaut restants de supabase_admin dans public (limite connue) =====
SELECT pg_get_userbyid(a.grantee) AS grantee, string_agg(a.privilege_type, ', ' ORDER BY a.privilege_type) AS default_privileges
FROM pg_default_acl d JOIN pg_namespace n ON n.oid = d.defaclnamespace CROSS JOIN aclexplode(d.defaclacl) a
WHERE pg_get_userbyid(d.defaclrole) = 'supabase_admin' AND n.nspname = 'public' AND d.defaclobjtype = 'r'
  AND pg_get_userbyid(a.grantee) IN ('anon','authenticated')
GROUP BY 1;

-- ===== Instantané : droits anon / authenticated par relation de public =====
SELECT c.relname, c.relkind,
       concat_ws(',',
         CASE WHEN has_table_privilege('anon', c.oid, 'TRUNCATE') THEN 'anon:TRUNCATE' END,
         CASE WHEN has_table_privilege('anon', c.oid, 'REFERENCES') THEN 'anon:REFERENCES' END,
         CASE WHEN has_table_privilege('anon', c.oid, 'TRIGGER') THEN 'anon:TRIGGER' END,
         CASE WHEN has_table_privilege('authenticated', c.oid, 'TRUNCATE') THEN 'authenticated:TRUNCATE' END,
         CASE WHEN has_table_privilege('authenticated', c.oid, 'REFERENCES') THEN 'authenticated:REFERENCES' END,
         CASE WHEN has_table_privilege('authenticated', c.oid, 'TRIGGER') THEN 'authenticated:TRIGGER' END) AS droits_sensibles,
       array_to_string(c.relacl, ' ') AS acl
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','f')
ORDER BY c.relname;
