-- 094 : vérification LECTURE SEULE (SELECT uniquement). À lancer avant et après application.
-- Chaque ligne doit afficher ok = true.

-- Avant application (précondition) : rien de 094 n'existe.
-- SELECT 'avant: clé absente' AS check, NOT EXISTS (SELECT 1 FROM public.platform_settings WHERE key = 'zero_loss_guard') AS ok
-- UNION ALL SELECT 'avant: fonctions absentes', NOT EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname IN ('orders_zero_loss_guard', 'zero_loss_guard_settings_guard', 'zero_loss_guard_settings_audit', 'zero_loss_guard_settings_no_truncate', 'zero_loss_guard_settings_truncate_audit'))
-- UNION ALL SELECT 'avant: triggers absents', NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname IN ('trg_z_orders_zero_loss_guard', 'trg_zero_loss_guard_settings_guard', 'trg_zero_loss_guard_settings_audit', 'trg_zero_loss_guard_settings_no_truncate', 'trg_zero_loss_guard_settings_truncate_audit'));
-- Relever aussi avant application les droits TRUNCATE de platform_settings (094 les mémorise pour le rollback) :
-- SELECT grantee, privilege_type FROM information_schema.role_table_grants WHERE table_schema = 'public' AND table_name = 'platform_settings' AND privilege_type = 'TRUNCATE' ORDER BY grantee;

-- Après application :
SELECT 'clé zero_loss_guard présente et éteinte' AS check,
       EXISTS (SELECT 1 FROM public.platform_settings
               WHERE key = 'zero_loss_guard'
                 AND jsonb_typeof(value -> 'enabled') = 'boolean'
                 AND (value ->> 'enabled') = 'false') AS ok
UNION ALL
SELECT 'min_basket_fcfa numérique >= 0',
       EXISTS (SELECT 1 FROM public.platform_settings
               WHERE key = 'zero_loss_guard'
                 AND jsonb_typeof(value -> 'min_basket_fcfa') = 'number'
                 AND (value ->> 'min_basket_fcfa')::numeric >= 0)
UNION ALL
SELECT 'fonction SECURITY DEFINER, search_path public, pg_temp',
       EXISTS (SELECT 1 FROM pg_proc p
               WHERE p.oid = to_regprocedure('public.orders_zero_loss_guard()')
                 AND p.prosecdef AND p.proconfig = ARRAY['search_path=public, pg_temp'])
UNION ALL
SELECT 'aucun EXECUTE pour anon / authenticated / PUBLIC',
       NOT has_function_privilege('anon', 'public.orders_zero_loss_guard()', 'EXECUTE')
       AND NOT has_function_privilege('authenticated', 'public.orders_zero_loss_guard()', 'EXECUTE')
UNION ALL
SELECT 'trigger BEFORE INSERT seulement (pas UPDATE)',
       EXISTS (SELECT 1 FROM pg_trigger t
               WHERE t.tgname = 'trg_z_orders_zero_loss_guard'
                 AND t.tgrelid = 'public.orders'::regclass
                 AND pg_get_triggerdef(t.oid) = 'CREATE TRIGGER trg_z_orders_zero_loss_guard BEFORE INSERT ON public.orders FOR EACH ROW EXECUTE FUNCTION orders_zero_loss_guard()')
UNION ALL
SELECT 'trg_orders_apply_pricing inchangé',
       EXISTS (SELECT 1 FROM pg_trigger t
               WHERE t.tgname = 'trg_orders_apply_pricing'
                 AND pg_get_triggerdef(t.oid) = 'CREATE TRIGGER trg_orders_apply_pricing BEFORE INSERT ON public.orders FOR EACH ROW EXECUTE FUNCTION orders_apply_pricing()')
UNION ALL
SELECT 'durcissement 2 : les 3 fonctions de 094 ont search_path=public, pg_temp',
       (SELECT count(*) = 3 FROM pg_proc p
        WHERE p.pronamespace = 'public'::regnamespace
          AND p.proname IN ('orders_zero_loss_guard', 'zero_loss_guard_settings_guard', 'zero_loss_guard_settings_audit')
          AND p.prosecdef
          AND p.proconfig = ARRAY['search_path=public, pg_temp'])
UNION ALL
SELECT 'durcissement 2 : aucune fonction de 094 sans pg_temp',
       NOT EXISTS (SELECT 1 FROM pg_proc p
                   WHERE p.pronamespace = 'public'::regnamespace
                     AND p.proname IN ('orders_zero_loss_guard', 'zero_loss_guard_settings_guard', 'zero_loss_guard_settings_audit')
                     AND NOT ('search_path=public, pg_temp' = ANY (COALESCE(p.proconfig, '{}'))))
UNION ALL
SELECT 'durcissement 1 : garde super_admin BEFORE INSERT/UPDATE/DELETE sur platform_settings',
       EXISTS (SELECT 1 FROM pg_trigger t
               WHERE t.tgname = 'trg_zero_loss_guard_settings_guard'
                 AND t.tgrelid = 'public.platform_settings'::regclass
                 AND t.tgenabled = 'O'
                 AND pg_get_triggerdef(t.oid) = 'CREATE TRIGGER trg_zero_loss_guard_settings_guard BEFORE INSERT OR DELETE OR UPDATE ON public.platform_settings FOR EACH ROW EXECUTE FUNCTION zero_loss_guard_settings_guard()')
UNION ALL
SELECT 'durcissement 1 : audit AFTER INSERT/UPDATE/DELETE sur platform_settings',
       EXISTS (SELECT 1 FROM pg_trigger t
               WHERE t.tgname = 'trg_zero_loss_guard_settings_audit'
                 AND t.tgrelid = 'public.platform_settings'::regclass
                 AND t.tgenabled = 'O'
                 AND pg_get_triggerdef(t.oid) = 'CREATE TRIGGER trg_zero_loss_guard_settings_audit AFTER INSERT OR DELETE OR UPDATE ON public.platform_settings FOR EACH ROW EXECUTE FUNCTION zero_loss_guard_settings_audit()')
UNION ALL
SELECT 'durcissement 1 : fonctions de garde et d''audit fermées à anon / authenticated',
       NOT has_function_privilege('anon', 'public.zero_loss_guard_settings_guard()', 'EXECUTE')
       AND NOT has_function_privilege('authenticated', 'public.zero_loss_guard_settings_guard()', 'EXECUTE')
       AND NOT has_function_privilege('anon', 'public.zero_loss_guard_settings_audit()', 'EXECUTE')
       AND NOT has_function_privilege('authenticated', 'public.zero_loss_guard_settings_audit()', 'EXECUTE')
UNION ALL
SELECT 'durcissement 1 : pricing_param_audit existe (journal des changements)',
       to_regclass('public.pricing_param_audit') IS NOT NULL
UNION ALL
SELECT 'durcissement 3 : payout_fee_cost présent et numérique',
       EXISTS (SELECT 1 FROM public.platform_settings
               WHERE key = 'payout_fee_cost'
                 AND (jsonb_typeof(value) = 'number'
                      OR (jsonb_typeof(value) = 'string' AND (value #>> '{}') ~ '^[0-9]+$')))
UNION ALL
SELECT 'durcissement 4 : anon et authenticated sans TRUNCATE sur platform_settings',
       NOT has_table_privilege('anon', 'public.platform_settings', 'TRUNCATE')
       AND NOT has_table_privilege('authenticated', 'public.platform_settings', 'TRUNCATE')
UNION ALL
SELECT 'durcissement 4 : PUBLIC sans TRUNCATE sur platform_settings',
       NOT EXISTS (SELECT 1 FROM pg_class c, aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a
                   WHERE c.oid = 'public.platform_settings'::regclass
                     AND a.grantee = 0 AND a.privilege_type = 'TRUNCATE')
UNION ALL
SELECT 'durcissement 4 : trigger BEFORE TRUNCATE FOR EACH STATEMENT sur platform_settings',
       EXISTS (SELECT 1 FROM pg_trigger t
               WHERE t.tgname = 'trg_zero_loss_guard_settings_no_truncate'
                 AND t.tgrelid = 'public.platform_settings'::regclass
                 AND t.tgenabled = 'O'
                 AND pg_get_triggerdef(t.oid) = 'CREATE TRIGGER trg_zero_loss_guard_settings_no_truncate BEFORE TRUNCATE ON public.platform_settings FOR EACH STATEMENT EXECUTE FUNCTION zero_loss_guard_settings_no_truncate()')
UNION ALL
SELECT 'durcissement 4 : fonction anti-TRUNCATE SECURITY DEFINER, search_path public, pg_temp, fermée à anon / authenticated',
       EXISTS (SELECT 1 FROM pg_proc p
               WHERE p.oid = to_regprocedure('public.zero_loss_guard_settings_no_truncate()')
                 AND p.prosecdef AND p.proconfig = ARRAY['search_path=public, pg_temp'])
       AND NOT has_function_privilege('anon', 'public.zero_loss_guard_settings_no_truncate()', 'EXECUTE')
       AND NOT has_function_privilege('authenticated', 'public.zero_loss_guard_settings_no_truncate()', 'EXECUTE')
UNION ALL
SELECT 'durcissement 4d : trigger AFTER TRUNCATE FOR EACH STATEMENT (trace) sur platform_settings',
       EXISTS (SELECT 1 FROM pg_trigger t
               WHERE t.tgname = 'trg_zero_loss_guard_settings_truncate_audit'
                 AND t.tgrelid = 'public.platform_settings'::regclass
                 AND t.tgenabled = 'O'
                 AND pg_get_triggerdef(t.oid) = 'CREATE TRIGGER trg_zero_loss_guard_settings_truncate_audit AFTER TRUNCATE ON public.platform_settings FOR EACH STATEMENT EXECUTE FUNCTION zero_loss_guard_settings_truncate_audit()')
UNION ALL
SELECT 'durcissement 4d : fonction de trace SECURITY DEFINER, search_path public, pg_temp, fermée à anon / authenticated',
       EXISTS (SELECT 1 FROM pg_proc p
               WHERE p.oid = to_regprocedure('public.zero_loss_guard_settings_truncate_audit()')
                 AND p.prosecdef AND p.proconfig = ARRAY['search_path=public, pg_temp'])
       AND NOT has_function_privilege('anon', 'public.zero_loss_guard_settings_truncate_audit()', 'EXECUTE')
       AND NOT has_function_privilege('authenticated', 'public.zero_loss_guard_settings_truncate_audit()', 'EXECUTE')
UNION ALL
SELECT 'durcissement 4d : pricing_param_audit accepte l''action TRUNCATE',
       EXISTS (SELECT 1 FROM pg_constraint c
               WHERE c.conrelid = 'public.pricing_param_audit'::regclass AND c.contype = 'c'
                 AND pg_get_constraintdef(c.oid) LIKE '%action%'
                 AND pg_get_constraintdef(c.oid) LIKE '%TRUNCATE%');
