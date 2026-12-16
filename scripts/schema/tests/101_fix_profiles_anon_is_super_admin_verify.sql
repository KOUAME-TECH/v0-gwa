-- 101 : vérification LECTURE SEULE (catalogue uniquement, aucun SET ROLE, aucune écriture).
-- À lancer avant et après application.
-- Avant : les lignes « avant » doivent afficher ok = true ; les lignes « après » affichent ok = false.
-- Après application : chaque ligne « après » doit afficher ok = true, et les lignes « avant » restent true.
-- L'absence d'erreur pour anon se contrôle par le catalogue : aucune policy SELECT applicable à anon sur
-- profiles n'appelle directement une fonction que anon ne peut pas exécuter (contrôle générique ci-dessous).
-- Contrôle fonctionnel complémentaire (lecture seule, session séparée) :
--   BEGIN READ ONLY; SET LOCAL ROLE anon; SELECT count(*) FROM public.profiles; ROLLBACK;
--   attendu après 101 : un nombre, sans erreur ; avant 101 : « permission denied for function is_super_admin ».

-- ===== Avant application (prérequis) =====
SELECT 'avant: policy profiles_hide_deleted_select présente sur profiles' AS check,
       EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.profiles'::regclass
               AND polname = 'profiles_hide_deleted_select') AS ok
UNION ALL
SELECT 'avant: gwa_deleted_profile_visible_to_reader(uuid) SECURITY DEFINER, search_path fixé, EXECUTE anon + authenticated',
       coalesce((SELECT p.prosecdef
         AND EXISTS (SELECT 1 FROM unnest(coalesce(p.proconfig, '{}')) c WHERE c LIKE 'search_path=%')
         AND has_function_privilege('anon', p.oid, 'EXECUTE')
         AND has_function_privilege('authenticated', p.oid, 'EXECUTE')
       FROM pg_proc p WHERE p.oid = to_regprocedure('public.gwa_deleted_profile_visible_to_reader(uuid)')), false)
UNION ALL
SELECT 'avant: anon et authenticated sans EXECUTE sur is_super_admin (état prod, 035)',
       NOT has_function_privilege('anon', 'public.is_super_admin(uuid)', 'EXECUTE')
       AND NOT has_function_privilege('authenticated', 'public.is_super_admin(uuid)', 'EXECUTE');

-- ===== Après application =====
SELECT 'après: profiles_hide_deleted_select utilise gwa_deleted_profile_visible_to_reader(id)' AS check,
       EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.profiles'::regclass
               AND polname = 'profiles_hide_deleted_select'
               AND pg_get_expr(polqual, polrelid) = 'gwa_deleted_profile_visible_to_reader(id)') AS ok
UNION ALL
SELECT 'après: profiles_hide_deleted_select reste RESTRICTIVE, FOR SELECT, TO anon, authenticated',
       EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.profiles'::regclass
               AND polname = 'profiles_hide_deleted_select'
               AND NOT polpermissive AND polcmd = 'r'
               AND (SELECT array_agg(r::regrole::text ORDER BY r::regrole::text) FROM unnest(polroles) r)
                   = ARRAY['anon', 'authenticated'])
UNION ALL
SELECT 'après: aucune policy SELECT applicable à anon sur profiles n''appelle is_super_admin directement',
       NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.profiles'::regclass
               AND polcmd IN ('r', '*')
               AND (0 = ANY (polroles) OR 'anon'::regrole::oid = ANY (polroles))
               AND (coalesce(pg_get_expr(polqual, polrelid), '') || ' ' || coalesce(pg_get_expr(polwithcheck, polrelid), ''))
                   LIKE '%is_super_admin(%')
UNION ALL
SELECT 'après: aucune policy (tout schéma) applicable à anon n''appelle directement une fonction public sans EXECUTE pour anon',
       NOT EXISTS (
         SELECT 1
         FROM pg_policy pol
         JOIN pg_proc p ON p.pronamespace = 'public'::regnamespace
         WHERE (0 = ANY (pol.polroles) OR 'anon'::regrole::oid = ANY (pol.polroles))
           AND NOT has_function_privilege('anon', p.oid, 'EXECUTE')
           AND position(p.proname || '(' IN
               regexp_replace(coalesce(pg_get_expr(pol.polqual, pol.polrelid), '') || ' '
                              || coalesce(pg_get_expr(pol.polwithcheck, pol.polrelid), ''), '\s+', '', 'g')) > 0)
UNION ALL
SELECT 'après: droits inchangés, anon et authenticated toujours sans EXECUTE sur is_super_admin',
       NOT has_function_privilege('anon', 'public.is_super_admin(uuid)', 'EXECUTE')
       AND NOT has_function_privilege('authenticated', 'public.is_super_admin(uuid)', 'EXECUTE')
UNION ALL
SELECT 'après: les 9 policies RESTRICTIVE « hide_deleted » de 093 toujours présentes',
       (SELECT count(*) = 9 FROM pg_policy WHERE NOT polpermissive AND polname IN (
          'profiles_hide_deleted_select', 'products_hide_deleted_seller_select', 'reviews_hide_deleted_profiles_select',
          'posts_hide_deleted_author_select', 'post_comments_hide_deleted_author_select', 'followers_hide_deleted_profiles_select',
          'cooperative_members_hide_deleted_select', 'rfq_requests_hide_deleted_buyer_select', 'profiles_block_blocked_member_delete'));

-- ===== Instantané : policies de public.profiles =====
SELECT polname, polpermissive, polcmd,
       (SELECT string_agg(r::regrole::text, ',' ORDER BY r::regrole::text) FROM unnest(polroles) r) AS roles,
       pg_get_expr(polqual, polrelid) AS using_expr
FROM pg_policy WHERE polrelid = 'public.profiles'::regclass
ORDER BY polname;
