-- Vérification 093 — LECTURE SEULE (catalogues uniquement, aucune donnée personnelle).
-- Attendus après application : chaque ligne a ok = true.
-- Attendus avant application (ou après rollback) : columns = 0, table = false,
-- functions = 0, trigger = false, policies = 0, flag = absent.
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
         AND p.proname IN ('gwa_profile_has_accounting', 'gwa_profile_accounting_retention_until', 'gwa_profile_deletion_blockers', 'gwa_soft_delete_profile', 'gwa_mark_deletion_executed', 'gwa_deletion_grace_days', 'gwa_accounting_retention_until',
                         'gwa_deletion_approval_valid_days', 'gwa_profile_purge_fk_blockers', 'gwa_revoke_user_sessions', 'gwa_restore_profile')
         AND has_function_privilege('service_role', p.oid, 'EXECUTE')
         AND NOT has_function_privilege('anon', p.oid, 'EXECUTE')
         AND NOT has_function_privilege('authenticated', p.oid, 'EXECUTE')),
       (SELECT count(*) = 11 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
         AND p.proname IN ('gwa_profile_has_accounting', 'gwa_profile_accounting_retention_until', 'gwa_profile_deletion_blockers', 'gwa_soft_delete_profile', 'gwa_mark_deletion_executed', 'gwa_deletion_grace_days', 'gwa_accounting_retention_until',
                         'gwa_deletion_approval_valid_days', 'gwa_profile_purge_fk_blockers', 'gwa_revoke_user_sessions', 'gwa_restore_profile')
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
SELECT 'holds_service_role',
       (SELECT string_agg(privilege_type, ',' ORDER BY privilege_type) FROM information_schema.role_table_grants
         WHERE table_schema = 'public' AND table_name = 'profile_deletion_holds' AND grantee = 'service_role'),
       (SELECT string_agg(privilege_type, ',' ORDER BY privilege_type) FROM information_schema.role_table_grants
         WHERE table_schema = 'public' AND table_name = 'profile_deletion_holds' AND grantee = 'service_role') = 'INSERT,SELECT,UPDATE'
UNION ALL
SELECT 'member_guard_function',
       coalesce((SELECT has_function_privilege('authenticated', p.oid, 'EXECUTE')::text || '/' || has_function_privilege('anon', p.oid, 'EXECUTE')::text
                   FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'gwa_current_member_blocked'), 'absent'),
       coalesce((SELECT has_function_privilege('authenticated', p.oid, 'EXECUTE') AND NOT has_function_privilege('anon', p.oid, 'EXECUTE') AND p.prosecdef
                   FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'gwa_current_member_blocked'), false)
UNION ALL
SELECT 'products_restrictive_policies',
       (SELECT count(*)::text FROM pg_policy WHERE polrelid = 'public.products'::regclass AND NOT polpermissive
          AND polname IN ('products_block_deleted_member_insert', 'products_block_deleted_member_update', 'products_block_deleted_member_delete')),
       (SELECT count(*) = 3 FROM pg_policy WHERE polrelid = 'public.products'::regclass AND NOT polpermissive
          AND polname IN ('products_block_deleted_member_insert', 'products_block_deleted_member_update', 'products_block_deleted_member_delete'))
UNION ALL
SELECT 'user_origin_self_constraint',
       (SELECT count(*)::text FROM pg_constraint WHERE conrelid = to_regclass('public.profile_deletion_requests') AND conname = 'profile_deletion_requests_user_origin_self'),
       (SELECT count(*) = 1 FROM pg_constraint WHERE conrelid = to_regclass('public.profile_deletion_requests') AND conname = 'profile_deletion_requests_user_origin_self')
UNION ALL
SELECT 'flag_profile_deletion_off',
       coalesce((SELECT is_active_public::text || '/' || is_active_beta::text FROM public.feature_flags WHERE name = 'profile_deletion'), 'absent'),
       coalesce((SELECT NOT is_active_public AND NOT is_active_beta FROM public.feature_flags WHERE name = 'profile_deletion'), false);
