-- Vérification 100 — LECTURE SEULE. Attendus après application de 099 puis 100 : ok = true partout.
SELECT 'drapeaux_100_eteints' AS check, count(*)::text AS value, count(*) = 2 AS ok
  FROM public.feature_flags WHERE name IN ('four_eyes_pricing', 'four_eyes_payouts') AND is_active_public IS NOT TRUE AND is_active_beta IS NOT TRUE
UNION ALL
SELECT 'kinds_d4', coalesce(pg_get_constraintdef(c.oid), 'absent'),
       coalesce(pg_get_constraintdef(c.oid) LIKE '%payout_mark_paid%' AND pg_get_constraintdef(c.oid) LIKE '%pricing_plan_update%', false)
  FROM pg_constraint c WHERE c.conname = 'change_requests_kind_check' AND c.conrelid = to_regclass('public.change_requests')
UNION ALL
SELECT 'triggers_d4', count(*)::text, count(*) = 2
  FROM pg_trigger WHERE tgname IN ('trg_change_requests_payout_guard', 'trg_change_requests_pricing_guard') AND NOT tgisinternal
UNION ALL
SELECT 'rpc_versement_inchangee_presente', (to_regprocedure('public.admin_update_manual_payout(uuid,text,text,text,uuid)') IS NOT NULL)::text,
       to_regprocedure('public.admin_update_manual_payout(uuid,text,text,text,uuid)') IS NOT NULL
UNION ALL
SELECT 'fonctions_d4_sans_execute', count(*)::text, count(*) = 2
  FROM (VALUES ('public.gwa_change_requests_payout_guard()'), ('public.gwa_change_requests_pricing_guard()')) f(sig)
 WHERE to_regprocedure(f.sig) IS NOT NULL
   AND NOT has_function_privilege('anon', to_regprocedure(f.sig), 'EXECUTE')
   AND NOT has_function_privilege('authenticated', to_regprocedure(f.sig), 'EXECUTE')
   AND NOT has_function_privilege('service_role', to_regprocedure(f.sig), 'EXECUTE');
