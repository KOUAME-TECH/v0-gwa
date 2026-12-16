-- Rollback exact de 094 : retire les triggers, les fonctions et la clé de configuration.
-- Aucune commande n'est modifiée (094 n'a jamais modifié de données existantes).
-- Les commandes créées pendant que le drapeau était allumé gardent leur commission (valeur facturée).
-- Les lignes pricing_param_audit écrites pour zero_loss_guard sont CONSERVÉES (journal d'audit, écriture seule
-- par trigger) : elles restent la trace des changements, y compris de ce rollback.
BEGIN;
DROP TRIGGER IF EXISTS trg_z_orders_zero_loss_guard ON public.orders;
DROP FUNCTION IF EXISTS public.orders_zero_loss_guard();
DROP TRIGGER IF EXISTS trg_zero_loss_guard_settings_guard ON public.platform_settings;
DROP TRIGGER IF EXISTS trg_zero_loss_guard_settings_audit ON public.platform_settings;
DROP FUNCTION IF EXISTS public.zero_loss_guard_settings_guard();
DROP FUNCTION IF EXISTS public.zero_loss_guard_settings_audit();
DELETE FROM public.platform_settings WHERE key = 'zero_loss_guard';
COMMIT;
