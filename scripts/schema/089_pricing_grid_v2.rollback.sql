-- ROLLBACK de 089 (grille tarifaire v2) : remet gwa_quote_pricing à sa définition 088 exacte (celle de la prod
-- relevée le 02/12/2026, md5 pg_get_functiondef ba6dfdc7b3fdf88a62183cc2636e17d9), retire triggers, fonctions,
-- tables de paramètres (pays, versions, paliers) et la clé pricing_default_country.
-- Le journal public.pricing_param_audit est CONSERVÉ (trace des modifications) ; le supprimer est une décision à part.
-- Refusé si le mode vaut 'grid' : exécuter d'abord scripts/schema/activation/089_activation_grid.rollback.sql.
-- NON APPLIQUÉ ; à exécuter seulement sur décision écrite.

BEGIN;

DO $$
BEGIN
  IF (SELECT value FROM public.platform_settings WHERE key = 'franchise_surplus_mode') = '"grid"'::jsonb THEN
    RAISE EXCEPTION 'rollback 089 : mode grid actif, lancer d''abord 089_activation_grid.rollback.sql';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.gwa_quote_pricing(
  p_seller_id UUID,
  p_product_price NUMERIC,
  p_plan_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_plan public.pricing_plans%ROWTYPE;
  v_user_type TEXT;
  v_assigned UUID;
  v_default_code TEXT;
  v_price NUMERIC;
  v_commission NUMERIC;
  v_buyer NUMERIC;
  v_buyer_fixed INTEGER;
  v_surplus NUMERIC := 0;
  v_franchise BOOLEAN := FALSE;
  v_found BOOLEAN := FALSE;
  v_mode TEXT;
BEGIN
  IF p_plan_id IS NOT NULL THEN
    SELECT * INTO v_plan FROM public.pricing_plans WHERE id = p_plan_id;
    v_found := FOUND;
  ELSE
    SELECT user_type, pricing_plan_id INTO v_user_type, v_assigned FROM public.profiles WHERE id = p_seller_id;
    IF v_assigned IS NOT NULL THEN
      SELECT * INTO v_plan FROM public.pricing_plans WHERE id = v_assigned;
      v_found := FOUND AND v_plan.is_active IS TRUE;
    END IF;
    IF NOT v_found THEN
      v_default_code := CASE WHEN v_user_type = 'cooperative' THEN 'COOP_START' ELSE 'FREE' END;
      SELECT * INTO v_plan FROM public.pricing_plans WHERE code = v_default_code OR name = v_default_code ORDER BY (code = v_default_code) DESC LIMIT 1;
      v_found := FOUND;
    END IF;
  END IF;
  IF NOT v_found THEN RAISE EXCEPTION 'pricing_plan_missing'; END IF;
  v_price := ROUND(GREATEST(COALESCE(p_product_price, 0), 0));
  IF v_plan.franchise_threshold > 0 AND v_plan.franchise_cap > 0 AND v_price > v_plan.franchise_threshold THEN
    v_commission := v_plan.franchise_cap;
    v_franchise := TRUE;
    -- Mode du surplus : 'legacy' (défaut, clé absente ou valeur inconnue) = comportement historique ;
    -- 'commission_minus_1pt' = surplus égal à la commission du palier moins 1 point (plancher 0).
    SELECT CASE WHEN jsonb_typeof(value) = 'string' THEN value #>> '{}' ELSE NULL END INTO v_mode FROM public.platform_settings WHERE key = 'franchise_surplus_mode';
    IF v_mode = 'commission_minus_1pt' THEN
      v_surplus := GREATEST(v_plan.commission_rate - 0.01, 0);
      v_commission := v_commission + ROUND((v_price - v_plan.franchise_threshold) * v_surplus);
    ELSIF v_plan.target = 'cooperative' THEN
      SELECT CASE WHEN jsonb_typeof(value) = 'number' THEN (value #>> '{}')::numeric WHEN jsonb_typeof(value) = 'string' AND (value #>> '{}') ~ '^[0-9]+([.][0-9]+)?$' THEN (value #>> '{}')::numeric ELSE 0 END INTO v_surplus FROM public.platform_settings WHERE key = 'franchise_surplus_rate';
      v_commission := v_commission + ROUND((v_price - v_plan.franchise_threshold) * COALESCE(v_surplus, 0));
    END IF;
  ELSE
    v_commission := ROUND(v_price * v_plan.commission_rate);
  END IF;
  SELECT CASE WHEN jsonb_typeof(value) = 'number' THEN (value #>> '{}')::integer WHEN jsonb_typeof(value) = 'string' AND (value #>> '{}') ~ '^[0-9]+$' THEN (value #>> '{}')::integer ELSE NULL END INTO v_buyer_fixed FROM public.platform_settings WHERE key = 'buyer_service_fee_fixed';
  v_buyer := ROUND(COALESCE(v_buyer_fixed, v_plan.buyer_service_fee_fixed, 0) + v_price * COALESCE(v_plan.buyer_service_fee_rate, 0));
  RETURN jsonb_build_object('pricing_plan_id', v_plan.id, 'plan_name', v_plan.name, 'plan_code', v_plan.code, 'target', v_plan.target, 'product_price', v_price, 'commission_rate_applied', v_plan.commission_rate, 'seller_commission', v_commission, 'franchise_applied', v_franchise, 'buyer_service_fee', v_buyer, 'seller_net_amount', v_price - v_commission, 'total_amount', v_price + v_buyer, 'payout_included', v_plan.payout_included);
END;
$$;


-- Retrait journalisé de la clé, avant de retirer les triggers.
DELETE FROM public.platform_settings WHERE key = 'pricing_default_country';
DROP TRIGGER IF EXISTS pricing_plans_param_audit ON public.pricing_plans;
DROP TRIGGER IF EXISTS platform_settings_pricing_audit ON public.platform_settings;
DROP TABLE IF EXISTS public.pricing_grid_tiers;
DROP TABLE IF EXISTS public.pricing_grid_versions;
DROP TABLE IF EXISTS public.pricing_country_settings;
DROP FUNCTION IF EXISTS public.gwa_pricing_grid_check(TEXT, INTEGER);
DROP FUNCTION IF EXISTS public.gwa_pricing_country(TEXT);
DROP FUNCTION IF EXISTS public.gwa_pricing_floor_guard();
DROP FUNCTION IF EXISTS public.gwa_pricing_param_audit();

DO $$
BEGIN
  IF md5(pg_get_functiondef('public.gwa_quote_pricing(uuid,numeric,uuid)'::regprocedure)) <> 'ba6dfdc7b3fdf88a62183cc2636e17d9' THEN
    RAISE EXCEPTION 'rollback 089 : définition 088 non restaurée';
  END IF;
END $$;

COMMIT;
