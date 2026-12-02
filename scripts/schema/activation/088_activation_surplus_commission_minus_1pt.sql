-- ACTIVATION DU SURPLUS « COMMISSION - 1 POINT » : NON APPLIQUÉ, NON NUMÉROTÉ.
-- À exécuter seulement sur GO ÉCRIT de Yao. Prérequis : 088_franchise_surplus_mode.sql appliquée
-- et le code de la PR déployé.
--
-- EFFET : les prix vendeur CHANGENT. Au-dessus du seuil de franchise de leur offre, le vendeur paie le
-- plafond + (commission du palier - 1 point) x dépassement, producteurs ET coopératives :
--   Graine 9 % -> 8 %, Pousse 8 % -> 7 %, Récolte 7 % -> 6 %, Coopérative 7 % -> 6 %, Union 6 % -> 5 %.
-- Fédération : pas de franchise, aucun changement. Seuils, plafonds, commissions : inchangés (contrôlés).
-- franchise_surplus_rate (0.02) n'est pas modifié : il est simplement ignoré tant que le mode est actif.
-- Valeur lue en prod avant ce script (02/12/2026) : franchise_surplus_mode absent (= legacy après 088).
-- Rollback : 088_activation_surplus_commission_minus_1pt.rollback.sql (remet 'legacy').

BEGIN;

-- Contrôle avant : état attendu, sinon la transaction est annulée.
DO $$
DECLARE v_mode jsonb; v_rate jsonb; v_plans text;
BEGIN
  SELECT value INTO v_mode FROM public.platform_settings WHERE key = 'franchise_surplus_mode';
  SELECT value INTO v_rate FROM public.platform_settings WHERE key = 'franchise_surplus_rate';
  IF v_mode IS DISTINCT FROM '"legacy"'::jsonb THEN
    RAISE EXCEPTION 'avant : franchise_surplus_mode attendu "legacy" (088 appliquée ?), trouvé %', v_mode;
  END IF;
  IF v_rate IS DISTINCT FROM '0.02'::jsonb THEN
    RAISE EXCEPTION 'avant : franchise_surplus_rate attendu 0.02, trouvé %', v_rate;
  END IF;
  SELECT string_agg(code || ':' || franchise_threshold || ':' || franchise_cap || ':' || commission_rate::text, ' ' ORDER BY code)
    INTO v_plans FROM public.pricing_plans;
  IF v_plans IS DISTINCT FROM 'COOP_ENTERPRISE:0:0:0.0500 COOP_PRO:1000000:60000:0.0600 COOP_START:500000:35000:0.0700 FREE:133000:12000:0.0900 PRO:642000:45000:0.0700 STARTER:312000:25000:0.0800' THEN
    RAISE EXCEPTION 'avant : seuils, plafonds ou commissions différents de la prod du 02/12 : %', v_plans;
  END IF;
  -- Devis de référence en mode legacy (avant) : Graine 500 000 = 12 000, Coopérative 600 000 = 37 000.
  IF (public.gwa_quote_pricing(NULL, 500000, (SELECT id FROM public.pricing_plans WHERE code = 'FREE'))->>'seller_commission')::numeric <> 12000
     OR (public.gwa_quote_pricing(NULL, 600000, (SELECT id FROM public.pricing_plans WHERE code = 'COOP_START'))->>'seller_commission')::numeric <> 37000 THEN
    RAISE EXCEPTION 'avant : devis de référence legacy inattendus';
  END IF;
END $$;

-- BLOC UNIQUE : mode legacy -> commission_minus_1pt
UPDATE public.platform_settings
SET value = '"commission_minus_1pt"'::jsonb, updated_at = now()
WHERE key = 'franchise_surplus_mode' AND value = '"legacy"'::jsonb;

-- Contrôle après : devis de référence, par palier, autour du seuil et pour la Fédération.
DO $$
DECLARE q jsonb;
BEGIN
  IF (SELECT value FROM public.platform_settings WHERE key = 'franchise_surplus_mode') <> '"commission_minus_1pt"'::jsonb THEN
    RAISE EXCEPTION 'après : mode non activé';
  END IF;
  -- Graine 500 000 : 12 000 + round(367 000 x 0,08) = 41 360
  IF (public.gwa_quote_pricing(NULL, 500000, (SELECT id FROM public.pricing_plans WHERE code = 'FREE'))->>'seller_commission')::numeric <> 41360 THEN RAISE EXCEPTION 'après : Graine 500000'; END IF;
  -- Pousse 400 000 : 25 000 + round(88 000 x 0,07) = 31 160
  IF (public.gwa_quote_pricing(NULL, 400000, (SELECT id FROM public.pricing_plans WHERE code = 'STARTER'))->>'seller_commission')::numeric <> 31160 THEN RAISE EXCEPTION 'après : Pousse 400000'; END IF;
  -- Récolte 700 000 : 45 000 + round(58 000 x 0,06) = 48 480
  IF (public.gwa_quote_pricing(NULL, 700000, (SELECT id FROM public.pricing_plans WHERE code = 'PRO'))->>'seller_commission')::numeric <> 48480 THEN RAISE EXCEPTION 'après : Récolte 700000'; END IF;
  -- Coopérative 600 000 : 35 000 + round(100 000 x 0,06) = 41 000
  IF (public.gwa_quote_pricing(NULL, 600000, (SELECT id FROM public.pricing_plans WHERE code = 'COOP_START'))->>'seller_commission')::numeric <> 41000 THEN RAISE EXCEPTION 'après : Coopérative 600000'; END IF;
  -- Union 1 500 000 : 60 000 + round(500 000 x 0,05) = 85 000
  IF (public.gwa_quote_pricing(NULL, 1500000, (SELECT id FROM public.pricing_plans WHERE code = 'COOP_PRO'))->>'seller_commission')::numeric <> 85000 THEN RAISE EXCEPTION 'après : Union 1500000'; END IF;
  -- Au seuil et en dessous : inchangé (Graine 133 000 = 11 970 ; Graine 100 000 = 9 000)
  IF (public.gwa_quote_pricing(NULL, 133000, (SELECT id FROM public.pricing_plans WHERE code = 'FREE'))->>'seller_commission')::numeric <> 11970 THEN RAISE EXCEPTION 'après : Graine 133000'; END IF;
  IF (public.gwa_quote_pricing(NULL, 100000, (SELECT id FROM public.pricing_plans WHERE code = 'FREE'))->>'seller_commission')::numeric <> 9000 THEN RAISE EXCEPTION 'après : Graine 100000'; END IF;
  -- Fédération : 5 % de 2 000 000 = 100 000, sans franchise
  q := public.gwa_quote_pricing(NULL, 2000000, (SELECT id FROM public.pricing_plans WHERE code = 'COOP_ENTERPRISE'));
  IF (q->>'seller_commission')::numeric <> 100000 OR (q->>'franchise_applied')::boolean THEN RAISE EXCEPTION 'après : Fédération modifiée : %', q; END IF;
END $$;

COMMIT;
