-- Vérification 093 — LECTURE SEULE (catalogues uniquement, aucune donnée personnelle).
-- Attendus après application : chaque ligne a ok = true.
-- Attendus avant application (ou après rollback) : columns = 0, table = false,
-- functions = 0, trigger = false, flag = absent.
SELECT 'columns' AS check, count(*)::text AS value, (count(*) = 4) AS ok
  FROM information_schema.columns
 WHERE table_schema = 'public' AND table_name = 'profiles'
   AND column_name IN ('deleted_at', 'deleted_by', 'deletion_reason', 'moderation_flag')
UNION ALL
SELECT 'requests_table_rls', coalesce((SELECT relrowsecurity::text FROM pg_class WHERE oid = to_regclass('public.profile_deletion_requests')), 'absent'),
       coalesce((SELECT relrowsecurity FROM pg_class WHERE oid = to_regclass('public.profile_deletion_requests')), false)
UNION ALL
SELECT 'requests_member_privileges',
       (SELECT count(*)::text FROM information_schema.role_table_grants
         WHERE table_schema = 'public' AND table_name = 'profile_deletion_requests'
           AND grantee IN ('PUBLIC', 'anon', 'authenticated')),
       (SELECT count(*) = 0 FROM information_schema.role_table_grants
         WHERE table_schema = 'public' AND table_name = 'profile_deletion_requests'
           AND grantee IN ('PUBLIC', 'anon', 'authenticated'))
UNION ALL
SELECT 'requests_service_role',
       (SELECT string_agg(privilege_type, ',' ORDER BY privilege_type) FROM information_schema.role_table_grants
         WHERE table_schema = 'public' AND table_name = 'profile_deletion_requests' AND grantee = 'service_role'),
       (SELECT string_agg(privilege_type, ',' ORDER BY privilege_type) FROM information_schema.role_table_grants
         WHERE table_schema = 'public' AND table_name = 'profile_deletion_requests' AND grantee = 'service_role') = 'INSERT,SELECT,UPDATE'
UNION ALL
SELECT 'functions_service_role_only',
       (SELECT count(*)::text FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
         AND p.proname IN ('gwa_profile_has_accounting', 'gwa_profile_accounting_retention_until', 'gwa_profile_deletion_blockers', 'gwa_soft_delete_profile', 'gwa_mark_deletion_executed', 'gwa_deletion_grace_days', 'gwa_accounting_retention_until')
         AND has_function_privilege('service_role', p.oid, 'EXECUTE')
         AND NOT has_function_privilege('anon', p.oid, 'EXECUTE')
         AND NOT has_function_privilege('authenticated', p.oid, 'EXECUTE')),
       (SELECT count(*) = 7 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
         AND p.proname IN ('gwa_profile_has_accounting', 'gwa_profile_accounting_retention_until', 'gwa_profile_deletion_blockers', 'gwa_soft_delete_profile', 'gwa_mark_deletion_executed', 'gwa_deletion_grace_days', 'gwa_accounting_retention_until')
         AND has_function_privilege('service_role', p.oid, 'EXECUTE')
         AND NOT has_function_privilege('anon', p.oid, 'EXECUTE')
         AND NOT has_function_privilege('authenticated', p.oid, 'EXECUTE'))
UNION ALL
SELECT 'holds_table_rls_no_member_privileges',
       coalesce((SELECT relrowsecurity::text FROM pg_class WHERE oid = to_regclass('public.profile_deletion_holds')), 'absent'),
       coalesce((SELECT relrowsecurity FROM pg_class WHERE oid = to_regclass('public.profile_deletion_holds')), false)
       AND (SELECT count(*) = 0 FROM information_schema.role_table_grants
             WHERE table_schema = 'public' AND table_name = 'profile_deletion_holds'
               AND grantee IN ('PUBLIC', 'anon', 'authenticated'))
UNION ALL
SELECT 'protect_trigger',
       (SELECT count(*)::text FROM pg_trigger WHERE tgrelid = 'public.profiles'::regclass AND tgname = 'trg_1_protect_profile_deletion' AND NOT tgisinternal),
       (SELECT count(*) = 1 FROM pg_trigger WHERE tgrelid = 'public.profiles'::regclass AND tgname = 'trg_1_protect_profile_deletion' AND NOT tgisinternal)
UNION ALL
SELECT 'member_select_on_new_columns',
       (SELECT count(*)::text FROM information_schema.column_privileges
         WHERE table_schema = 'public' AND table_name = 'profiles' AND privilege_type = 'SELECT'
           AND grantee IN ('anon', 'authenticated')
           AND column_name IN ('deleted_at', 'deleted_by', 'deletion_reason', 'moderation_flag')),
       (SELECT count(*) = 0 FROM information_schema.column_privileges
         WHERE table_schema = 'public' AND table_name = 'profiles' AND privilege_type = 'SELECT'
           AND grantee IN ('anon', 'authenticated')
           AND column_name IN ('deleted_at', 'deleted_by', 'deletion_reason', 'moderation_flag'))
UNION ALL
SELECT 'flag_profile_deletion_off',
       coalesce((SELECT is_active_public::text || '/' || is_active_beta::text FROM public.feature_flags WHERE name = 'profile_deletion'), 'absent'),
       coalesce((SELECT NOT is_active_public AND NOT is_active_beta FROM public.feature_flags WHERE name = 'profile_deletion'), false);
