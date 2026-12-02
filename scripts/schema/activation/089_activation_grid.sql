-- ACTIVATION de la grille tarifaire v2 (CI, version 2 « v2 ») : la version passe de draft à active avec sa date
-- d'effet, puis franchise_surplus_mode legacy -> grid. Les devis suivent la v2 à partir de la date d'effet
-- (avant : bloc historique, prix actuels).
-- Prérequis : 089 appliquée, GO de QA, décision écrite de Yao. Exécution par le Coordinator.
-- Effet : au-delà du seuil de franchise, taux du palier inférieur (plancher du pays), sans plafond ;
-- Fédération sur devis (libre-service refusé par l'API et masqué dans l'UI).
-- Rollback immédiat : scripts/schema/activation/089_activation_grid.rollback.sql (une ligne : mode -> legacy).

BEGIN;

SELECT set_config('gwa.actor_id', '', TRUE);            -- facultatif : uuid de l'admin qui active (journal)
SELECT set_config('gwa.grid_effective_from', '', TRUE); -- date d'effet ISO 8601, ex. '2026-12-03 00:00:00+00' ; vide = maintenant

DO $$
BEGIN
  IF (SELECT value FROM public.platform_settings WHERE key = 'franchise_surplus_mode') IS DISTINCT FROM '"legacy"'::jsonb THEN
    RAISE EXCEPTION 'avant activation : mode attendu legacy';
  END IF;
  IF NOT (public.gwa_pricing_grid_check('CI', 2)->>'ok')::boolean THEN
    RAISE EXCEPTION 'avant activation : grille CI v2 refusée : %', public.gwa_pricing_grid_check('CI', 2);
  END IF;
  IF (SELECT status FROM public.pricing_grid_versions WHERE country_code = 'CI' AND version = 2) NOT IN ('draft', 'active') THEN
    RAISE EXCEPTION 'avant activation : version CI v2 retirée ou absente';
  END IF;
END $$;

-- 1) Version CI v2 : draft -> active, avec sa date d'effet (déjà active après un rollback : inchangée).
UPDATE public.pricing_grid_versions
SET status = 'active', effective_from = COALESCE(NULLIF(current_setting('gwa.grid_effective_from', TRUE), '')::timestamptz, now()), updated_at = now()
WHERE country_code = 'CI' AND version = 2 AND status = 'draft';

-- 2) Mode : legacy -> grid
UPDATE public.platform_settings
SET value = '"grid"'::jsonb, updated_at = now()
WHERE key = 'franchise_surplus_mode' AND value = '"legacy"'::jsonb;

-- Contrôles après activation (valeurs calculées à la main, CI, plancher 0,05) ; sinon tout est annulé.
-- Date d'effet future : les devis doivent rester ceux de la prod actuelle jusqu'à cette date.
DO $$
DECLARE
  q JSONB;
  c NUMERIC;
BEGIN
  IF (SELECT value FROM public.platform_settings WHERE key = 'franchise_surplus_mode') <> '"grid"'::jsonb THEN
    RAISE EXCEPTION 'après activation : mode non grid';
  END IF;
  IF (SELECT status FROM public.pricing_grid_versions WHERE country_code = 'CI' AND version = 2) <> 'active' THEN
    RAISE EXCEPTION 'après activation : version CI v2 non active';
  END IF;
  IF (SELECT effective_from FROM public.pricing_grid_versions WHERE country_code = 'CI' AND version = 2) > now() THEN
    q := public.gwa_quote_pricing(NULL, 500000, (SELECT id FROM public.pricing_plans WHERE code = 'FREE'));
    IF (q->>'seller_commission')::numeric <> 12000 OR q ? 'pricing_mode' THEN
      RAISE EXCEPTION 'après activation (date d''effet future) : devis modifié avant la date : %', q;
    END IF;
    RETURN;
  END IF;
  IF (public.gwa_quote_pricing(NULL, 500000, (SELECT id FROM public.pricing_plans WHERE code = 'FREE'))->>'grid_version')::int <> 2 THEN
    RAISE EXCEPTION 'après activation : version en vigueur ≠ 2';
  END IF;
  -- Graine 500 000 : round(133 000 x 0,09) + round(367 000 x 0,08) = 11 970 + 29 360 = 41 330
  c := (public.gwa_quote_pricing(NULL, 500000, (SELECT id FROM public.pricing_plans WHERE code = 'FREE'))->>'seller_commission')::numeric;
  IF c <> 41330 THEN RAISE EXCEPTION 'après : Graine 500000 = %', c; END IF;
  -- Graine au seuil exact 133 000 : 11 970 ; seuil + 1 : 11 970 + round(0,08) = 11 970
  IF (public.gwa_quote_pricing(NULL, 133000, (SELECT id FROM public.pricing_plans WHERE code = 'FREE'))->>'seller_commission')::numeric <> 11970 THEN RAISE EXCEPTION 'après : Graine 133000'; END IF;
  IF (public.gwa_quote_pricing(NULL, 133001, (SELECT id FROM public.pricing_plans WHERE code = 'FREE'))->>'seller_commission')::numeric <> 11970 THEN RAISE EXCEPTION 'après : Graine 133001'; END IF;
  -- Pousse 400 000 : 24 960 + round(88 000 x 0,07) = 31 120
  IF (public.gwa_quote_pricing(NULL, 400000, (SELECT id FROM public.pricing_plans WHERE code = 'STARTER'))->>'seller_commission')::numeric <> 31120 THEN RAISE EXCEPTION 'après : Pousse 400000'; END IF;
  -- Récolte 700 000 : 44 940 + round(58 000 x 0,06) = 48 420
  IF (public.gwa_quote_pricing(NULL, 700000, (SELECT id FROM public.pricing_plans WHERE code = 'PRO'))->>'seller_commission')::numeric <> 48420 THEN RAISE EXCEPTION 'après : Récolte 700000'; END IF;
  -- Coopérative 600 000 : 35 000 + round(100 000 x 0,06) = 41 000
  IF (public.gwa_quote_pricing(NULL, 600000, (SELECT id FROM public.pricing_plans WHERE code = 'COOP_START'))->>'seller_commission')::numeric <> 41000 THEN RAISE EXCEPTION 'après : Coopérative 600000'; END IF;
  -- Union 1 500 000 : 60 000 + round(500 000 x 0,05) = 85 000
  IF (public.gwa_quote_pricing(NULL, 1500000, (SELECT id FROM public.pricing_plans WHERE code = 'COOP_PRO'))->>'seller_commission')::numeric <> 85000 THEN RAISE EXCEPTION 'après : Union 1500000'; END IF;
  -- Fédération 2 000 000 : pas de seuil, 5 % de tout le panier = 100 000 (inchangé)
  q := public.gwa_quote_pricing(NULL, 2000000, (SELECT id FROM public.pricing_plans WHERE code = 'COOP_ENTERPRISE'));
  IF (q->>'seller_commission')::numeric <> 100000 OR (q->>'franchise_applied')::boolean OR (q->>'quote_only')::boolean IS NOT TRUE THEN
    RAISE EXCEPTION 'après : Fédération : %', q;
  END IF;
  -- Frais acheteur : 250 F
  IF (public.gwa_quote_pricing(NULL, 30000, (SELECT id FROM public.pricing_plans WHERE code = 'FREE'))->>'buyer_service_fee')::numeric <> 250 THEN RAISE EXCEPTION 'après : frais acheteur'; END IF;
END $$;

COMMIT;
