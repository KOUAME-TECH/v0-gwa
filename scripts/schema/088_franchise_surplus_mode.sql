-- 088 : mode du surplus au-dessus du seuil de franchise (règle livrée DÉSACTIVÉE).
-- AUCUN PRIX NE CHANGE : platform_settings.franchise_surplus_mode est créé à 'legacy', qui reproduit
-- exactement le comportement actuel (coopératives : franchise_surplus_rate = 0,02 ; producteurs : 0).
-- Les devis de gwa_quote_pricing restent identiques à l'octet près (tests/lot1-marges.test.ts et
-- scripts/schema/tests/088_surplus_mode.pglite.mjs).
--
-- Mode 'commission_minus_1pt' (activation séparée, scripts/schema/activation/) : au-dessus du seuil
-- de franchise, surplus = commission_rate du palier - 1 point (plancher 0), producteurs ET coopératives.
-- Exemple : commission 6 % -> surplus 5 %. Calculé depuis pricing_plans, aucune constante globale.
-- Fédération (franchise inactive : seuil ou plafond à 0) : jamais de surplus.
--
-- Une seule fonction remplacée : public.gwa_quote_pricing(uuid, numeric, uuid). Même signature,
-- même langage, même volatilité, même SECURITY DEFINER, même search_path. CREATE OR REPLACE conserve
-- les droits (EXECUTE : postgres et service_role). Aucun GRANT/REVOKE, aucune table modifiée,
-- seuils et plafonds intacts.
-- Rollback : 088_franchise_surplus_mode.rollback.sql (définition prod exacte).
-- Ordre : déployer le code de la PR, puis appliquer 088 (le code lit la clé avec repli 'legacy').

INSERT INTO public.platform_settings (key, value, description)
VALUES (
  'franchise_surplus_mode',
  '"legacy"'::jsonb,
  'Règle du surplus au-dessus du seuil de franchise : legacy (historique) ou commission_minus_1pt (commission du palier moins 1 point)'
)
ON CONFLICT (key) DO NOTHING;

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
