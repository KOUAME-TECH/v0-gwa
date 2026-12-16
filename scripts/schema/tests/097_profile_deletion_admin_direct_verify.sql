-- Vérification 097 — LECTURE SEULE (catalogues uniquement, aucune donnée personnelle).
-- Attendus après application de 097 (093 appliquée) : chaque ligne a ok = true.
-- Après rollback de 097 : trigger = false, function = false, purge_table_private_* = false, event_code_097 = false
-- (event_code_097 peut rester true si des événements 097 existent : voir rollback).
SELECT 'trigger_outside_purge' AS check,
       (count(*) = 1)::text AS value,
       count(*) = 1 AS ok
  FROM pg_trigger
 WHERE tgrelid = 'auth.users'::regclass AND tgname = 'trg_profile_deletion_outside_purge' AND NOT tgisinternal
UNION ALL
SELECT 'trigger_after_delete',
       coalesce((SELECT (tgtype & 1 = 1 AND tgtype & 2 = 0 AND tgtype & 8 = 8)::text FROM pg_trigger
                  WHERE tgrelid = 'auth.users'::regclass AND tgname = 'trg_profile_deletion_outside_purge'), 'absent'),
       coalesce((SELECT tgtype & 1 = 1 AND tgtype & 2 = 0 AND tgtype & 8 = 8 FROM pg_trigger
                  WHERE tgrelid = 'auth.users'::regclass AND tgname = 'trg_profile_deletion_outside_purge'), false)
UNION ALL
SELECT 'function_outside_purge_definer_search_path',
       coalesce((SELECT (p.prosecdef AND EXISTS (SELECT 1 FROM unnest(p.proconfig) c WHERE c LIKE 'search_path=%'))::text
                   FROM pg_proc p WHERE p.oid = to_regprocedure('public.gwa_profile_deletion_on_auth_delete()')), 'absent'),
       coalesce((SELECT p.prosecdef AND EXISTS (SELECT 1 FROM unnest(p.proconfig) c WHERE c LIKE 'search_path=%')
                   FROM pg_proc p WHERE p.oid = to_regprocedure('public.gwa_profile_deletion_on_auth_delete()')), false)
UNION ALL
SELECT 'function_outside_purge_no_public_execute',
       coalesce((SELECT (NOT has_function_privilege('anon', p.oid, 'EXECUTE') AND NOT has_function_privilege('authenticated', p.oid, 'EXECUTE'))::text
                   FROM pg_proc p WHERE p.oid = to_regprocedure('public.gwa_profile_deletion_on_auth_delete()')), 'absent'),
       coalesce((SELECT NOT has_function_privilege('anon', p.oid, 'EXECUTE') AND NOT has_function_privilege('authenticated', p.oid, 'EXECUTE')
                   FROM pg_proc p WHERE p.oid = to_regprocedure('public.gwa_profile_deletion_on_auth_delete()')), false)
UNION ALL
SELECT 'purge_table_private_rls_no_policy',
       coalesce((SELECT (c.relrowsecurity AND NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = c.oid))::text
                   FROM pg_class c WHERE c.oid = to_regclass('public.gwa_purge_in_progress')), 'absent'),
       coalesce((SELECT c.relrowsecurity AND NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = c.oid)
                   FROM pg_class c WHERE c.oid = to_regclass('public.gwa_purge_in_progress')), false)
UNION ALL
SELECT 'purge_table_no_client_privilege',
       coalesce((SELECT (NOT has_table_privilege('anon', c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
                     AND NOT has_table_privilege('authenticated', c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
                     AND NOT has_table_privilege('service_role', c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'))::text
                   FROM pg_class c WHERE c.oid = to_regclass('public.gwa_purge_in_progress')), 'absent'),
       coalesce((SELECT NOT has_table_privilege('anon', c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
                     AND NOT has_table_privilege('authenticated', c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
                     AND NOT has_table_privilege('service_role', c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
                   FROM pg_class c WHERE c.oid = to_regclass('public.gwa_purge_in_progress')), false)
UNION ALL
SELECT 'purge_table_used_by_execute_claimed_purge',
       coalesce((SELECT (position('gwa_purge_in_progress' IN pg_get_functiondef(p.oid)) > 0 AND position('gwa.purge_request' IN pg_get_functiondef(p.oid)) = 0)::text
                   FROM pg_proc p WHERE p.oid = to_regprocedure('public.gwa_execute_claimed_purge(uuid)')), 'absent'),
       coalesce((SELECT position('gwa_purge_in_progress' IN pg_get_functiondef(p.oid)) > 0 AND position('gwa.purge_request' IN pg_get_functiondef(p.oid)) = 0
                   FROM pg_proc p WHERE p.oid = to_regprocedure('public.gwa_execute_claimed_purge(uuid)')), false)
UNION ALL
SELECT 'execute_claimed_purge_service_role_only',
       coalesce((SELECT (has_function_privilege('service_role', p.oid, 'EXECUTE') AND NOT has_function_privilege('anon', p.oid, 'EXECUTE') AND NOT has_function_privilege('authenticated', p.oid, 'EXECUTE'))::text
                   FROM pg_proc p WHERE p.oid = to_regprocedure('public.gwa_execute_claimed_purge(uuid)')), 'absent'),
       coalesce((SELECT has_function_privilege('service_role', p.oid, 'EXECUTE') AND NOT has_function_privilege('anon', p.oid, 'EXECUTE') AND NOT has_function_privilege('authenticated', p.oid, 'EXECUTE')
                   FROM pg_proc p WHERE p.oid = to_regprocedure('public.gwa_execute_claimed_purge(uuid)')), false)
UNION ALL
SELECT 'event_code_097',
       coalesce((SELECT (position('AUTH_USER_DELETED_OUTSIDE_PURGE' IN pg_get_constraintdef(c.oid)) > 0)::text
                   FROM pg_constraint c WHERE c.conrelid = to_regclass('public.profile_deletion_events') AND c.conname = 'profile_deletion_events_event_code_check'), 'absent'),
       coalesce((SELECT position('AUTH_USER_DELETED_OUTSIDE_PURGE' IN pg_get_constraintdef(c.oid)) > 0
                   FROM pg_constraint c WHERE c.conrelid = to_regclass('public.profile_deletion_events') AND c.conname = 'profile_deletion_events_event_code_check'), false)
UNION ALL
SELECT 'clear_purge_claim_trigger_093',
       (count(*) = 1)::text, count(*) = 1
  FROM pg_trigger
 WHERE tgrelid = to_regclass('public.profile_deletion_requests') AND tgname = 'trg_clear_purge_claim' AND NOT tgisinternal;
