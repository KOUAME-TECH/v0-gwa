-- ROLLBACK de l'activation grille v2 : franchise_surplus_mode grid -> legacy (une ligne, sans déploiement).
-- La version CI v2 reste 'active' avec sa date d'effet (inerte en legacy) : une réactivation la reprend telle quelle.
-- NON APPLIQUÉ.

BEGIN;

DO $$
BEGIN
  IF (SELECT value FROM public.platform_settings WHERE key = 'franchise_surplus_mode') IS DISTINCT FROM '"grid"'::jsonb THEN
    RAISE EXCEPTION 'avant rollback : mode attendu grid';
  END IF;
END $$;

-- BLOC UNIQUE : grid -> legacy
UPDATE public.platform_settings SET value = '"legacy"'::jsonb, updated_at = now() WHERE key = 'franchise_surplus_mode' AND value = '"grid"'::jsonb;

DO $$
BEGIN
  IF (SELECT value FROM public.platform_settings WHERE key = 'franchise_surplus_mode') <> '"legacy"'::jsonb THEN
    RAISE EXCEPTION 'après rollback : mode non restauré';
  END IF;
  IF (public.gwa_quote_pricing(NULL, 500000, (SELECT id FROM public.pricing_plans WHERE code = 'FREE'))->>'seller_commission')::numeric <> 12000
     OR (public.gwa_quote_pricing(NULL, 600000, (SELECT id FROM public.pricing_plans WHERE code = 'COOP_START'))->>'seller_commission')::numeric <> 37000 THEN
    RAISE EXCEPTION 'après rollback : devis legacy non restitués';
  END IF;
END $$;

COMMIT;
