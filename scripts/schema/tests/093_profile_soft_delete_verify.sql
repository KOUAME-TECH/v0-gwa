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
-- 16/12 : lectures publiques (policies RESTRICTIVE masquant les profils supprimés)
SELECT 'hide_deleted_restrictive_policies',
       (SELECT count(*)::text FROM pg_policy WHERE NOT polpermissive AND polname IN (
          'profiles_hide_deleted_select', 'products_hide_deleted_seller_select', 'reviews_hide_deleted_profiles_select',
          'posts_hide_deleted_author_select', 'post_comments_hide_deleted_author_select', 'followers_hide_deleted_profiles_select',
          'cooperative_members_hide_deleted_select', 'rfq_requests_hide_deleted_buyer_select', 'profiles_block_blocked_member_delete')),
       (SELECT count(*) = 9 FROM pg_policy WHERE NOT polpermissive AND polname IN (
          'profiles_hide_deleted_select', 'products_hide_deleted_seller_select', 'reviews_hide_deleted_profiles_select',
          'posts_hide_deleted_author_select', 'post_comments_hide_deleted_author_select', 'followers_hide_deleted_profiles_select',
          'cooperative_members_hide_deleted_select', 'rfq_requests_hide_deleted_buyer_select', 'profiles_block_blocked_member_delete'))
UNION ALL
-- 16/12 : garde d'écriture générique (une policy INSERT au moins par table couverte, hors profiles)
SELECT 'generic_write_guard_tables',
       (SELECT count(DISTINCT polrelid)::text FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid WHERE polname = 'gwa_block_blocked_member_insert' AND c.relnamespace = 'public'::regnamespace),
       (SELECT count(DISTINCT c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND c.relrowsecurity AND c.relname <> 'profiles'
           AND (has_table_privilege('authenticated', c.oid, 'INSERT') OR has_table_privilege('authenticated', c.oid, 'UPDATE')
                OR has_table_privilege('authenticated', c.oid, 'DELETE'))) > 0
       AND (SELECT count(DISTINCT polrelid) FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid WHERE polname = 'gwa_block_blocked_member_insert' AND c.relnamespace = 'public'::regnamespace)
         = (SELECT count(DISTINCT c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND c.relrowsecurity AND c.relname <> 'profiles'
               AND (has_table_privilege('authenticated', c.oid, 'INSERT') OR has_table_privilege('authenticated', c.oid, 'UPDATE')
                    OR has_table_privilege('authenticated', c.oid, 'DELETE')))
UNION ALL
-- 16/12 : empreintes, revue humaine, paramètres, journal des approbations, pseudonymes
SELECT 'blocklist_tables_rls_no_member_privileges',
       (SELECT count(*)::text FROM pg_class WHERE oid IN (to_regclass('public.profile_identity_blocklist'), to_regclass('public.profile_identity_reviews'),
                                                        to_regclass('public.profile_deletion_settings'), to_regclass('public.profile_deletion_events'),
                                                        to_regclass('public.profile_purge_pseudonyms')) AND relrowsecurity),
       (SELECT count(*) = 5 FROM pg_class WHERE oid IN (to_regclass('public.profile_identity_blocklist'), to_regclass('public.profile_identity_reviews'),
                                                      to_regclass('public.profile_deletion_settings'), to_regclass('public.profile_deletion_events'),
                                                      to_regclass('public.profile_purge_pseudonyms')) AND relrowsecurity)
       AND (SELECT count(*) = 0 FROM information_schema.role_table_grants
             WHERE table_schema = 'public'
               AND table_name IN ('profile_identity_blocklist', 'profile_identity_reviews', 'profile_deletion_settings', 'profile_deletion_events', 'profile_purge_pseudonyms')
               AND grantee IN ('PUBLIC', 'anon', 'authenticated'))
UNION ALL
SELECT 'blocklist_pepper_present',
       CASE WHEN to_regclass('vault.secrets') IS NULL THEN 'vault absent'
            ELSE (SELECT count(*)::text FROM vault.secrets WHERE name = 'gwa_profile_blocklist_pepper') END,
       CASE WHEN to_regclass('vault.secrets') IS NULL THEN false
            ELSE (SELECT count(*) = 1 FROM vault.secrets WHERE name = 'gwa_profile_blocklist_pepper') END
UNION ALL
SELECT 'fingerprint_function_no_client_execute',
       coalesce((SELECT (has_function_privilege('anon', p.oid, 'EXECUTE') OR has_function_privilege('authenticated', p.oid, 'EXECUTE')
                         OR has_function_privilege('service_role', p.oid, 'EXECUTE'))::text
                   FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'gwa_identity_fingerprint'), 'absent'),
       coalesce((SELECT NOT (has_function_privilege('anon', p.oid, 'EXECUTE') OR has_function_privilege('authenticated', p.oid, 'EXECUTE')
                             OR has_function_privilege('service_role', p.oid, 'EXECUTE'))
                   FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'gwa_identity_fingerprint'), false)
UNION ALL
SELECT 'blocklist_triggers',
       (SELECT count(*)::text FROM pg_trigger WHERE tgrelid = 'public.profiles'::regclass AND NOT tgisinternal
          AND tgname IN ('trg_2_blocklist_on_soft_delete', 'trg_2_blocklist_on_suspension', 'trg_2_blocklist_on_profile_delete', 'trg_3_blocklist_check_profile')),
       (SELECT count(*) = 4 FROM pg_trigger WHERE tgrelid = 'public.profiles'::regclass AND NOT tgisinternal
          AND tgname IN ('trg_2_blocklist_on_soft_delete', 'trg_2_blocklist_on_suspension', 'trg_2_blocklist_on_profile_delete', 'trg_3_blocklist_check_profile'))
UNION ALL
SELECT 'approval_and_trace_columns',
       (SELECT count(*)::text FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'profile_deletion_requests'
          AND column_name IN ('approval_valid_until', 'approval_round', 'escalated_at', 'alert_code', 'request_channel', 'request_received_at', 'identity_check_ref')),
       (SELECT count(*) = 7 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'profile_deletion_requests'
          AND column_name IN ('approval_valid_until', 'approval_round', 'escalated_at', 'alert_code', 'request_channel', 'request_received_at', 'identity_check_ref'))
UNION ALL
SELECT 'user_request_traced_constraint',
       (SELECT count(*)::text FROM pg_constraint WHERE conrelid = to_regclass('public.profile_deletion_requests') AND conname = 'profile_deletion_requests_user_request_traced'),
       (SELECT count(*) = 1 FROM pg_constraint WHERE conrelid = to_regclass('public.profile_deletion_requests') AND conname = 'profile_deletion_requests_user_request_traced')
UNION ALL
SELECT 'approval_trigger',
       (SELECT count(*)::text FROM pg_trigger WHERE tgrelid = to_regclass('public.profile_deletion_requests') AND tgname = 'trg_approval_valid_until' AND NOT tgisinternal),
       (SELECT count(*) = 1 FROM pg_trigger WHERE tgrelid = to_regclass('public.profile_deletion_requests') AND tgname = 'trg_approval_valid_until' AND NOT tgisinternal)
UNION ALL
SELECT 'purge_pseudonymize_triggers',
       (SELECT count(*)::text FROM pg_trigger WHERE tgrelid = 'auth.users'::regclass AND NOT tgisinternal
          AND tgname IN ('trg_pseudonymize_audit_before_purge', 'trg_0_subscription_requests_before_purge')),
       (SELECT count(*) = 2 FROM pg_trigger WHERE tgrelid = 'auth.users'::regclass AND NOT tgisinternal
          AND tgname IN ('trg_pseudonymize_audit_before_purge', 'trg_0_subscription_requests_before_purge'))
UNION ALL
SELECT 'audit_author_fks_removed_for_pseudonym',
       (SELECT count(*)::text FROM pg_constraint WHERE conname IN ('audit_logs_user_id_fkey', 'order_audit_log_performed_by_fkey')),
       (SELECT count(*) = 0 FROM pg_constraint WHERE conname IN ('audit_logs_user_id_fkey', 'order_audit_log_performed_by_fkey'))
UNION ALL
SELECT 'subscription_requests_fk_restrict',
       coalesce((SELECT confdeltype::text FROM pg_constraint WHERE conname = 'subscription_requests_user_id_fkey' AND conrelid = to_regclass('public.subscription_requests')), 'absent'),
       coalesce((SELECT confdeltype = 'r' FROM pg_constraint WHERE conname = 'subscription_requests_user_id_fkey' AND conrelid = to_regclass('public.subscription_requests')), false)
UNION ALL
SELECT 'fallback_functions_service_role_only',
       (SELECT count(*)::text FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
          AND p.proname IN ('gwa_anonymize_profile_fallback', 'gwa_process_approval_expirations', 'gwa_identity_review_decide', 'gwa_blocklist_purge_expired')
          AND has_function_privilege('service_role', p.oid, 'EXECUTE')
          AND NOT has_function_privilege('anon', p.oid, 'EXECUTE')
          AND NOT has_function_privilege('authenticated', p.oid, 'EXECUTE')),
       (SELECT count(*) = 4 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
          AND p.proname IN ('gwa_anonymize_profile_fallback', 'gwa_process_approval_expirations', 'gwa_identity_review_decide', 'gwa_blocklist_purge_expired')
          AND has_function_privilege('service_role', p.oid, 'EXECUTE')
          AND NOT has_function_privilege('anon', p.oid, 'EXECUTE')
          AND NOT has_function_privilege('authenticated', p.oid, 'EXECUTE'))
UNION ALL
SELECT 'purge_race_recheck_triggers',
       (SELECT count(*)::text FROM pg_trigger WHERE NOT tgisinternal AND tgname IN ('trg_00_purge_recheck', 'trg_lock_profile_for_hold', 'trg_lock_profile_for_dispute')),
       (SELECT count(*) = 3 FROM pg_trigger WHERE NOT tgisinternal AND tgname IN ('trg_00_purge_recheck', 'trg_lock_profile_for_hold', 'trg_lock_profile_for_dispute'))
UNION ALL
SELECT 'definer_writers_executable_by_authenticated_unguarded',
       coalesce((SELECT string_agg(p.proname, ',' ORDER BY p.proname) FROM pg_proc p
          WHERE p.pronamespace IN ('public'::regnamespace, coalesce(to_regnamespace('private'), 'public'::regnamespace))
            AND p.prosecdef AND p.prokind = 'f' AND p.prorettype <> 'trigger'::regtype
            AND has_function_privilege('authenticated', p.oid, 'EXECUTE')
            AND p.prosrc ~* '\m(insert|update|delete|truncate)\M'
            AND p.prosrc NOT LIKE '%gwa_current_member_blocked%'), 'none'),
       NOT EXISTS (SELECT 1 FROM pg_proc p
          WHERE p.pronamespace IN ('public'::regnamespace, coalesce(to_regnamespace('private'), 'public'::regnamespace))
            AND p.prosecdef AND p.prokind = 'f' AND p.prorettype <> 'trigger'::regtype
            AND has_function_privilege('authenticated', p.oid, 'EXECUTE')
            AND p.prosrc ~* '\m(insert|update|delete|truncate)\M'
            AND p.prosrc NOT LIKE '%gwa_current_member_blocked%')
UNION ALL
-- AVERTISSEMENT séparé (ok toujours vrai) : policies storage / realtime absentes = à poser avec 093b
-- par un rôle habilité. Ne fait pas échouer le verify.
SELECT 'AVERTISSEMENT_storage_objects_write_guard',
       CASE WHEN to_regclass('storage.objects') IS NULL THEN 'table absente'
            WHEN (SELECT count(*) FROM pg_policy WHERE polrelid = to_regclass('storage.objects') AND NOT polpermissive
                    AND polname IN ('gwa_block_blocked_member_insert', 'gwa_block_blocked_member_update', 'gwa_block_blocked_member_delete')) = 3
              THEN 'posées (3/3)'
            ELSE 'AVERTISSEMENT : ' || (SELECT count(*) FROM pg_policy WHERE polrelid = to_regclass('storage.objects') AND NOT polpermissive
                    AND polname IN ('gwa_block_blocked_member_insert', 'gwa_block_blocked_member_update', 'gwa_block_blocked_member_delete'))::text
                 || '/3 policies — exécuter 093b_storage.sql (propriétaire de storage.objects)' END,
       true
UNION ALL
SELECT 'AVERTISSEMENT_realtime_messages_write_guard',
       CASE WHEN to_regclass('realtime.messages') IS NULL THEN 'table absente'
            WHEN (SELECT count(*) FROM pg_policy WHERE polrelid = to_regclass('realtime.messages') AND NOT polpermissive
                    AND polname IN ('gwa_block_blocked_member_insert', 'gwa_block_blocked_member_update', 'gwa_block_blocked_member_delete')) = 3
              THEN 'posées (3/3)'
            ELSE 'AVERTISSEMENT : ' || (SELECT count(*) FROM pg_policy WHERE polrelid = to_regclass('realtime.messages') AND NOT polpermissive
                    AND polname IN ('gwa_block_blocked_member_insert', 'gwa_block_blocked_member_update', 'gwa_block_blocked_member_delete'))::text
                 || '/3 policies — exécuter 093b_realtime.sql (propriétaire de realtime.messages)' END,
       true
UNION ALL
SELECT 'purge_claim_cleanup',
       (SELECT count(*)::text FROM pg_trigger WHERE tgrelid = to_regclass('public.profile_deletion_requests') AND tgname = 'trg_clear_purge_claim' AND NOT tgisinternal)
         || '/' || (SELECT count(*)::text FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'gwa_release_purge_claim'
                      AND has_function_privilege('service_role', oid, 'EXECUTE') AND NOT has_function_privilege('authenticated', oid, 'EXECUTE')),
       (SELECT count(*) = 1 FROM pg_trigger WHERE tgrelid = to_regclass('public.profile_deletion_requests') AND tgname = 'trg_clear_purge_claim' AND NOT tgisinternal)
         AND (SELECT count(*) = 1 FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'gwa_release_purge_claim'
                      AND has_function_privilege('service_role', oid, 'EXECUTE') AND NOT has_function_privilege('authenticated', oid, 'EXECUTE'))
UNION ALL
SELECT 'storage_erasure_queue_no_member_privileges',
       coalesce((SELECT relrowsecurity::text FROM pg_class WHERE oid = to_regclass('public.profile_storage_erasure_queue')), 'absent'),
       CASE WHEN to_regclass('public.profile_storage_erasure_queue') IS NULL THEN false
            ELSE (SELECT relrowsecurity FROM pg_class WHERE oid = to_regclass('public.profile_storage_erasure_queue'))
              AND NOT has_table_privilege('anon', to_regclass('public.profile_storage_erasure_queue'), 'SELECT')
              AND NOT has_table_privilege('authenticated', to_regclass('public.profile_storage_erasure_queue'), 'SELECT') END
UNION ALL
SELECT 'pseudonym_retention_setting',
       coalesce(CASE WHEN to_regclass('public.profile_deletion_settings') IS NOT NULL THEN
         (xpath('/row/v/text()', query_to_xml('SELECT value_int AS v FROM public.profile_deletion_settings WHERE key = ''pseudonym_retention_years''', false, true, '')))[1]::text END, 'absent'),
       coalesce(CASE WHEN to_regclass('public.profile_deletion_settings') IS NOT NULL THEN
         (xpath('/row/v/text()', query_to_xml('SELECT value_int AS v FROM public.profile_deletion_settings WHERE key = ''pseudonym_retention_years''', false, true, '')))[1]::text::int BETWEEN 1 AND 10 END, false)
UNION ALL
SELECT 'claim_and_retention_functions_service_role_only',
       (SELECT count(*)::text FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
          AND p.proname IN ('gwa_claim_purge', 'gwa_pseudonyms_purge_expired')
          AND has_function_privilege('service_role', p.oid, 'EXECUTE')
          AND NOT has_function_privilege('anon', p.oid, 'EXECUTE')
          AND NOT has_function_privilege('authenticated', p.oid, 'EXECUTE')),
       (SELECT count(*) = 2 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
          AND p.proname IN ('gwa_claim_purge', 'gwa_pseudonyms_purge_expired')
          AND has_function_privilege('service_role', p.oid, 'EXECUTE')
          AND NOT has_function_privilege('anon', p.oid, 'EXECUTE')
          AND NOT has_function_privilege('authenticated', p.oid, 'EXECUTE'))
UNION ALL
SELECT 'flag_profile_deletion_off',
       coalesce((SELECT is_active_public::text || '/' || is_active_beta::text FROM public.feature_flags WHERE name = 'profile_deletion'), 'absent'),
       coalesce((SELECT NOT is_active_public AND NOT is_active_beta FROM public.feature_flags WHERE name = 'profile_deletion'), false);
