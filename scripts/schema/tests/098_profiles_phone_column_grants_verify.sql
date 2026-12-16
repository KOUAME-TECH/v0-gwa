-- 098 : vérification LECTURE SEULE (SELECT uniquement). À lancer avant et après application.
-- Avant : les lignes « avant » décrivent l'état prod du 16/12/2026 (ok = true attendu avant application).
-- Après application : chaque ligne « après » doit afficher ok = true.

-- ===== Avant application (état attendu) =====
SELECT 'avant: authenticated a INSERT et UPDATE de table sur profiles' AS check,
       has_table_privilege('authenticated', 'public.profiles', 'INSERT')
       AND has_table_privilege('authenticated', 'public.profiles', 'UPDATE') AS ok
UNION ALL
SELECT 'avant: anon/authenticated ont INSERT, UPDATE, DELETE sur profiles_self_pii',
       NOT EXISTS (
         SELECT 1 FROM (VALUES ('anon'), ('authenticated')) r(r)
         CROSS JOIN (VALUES ('INSERT'), ('UPDATE'), ('DELETE')) p(p)
         WHERE NOT has_table_privilege(r.r, 'public.profiles_self_pii'::regclass, p.p));

-- ===== Après application =====
SELECT 'après: authenticated sans INSERT ni UPDATE sur phone, phone_verified, phone_linked_at' AS check,
       NOT EXISTS (
         SELECT 1 FROM pg_attribute a CROSS JOIN (VALUES ('INSERT'), ('UPDATE')) p(p)
         WHERE a.attrelid = 'public.profiles'::regclass AND a.attnum > 0 AND NOT a.attisdropped
           AND a.attname IN ('phone', 'phone_verified', 'phone_linked_at')
           AND has_column_privilege('authenticated', a.attrelid, a.attnum, p.p)) AS ok
UNION ALL
SELECT 'après: authenticated garde INSERT et UPDATE sur toutes les autres colonnes de profiles',
       NOT EXISTS (
         SELECT 1 FROM pg_attribute a CROSS JOIN (VALUES ('INSERT'), ('UPDATE')) p(p)
         WHERE a.attrelid = 'public.profiles'::regclass AND a.attnum > 0 AND NOT a.attisdropped
           AND a.attname NOT IN ('phone', 'phone_verified', 'phone_linked_at')
           AND NOT has_column_privilege('authenticated', a.attrelid, a.attnum, p.p))
UNION ALL
SELECT 'après: authenticated garde DELETE sur profiles (hors périmètre de 098)',
       has_table_privilege('authenticated', 'public.profiles', 'DELETE')
UNION ALL
SELECT 'après: anon sans INSERT, UPDATE, DELETE sur profiles',
       NOT has_table_privilege('anon', 'public.profiles', 'INSERT')
       AND NOT has_table_privilege('anon', 'public.profiles', 'UPDATE')
       AND NOT has_table_privilege('anon', 'public.profiles', 'DELETE')
UNION ALL
SELECT 'après: anon/authenticated sans INSERT, UPDATE, DELETE sur profiles_self_pii',
       NOT EXISTS (
         SELECT 1 FROM (VALUES ('anon'), ('authenticated')) r(r)
         CROSS JOIN (VALUES ('INSERT'), ('UPDATE'), ('DELETE')) p(p)
         WHERE has_table_privilege(r.r, 'public.profiles_self_pii'::regclass, p.p))
UNION ALL
SELECT 'après: anon/authenticated gardent SELECT sur profiles_self_pii',
       has_table_privilege('authenticated', 'public.profiles_self_pii', 'SELECT')
UNION ALL
SELECT 'après: service_role garde INSERT, UPDATE, DELETE sur profiles',
       has_table_privilege('service_role', 'public.profiles', 'INSERT')
       AND has_table_privilege('service_role', 'public.profiles', 'UPDATE')
       AND has_table_privilege('service_role', 'public.profiles', 'DELETE')
UNION ALL
SELECT 'après: trigger trg_0_protect_profile_privileged (086) toujours présent et actif',
       EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.profiles'::regclass
               AND t.tgname = 'trg_0_protect_profile_privileged' AND t.tgenabled <> 'D');

-- ===== Instantané : droits de table et de colonne de profiles et profiles_self_pii =====
SELECT c.relname, c.relkind, array_to_string(c.relacl, ' ') AS acl_table,
       (SELECT string_agg(a.attname || '=' || a.attacl::text, ' ' ORDER BY a.attnum)
          FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped AND a.attacl IS NOT NULL) AS acl_colonnes
FROM pg_class c
WHERE c.oid IN ('public.profiles'::regclass, 'public.profiles_self_pii'::regclass)
ORDER BY c.relname;
