-- ROLLBACK de l'activation grille v2 (sans déploiement) :
--   1) franchise_surplus_mode grid -> legacy (une ligne) ;
--   2) restauration exacte des seuils de bascule prod, relus le 2/12/2026 : FREE 250 000, COOP_START 1 000 000
--      (STARTER 500 000, inchangé).
-- La version CI v2 reste 'active' avec sa date d'effet (inerte en legacy) : une réactivation la reprend telle quelle
-- et ré-aligne pricing_plans sur la grille. NON APPLIQUÉ.

BEGIN;

DO $$
BEGIN
  IF (SELECT value FROM public.platform_settings WHERE key = 'franchise_surplus_mode') IS DISTINCT FROM '"grid"'::jsonb THEN
    RAISE EXCEPTION 'avant rollback : mode attendu grid';
  END IF;
END $$;

-- 1) Mode : grid -> legacy
UPDATE public.platform_settings SET value = '"legacy"'::jsonb, updated_at = now() WHERE key = 'franchise_surplus_mode' AND value = '"grid"'::jsonb;

-- 2) Seuils de bascule : restauration exacte des valeurs prod (2/12/2026).
--    Si la date d'effet était future, pricing_plans n'a pas été modifié : les UPDATE sont des no-op,
--    le contrôle exige quand même 250 000 / 1 000 000.
UPDATE public.pricing_plans SET switch_threshold = 250000, updated_at = now()
WHERE code = 'FREE' AND switch_threshold = 300000;
UPDATE public.pricing_plans SET switch_threshold = 1000000, updated_at = now()
WHERE code = 'COOP_START' AND switch_threshold = 1200000;

DO $$
BEGIN
  IF (SELECT value FROM public.platform_settings WHERE key = 'franchise_surplus_mode') <> '"legacy"'::jsonb THEN
    RAISE EXCEPTION 'après rollback : mode non restauré';
  END IF;
  IF (SELECT switch_threshold FROM public.pricing_plans WHERE code = 'FREE') <> 250000
     OR (SELECT switch_threshold FROM public.pricing_plans WHERE code = 'STARTER') <> 500000
     OR (SELECT switch_threshold FROM public.pricing_plans WHERE code = 'COOP_START') <> 1000000 THEN
    RAISE EXCEPTION 'après rollback : seuils de bascule prod non restaurés';
  END IF;
  IF (public.gwa_quote_pricing(NULL, 500000, (SELECT id FROM public.pricing_plans WHERE code = 'FREE'))->>'seller_commission')::numeric <> 12000
     OR (public.gwa_quote_pricing(NULL, 600000, (SELECT id FROM public.pricing_plans WHERE code = 'COOP_START'))->>'seller_commission')::numeric <> 37000 THEN
    RAISE EXCEPTION 'après rollback : devis legacy non restitués';
  END IF;
END $$;

COMMIT;
