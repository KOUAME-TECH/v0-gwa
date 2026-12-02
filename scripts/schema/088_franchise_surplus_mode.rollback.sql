-- Rollback de 088 : restaure la définition de gwa_quote_pricing relevée en prod le 02/12/2026
-- (pg_get_functiondef, md5 3f587d4cbaa8c0980b10e304d32c76bc, octet pour octet), puis retire la clé
-- franchise_surplus_mode SEULEMENT si elle vaut encore 'legacy' (si le mode a été activé, la clé est
-- conservée et ignorée par la fonction restaurée : exécuter d'abord le rollback d'activation).
-- Droits inchangés par CREATE OR REPLACE (EXECUTE : postgres, service_role).

CREATE OR REPLACE FUNCTION public.gwa_quote_pricing(p_seller_id uuid, p_product_price numeric, p_plan_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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
    IF v_plan.target = 'cooperative' THEN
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
$function$;

DELETE FROM public.platform_settings
WHERE key = 'franchise_surplus_mode'
  AND value = '"legacy"'::jsonb;
