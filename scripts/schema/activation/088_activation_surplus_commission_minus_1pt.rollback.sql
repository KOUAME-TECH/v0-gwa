-- ROLLBACK de l'activation « commission - 1 point » : remet franchise_surplus_mode à 'legacy'
-- (valeur lue en prod avant activation : legacy, franchise_surplus_rate 0.02 inchangé).
-- NON APPLIQUÉ ; à exécuter seulement sur GO écrit de Yao.

BEGIN;

DO $$
BEGIN
  IF (SELECT value FROM public.platform_settings WHERE key = 'franchise_surplus_mode') IS DISTINCT FROM '"commission_minus_1pt"'::jsonb THEN
    RAISE EXCEPTION 'avant rollback : mode attendu commission_minus_1pt';
  END IF;
END $$;

-- BLOC UNIQUE : commission_minus_1pt -> legacy
UPDATE public.platform_settings
SET value = '"legacy"'::jsonb, updated_at = now()
WHERE key = 'franchise_surplus_mode' AND value = '"commission_minus_1pt"'::jsonb;

DO $$
BEGIN
  IF (SELECT value FROM public.platform_settings WHERE key = 'franchise_surplus_mode') <> '"legacy"'::jsonb THEN
    RAISE EXCEPTION 'après rollback : mode non restauré';
  END IF;
  IF (SELECT value FROM public.platform_settings WHERE key = 'franchise_surplus_rate') <> '0.02'::jsonb THEN
    RAISE EXCEPTION 'après rollback : franchise_surplus_rate modifié';
  END IF;
  IF (public.gwa_quote_pricing(NULL, 500000, (SELECT id FROM public.pricing_plans WHERE code = 'FREE'))->>'seller_commission')::numeric <> 12000
     OR (public.gwa_quote_pricing(NULL, 600000, (SELECT id FROM public.pricing_plans WHERE code = 'COOP_START'))->>'seller_commission')::numeric <> 37000 THEN
    RAISE EXCEPTION 'après rollback : devis legacy non restitués';
  END IF;
END $$;

COMMIT;
