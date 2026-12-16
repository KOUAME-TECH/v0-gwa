-- Rollback 099 — Lot A (#104). Retire tout ce que 099 a créé, dans l'ordre inverse.
-- ATTENTION : supprime les journaux chaînés du lot A (config_parameter_changes, feature_flag_changes,
-- change_request_events) et les demandes change_requests. Les exporter avant si 099 a servi.
-- Les lignes feature_flags « config_registry » et « maintenance_mode » sont retirées.
-- Aucune table existante n'est modifiée par 099 : platform_settings, country_configs, feature_flags (hors ces
-- 2 lignes) et admin_roles restent tels quels. Rejouable (IF EXISTS).
-- Prérequis : rollback 100 (four_eyes_pricing_payouts) appliqué avant, s'il a été appliqué.

BEGIN;

DROP VIEW IF EXISTS public.admin_audit_journal;
DROP FUNCTION IF EXISTS public.gwa_flag_enabled(text, jsonb, timestamptz);
DROP TABLE IF EXISTS public.feature_flag_rules;
DROP FUNCTION IF EXISTS public.gwa_flag_rules_journal();
DROP FUNCTION IF EXISTS public.gwa_flag_rules_guard();
DROP FUNCTION IF EXISTS public.gwa_flag_bucket(text, text);
DROP FUNCTION IF EXISTS public.gwa_flag_locked(text);
DROP FUNCTION IF EXISTS public.gwa_param(text, text, jsonb, timestamptz);
DROP FUNCTION IF EXISTS public.gwa_config_set_value(text, text, jsonb, jsonb, timestamptz, uuid, uuid);
DROP TABLE IF EXISTS public.config_parameter_values;
DROP FUNCTION IF EXISTS public.gwa_config_values_journal();
DROP FUNCTION IF EXISTS public.gwa_config_values_guard();
DROP FUNCTION IF EXISTS public.gwa_config_validate(jsonb, jsonb);
DROP TABLE IF EXISTS public.config_parameters;
DROP TABLE IF EXISTS public.change_requests;
DROP FUNCTION IF EXISTS public.gwa_change_requests_journal();
DROP FUNCTION IF EXISTS public.gwa_change_requests_guard();
DROP FUNCTION IF EXISTS public.gwa_is_change_approver(uuid);
DROP TABLE IF EXISTS public.config_parameter_changes;
DROP TABLE IF EXISTS public.feature_flag_changes;
DROP TABLE IF EXISTS public.change_request_events;
DROP FUNCTION IF EXISTS public.gwa_journal_verify(text);
DROP FUNCTION IF EXISTS public.gwa_journal_append_only();
DROP FUNCTION IF EXISTS public.gwa_journal_chain();
DROP FUNCTION IF EXISTS public.gwa_journal_body(jsonb, timestamptz);
DROP SEQUENCE IF EXISTS public.config_parameter_changes_seq;
DROP SEQUENCE IF EXISTS public.feature_flag_changes_seq;
DROP SEQUENCE IF EXISTS public.change_request_events_seq;
DROP TABLE IF EXISTS public.countries;
DELETE FROM public.feature_flags WHERE name IN ('config_registry', 'maintenance_mode');

COMMIT;
