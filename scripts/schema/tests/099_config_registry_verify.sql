-- Vérification 099 — LECTURE SEULE (catalogues et comparaison de valeurs non personnelles).
-- Attendus après application de 099 : chaque ligne a ok = true. Après rollback : tables_presentes = 0.
WITH t(name) AS (VALUES ('countries'), ('change_requests'), ('config_parameters'), ('config_parameter_values'),
                        ('feature_flag_rules'), ('config_parameter_changes'), ('feature_flag_changes'), ('change_request_events')),
     j(name) AS (VALUES ('config_parameter_changes'), ('feature_flag_changes'), ('change_request_events')),
     f(sig) AS (VALUES ('public.gwa_param(text,text,jsonb,timestamptz)'), ('public.gwa_flag_enabled(text,jsonb,timestamptz)'),
                       ('public.gwa_config_set_value(text,text,jsonb,jsonb,timestamptz,uuid,uuid)'), ('public.gwa_journal_verify(text)'),
                       ('public.gwa_flag_bucket(text,text)'), ('public.gwa_is_change_approver(uuid)'))
SELECT 'tables_presentes' AS check, count(*)::text AS value, count(*) = 8 AS ok
  FROM t WHERE to_regclass('public.' || t.name) IS NOT NULL
UNION ALL
SELECT 'rls_active_sans_policy', count(*)::text, count(*) = 8
  FROM t JOIN pg_class c ON c.oid = to_regclass('public.' || t.name)
 WHERE c.relrowsecurity AND NOT EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid)
UNION ALL
SELECT 'aucun_droit_anon_authenticated', count(*)::text, count(*) = 0
  FROM t, (VALUES ('anon'), ('authenticated')) r(role), (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE')) p(priv)
 WHERE to_regclass('public.' || t.name) IS NOT NULL AND has_table_privilege(r.role, 'public.' || t.name, p.priv)
UNION ALL
SELECT 'journaux_lecture_seule_service_role', count(*)::text, count(*) = 0
  FROM j, (VALUES ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE')) p(priv)
 WHERE to_regclass('public.' || j.name) IS NOT NULL AND has_table_privilege('service_role', 'public.' || j.name, p.priv)
UNION ALL
SELECT 'journaux_triggers_append_only_et_chaine', count(*)::text, count(*) = 9
  FROM pg_trigger tg JOIN j ON tg.tgrelid = to_regclass('public.' || j.name)
 WHERE tg.tgname IN ('trg_journal_chain', 'trg_journal_append_only', 'trg_journal_no_truncate') AND NOT tg.tgisinternal
UNION ALL
SELECT 'triggers_quatre_yeux', count(*)::text, count(*) = 3
  FROM pg_trigger WHERE tgname IN ('trg_change_requests_guard', 'trg_config_values_guard', 'trg_flag_rules_guard') AND NOT tgisinternal
UNION ALL
SELECT 'contrainte_quatre_yeux', count(*)::text, count(*) = 1
  FROM pg_constraint WHERE conname = 'change_requests_four_eyes' AND conrelid = to_regclass('public.change_requests')
UNION ALL
SELECT 'fonctions_sans_execute_membre', count(*)::text, count(*) = 6
  FROM f WHERE to_regprocedure(f.sig) IS NOT NULL
   AND NOT has_function_privilege('anon', to_regprocedure(f.sig), 'EXECUTE')
   AND NOT has_function_privilege('authenticated', to_regprocedure(f.sig), 'EXECUTE')
UNION ALL
SELECT 'drapeaux_099_eteints', count(*)::text, count(*) = 2
  FROM public.feature_flags WHERE name IN ('config_registry', 'maintenance_mode') AND is_active_public IS NOT TRUE AND is_active_beta IS NOT TRUE
UNION ALL
SELECT 'drapeaux_verrouilles_inchanges_off', count(*)::text, count(*) = 0
  FROM public.feature_flags WHERE name IN ('factoring', 'profile_deletion') AND is_active_public IS TRUE
UNION ALL
SELECT 'import_identique_platform_settings',
       coalesce((SELECT count(*)::text FROM public.config_parameter_values v
                   JOIN public.config_parameters p ON p.key = v.key
                   JOIN public.platform_settings ps ON 'platform_settings.' || ps.key = p.legacy_source
                  WHERE v.version = 1 AND v.value IS DISTINCT FROM ps.value), 'absent'),
       coalesce((SELECT count(*) = 0 FROM public.config_parameter_values v
                   JOIN public.config_parameters p ON p.key = v.key
                   JOIN public.platform_settings ps ON 'platform_settings.' || ps.key = p.legacy_source
                  WHERE v.version = 1 AND v.value IS DISTINCT FROM ps.value), false);
