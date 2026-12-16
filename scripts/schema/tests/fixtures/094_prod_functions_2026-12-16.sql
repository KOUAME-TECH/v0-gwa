-- Définitions prod lues le 16/12/2026 (lecture seule, pg_get_functiondef) : gwa_payout_fee, gwa_quote_pricing,
-- orders_apply_pricing, protect_order_insert_privileged. Sert de base au test PGlite de la 094.

CREATE OR REPLACE FUNCTION public.gwa_payout_fee(p_seller_id uuid, p_except_payout_id uuid DEFAULT NULL::uuid)
 RETURNS integer
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_included integer := 0;
  v_fee integer := 0;
  v_count integer := 0;
  v_plan_id uuid;
  v_user_type text;
BEGIN
  SELECT pricing_plan_id, user_type
    INTO v_plan_id, v_user_type
  FROM public.profiles
  WHERE id = p_seller_id;

  IF v_plan_id IS NOT NULL THEN
    SELECT COALESCE(payout_included, 0) INTO v_included
    FROM public.pricing_plans WHERE id = v_plan_id AND is_active IS TRUE;
  END IF;

  IF v_plan_id IS NULL OR v_included IS NULL THEN
    SELECT COALESCE(payout_included, 0) INTO v_included
    FROM public.pricing_plans
    WHERE code = CASE WHEN v_user_type = 'cooperative' THEN 'COOP_START' ELSE 'FREE' END
    LIMIT 1;
  END IF;

  SELECT CASE
    WHEN jsonb_typeof(value) = 'number' THEN (value #>> '{}')::integer
    WHEN jsonb_typeof(value) = 'string' AND (value #>> '{}') ~ '^[0-9]+$' THEN (value #>> '{}')::integer
    ELSE 0
  END
  INTO v_fee
  FROM public.platform_settings
  WHERE key = 'payout_fee_cost';

  -- Versements déjà payés ce mois, hors le versement courant (pas encore payé).
  SELECT COUNT(*)::integer INTO v_count
  FROM public.withdrawal_requests
  WHERE user_id = p_seller_id
    AND status = 'paid'
    AND COALESCE(processed_at, updated_at, created_at) >= date_trunc('month', NOW())
    AND COALESCE(processed_at, updated_at, created_at) < date_trunc('month', NOW()) + INTERVAL '1 month'
    AND (p_except_payout_id IS NULL OR id IS DISTINCT FROM p_except_payout_id);

  IF COALESCE(v_count, 0) >= COALESCE(v_included, 0) THEN
    RETURN GREATEST(COALESCE(v_fee, 0), 0);
  END IF;
  RETURN 0;
END;
$function$;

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
  v_mode TEXT;
  -- 089 : mode 'grid' (grille versionnée par pays). Variables inutilisées en legacy et commission_minus_1pt.
  v_country_raw TEXT;
  v_country TEXT;
  v_cs public.pricing_country_settings%ROWTYPE;
  v_gv public.pricing_grid_versions%ROWTYPE;
  v_tier public.pricing_grid_tiers%ROWTYPE;
  v_rate NUMERIC;
  v_threshold NUMERIC;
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
  -- 089 : mode 'grid'. Toute autre valeur (legacy, commission_minus_1pt, clé absente) passe au bloc historique
  -- ci-dessous, inchangé. Version de grille EN VIGUEUR à la date du devis (now()) pour le pays du vendeur
  -- (sinon pays par défaut) : taux de l'offre jusqu'au seuil de franchise, surplus au-delà (jamais sous le
  -- plancher de la version), sans plafond. Pas de version en vigueur ou pas de palier : bloc historique.
  SELECT CASE WHEN jsonb_typeof(value) = 'string' THEN value #>> '{}' ELSE NULL END INTO v_mode FROM public.platform_settings WHERE key = 'franchise_surplus_mode';
  IF v_mode = 'grid' THEN
    IF p_seller_id IS NOT NULL THEN
      SELECT country INTO v_country_raw FROM public.profiles WHERE id = p_seller_id;
    END IF;
    v_country := public.gwa_pricing_country(v_country_raw);
    SELECT * INTO v_cs FROM public.pricing_country_settings WHERE country_code = v_country AND is_active IS TRUE;
    IF FOUND THEN
      SELECT * INTO v_gv FROM public.pricing_grid_versions
        WHERE country_code = v_country AND status = 'active' AND effective_from <= now()
        ORDER BY effective_from DESC LIMIT 1;
      IF FOUND THEN
        SELECT * INTO v_tier FROM public.pricing_grid_tiers WHERE grid_version_id = v_gv.id AND plan_code = v_plan.code;
        IF FOUND THEN
          v_rate := GREATEST(COALESCE(v_tier.surplus_rate, v_gv.surplus_floor), v_gv.surplus_floor);
          v_threshold := v_tier.franchise_threshold;
          IF v_threshold IS NOT NULL AND v_price > v_threshold THEN
            v_commission := ROUND(v_threshold * v_tier.base_rate) + ROUND((v_price - v_threshold) * v_rate);
            v_franchise := TRUE;
          ELSE
            v_commission := ROUND(v_price * v_tier.base_rate);
          END IF;
          v_buyer := ROUND(v_gv.buyer_service_fee_fixed + v_price * v_gv.buyer_service_fee_rate);
          RETURN jsonb_build_object('pricing_plan_id', v_plan.id, 'plan_name', v_plan.name, 'plan_code', v_plan.code, 'target', v_plan.target, 'product_price', v_price, 'commission_rate_applied', v_tier.base_rate, 'seller_commission', v_commission, 'franchise_applied', v_franchise, 'buyer_service_fee', v_buyer, 'seller_net_amount', v_price - v_commission, 'total_amount', v_price + v_buyer, 'payout_included', v_plan.payout_included,
            'pricing_mode', 'grid', 'country_code', v_cs.country_code, 'currency_code', v_cs.currency_code, 'grid_version', v_gv.version, 'grid_label', v_gv.label, 'grid_effective_from', v_gv.effective_from,
            'franchise_threshold', v_threshold, 'surplus_rate_applied', CASE WHEN v_franchise THEN v_rate ELSE NULL END, 'quote_only', v_tier.quote_only);
        END IF;
      END IF;
    END IF;
  END IF;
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
$function$;

CREATE OR REPLACE FUNCTION public.orders_apply_pricing()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  q JSONB;
  shipping NUMERIC;
BEGIN
  q := public.gwa_quote_pricing(NEW.seller_id, COALESCE(NEW.subtotal, NEW.product_price, 0), NULL);
  shipping := COALESCE(NEW.shipping_cost, 0);
  NEW.product_price := (q->>'product_price')::NUMERIC;
  NEW.buyer_service_fee := (q->>'buyer_service_fee')::NUMERIC;
  NEW.service_fee := NEW.buyer_service_fee;
  NEW.seller_commission := (q->>'seller_commission')::INTEGER;
  NEW.commission_fcfa := NEW.seller_commission;
  NEW.commission_rate_applied := (q->>'commission_rate_applied')::NUMERIC;
  NEW.commission_pct := ROUND(NEW.commission_rate_applied * 100, 2);
  NEW.seller_net_amount := (q->>'seller_net_amount')::INTEGER;
  NEW.vendeur_recoit_fcfa := NEW.seller_net_amount;
  NEW.pricing_plan_id := (q->>'pricing_plan_id')::UUID;
  NEW.total_amount := NEW.product_price + NEW.buyer_service_fee + shipping;
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.protect_order_insert_privileged()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  jwt_role text := coalesce(
    current_setting('request.jwt.claim.role', true),
    auth.role()
  );
BEGIN
  IF jwt_role = 'service_role' THEN
    RETURN NEW;
  END IF;

  NEW.payment_status := 'pending';
  NEW.escrow_status := 'pending';
  NEW.payout_status := NULL;
  NEW.payout_ref := NULL;
  NEW.payout_at := NULL;
  NEW.payout_error := NULL;
  NEW.feexpay_ref := NULL;
  NEW.status := coalesce(NEW.status, 'pending');
  IF NEW.status NOT IN ('pending', 'draft') THEN
    NEW.status := 'pending';
  END IF;

  NEW.total_amount := 0;
  NEW.subtotal := 0;
  NEW.shipping_cost := 0;
  NEW.service_fee := 0;
  NEW.commission_pct := 0;
  NEW.commission_fcfa := 0;
  NEW.vendeur_recoit_fcfa := 0;

  RETURN NEW;
END;
$function$;
