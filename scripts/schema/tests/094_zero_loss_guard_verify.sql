-- 094 : vérification LECTURE SEULE (SELECT uniquement). À lancer avant et après application.
-- Chaque ligne doit afficher ok = true.

-- Avant application (précondition) : rien de 094 n'existe.
-- SELECT 'avant: clé absente' AS check, NOT EXISTS (SELECT 1 FROM public.platform_settings WHERE key = 'zero_loss_guard') AS ok
-- UNION ALL SELECT 'avant: fonction absente', to_regprocedure('public.orders_zero_loss_guard()') IS NULL
-- UNION ALL SELECT 'avant: trigger absent', NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_z_orders_zero_loss_guard');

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
SELECT 'fonction SECURITY DEFINER, search_path public',
       EXISTS (SELECT 1 FROM pg_proc p
               WHERE p.oid = to_regprocedure('public.orders_zero_loss_guard()')
                 AND p.prosecdef AND p.proconfig = ARRAY['search_path=public'])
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
                 AND pg_get_triggerdef(t.oid) = 'CREATE TRIGGER trg_orders_apply_pricing BEFORE INSERT ON public.orders FOR EACH ROW EXECUTE FUNCTION orders_apply_pricing()');
