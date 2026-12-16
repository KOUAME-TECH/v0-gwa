-- Rollback exact de 094 : retire le trigger, la fonction et la clé de configuration.
-- Aucune commande n'est modifiée (094 n'a jamais modifié de données existantes).
-- Les commandes créées pendant que le drapeau était allumé gardent leur commission (valeur facturée).
BEGIN;
DROP TRIGGER IF EXISTS trg_z_orders_zero_loss_guard ON public.orders;
DROP FUNCTION IF EXISTS public.orders_zero_loss_guard();
DELETE FROM public.platform_settings WHERE key = 'zero_loss_guard';
COMMIT;
