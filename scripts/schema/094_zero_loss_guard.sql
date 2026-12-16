-- 094 : garde-fou « zéro perte » sur les NOUVELLES commandes seulement (décision CEO du 16/12/2026).
-- Conception : /workspace/gsac-notes/directive-0312/094-design.md (hors dépôt), PR #88.
--
-- Ce que fait la migration :
--  * Ajoute la clé platform_settings.zero_loss_guard, ÉTEINTE :
--      {"enabled": false, "min_basket_fcfa": 0}
--    - seule la valeur JSON booléenne exacte true dans "enabled" active la règle ; tout le reste = éteint ;
--    - "min_basket_fcfa" : panier minimum (paramètre de config, pas une constante). 0 = pas de minimum
--      autre que la faisabilité. Valeur à fixer par décision produit avant l'activation.
--  * Crée public.orders_zero_loss_guard() et le trigger trg_z_orders_zero_loss_guard,
--    BEFORE INSERT uniquement sur public.orders. Le nom trg_z_* le fait passer APRÈS
--    trg_orders_apply_pricing (tarification par gwa_quote_pricing) et trg_protect_order_insert.
--
-- Règle, quand le drapeau est allumé (sinon la ligne est renvoyée telle quelle) :
--    pay-in     = ROUND((product_price + buyer_service_fee) × pricing_settings.aggregator_rate + aggregator_fixed)
--    payout     = public.gwa_payout_fee(seller_id) : payout_fee_cost, ou 0 tant que le quota
--                 payout_included de l'offre n'est pas consommé ce mois-ci (même règle qu'au paiement)
--    commission minimale = GREATEST(0, pay-in + payout − buyer_service_fee)
--    - product_price < min_basket_fcfa              → commande REFUSÉE (zero_loss_min_basket)
--    - commission minimale > product_price          → commande REFUSÉE (zero_loss_infeasible) :
--                                                     le vendeur recevrait un montant négatif
--    - seller_commission < commission minimale      → commission RELEVÉE au minimum, seller_net_amount
--                                                     recalculé (colonnes miroirs mises à jour si elles
--                                                     portaient la valeur tarifée)
--    - réglages pay-in absents ou invalides         → aucun effet (même repli que le moteur TS)
--
-- Ce que la migration NE fait PAS :
--  * ne modifie aucune commande existante (aucun UPDATE de données) ;
--  * ne touche pas aux UPDATE de orders (trigger INSERT seulement) ;
--  * ne modifie pas gwa_quote_pricing (les devis affichés restent ceux d'aujourd'hui ; seules les commandes
--    créées après activation sont protégées) ;
--  * n'active rien : drapeau éteint.
--
-- Précondition (094_zero_loss_guard_verify.sql, section « avant ») : clé zero_loss_guard absente,
-- aucun objet orders_zero_loss_guard. Vérifié en prod en lecture seule le 16/12/2026.
-- Rollback exact : 094_zero_loss_guard.rollback.sql.

BEGIN;

INSERT INTO public.platform_settings (key, value, description)
VALUES (
  'zero_loss_guard',
  '{"enabled": false, "min_basket_fcfa": 0}'::jsonb,
  '094 : garde-fou zéro perte sur les nouvelles commandes. enabled = true (booléen JSON) pour activer ; min_basket_fcfa = panier minimum en FCFA.'
)
ON CONFLICT (key) DO NOTHING;

CREATE OR REPLACE FUNCTION public.orders_zero_loss_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_cfg jsonb;
  v_min_basket numeric := 0;
  v_rate numeric;
  v_fixed numeric;
  v_price numeric;
  v_buyer numeric;
  v_payin numeric;
  v_payout numeric;
  v_min numeric;
  v_before integer;
  v_net_before integer;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RETURN NEW;
  END IF;

  SELECT value INTO v_cfg FROM public.platform_settings WHERE key = 'zero_loss_guard';
  IF v_cfg IS NULL OR jsonb_typeof(v_cfg) <> 'object'
     OR jsonb_typeof(v_cfg -> 'enabled') IS DISTINCT FROM 'boolean'
     OR (v_cfg ->> 'enabled') <> 'true' THEN
    RETURN NEW;
  END IF;

  IF jsonb_typeof(v_cfg -> 'min_basket_fcfa') = 'number' AND (v_cfg ->> 'min_basket_fcfa')::numeric > 0 THEN
    v_min_basket := (v_cfg ->> 'min_basket_fcfa')::numeric;
  END IF;

  v_price := COALESCE(NEW.product_price, 0);
  v_buyer := COALESCE(NEW.buyer_service_fee, 0);

  IF v_price < v_min_basket THEN
    RAISE EXCEPTION 'zero_loss_min_basket'
      USING ERRCODE = 'P0001',
            DETAIL = format('product_price=%s min_basket_fcfa=%s', v_price, v_min_basket),
            HINT = 'Panier inférieur au minimum configuré (platform_settings.zero_loss_guard).';
  END IF;

  SELECT aggregator_rate, aggregator_fixed INTO v_rate, v_fixed FROM public.pricing_settings WHERE id = 1;
  IF v_rate IS NULL OR v_fixed IS NULL OR v_rate < 0 OR v_fixed < 0 THEN
    RETURN NEW;
  END IF;

  v_payin := ROUND((v_price + v_buyer) * v_rate + v_fixed);
  v_payout := GREATEST(COALESCE(public.gwa_payout_fee(NEW.seller_id), 0), 0);
  v_min := GREATEST(0, v_payin + v_payout - v_buyer);

  IF v_min > v_price THEN
    RAISE EXCEPTION 'zero_loss_infeasible'
      USING ERRCODE = 'P0001',
            DETAIL = format('product_price=%s min_commission=%s', v_price, v_min),
            HINT = 'La commission minimale sans perte dépasse le prix : commande refusée (platform_settings.zero_loss_guard).';
  END IF;

  v_before := NEW.seller_commission;
  v_net_before := NEW.seller_net_amount;
  IF COALESCE(v_before, 0) < v_min THEN
    NEW.seller_commission := v_min::integer;
    NEW.seller_net_amount := (v_price - v_min)::integer;
    IF NEW.commission_fcfa IS NOT DISTINCT FROM v_before THEN
      NEW.commission_fcfa := NEW.seller_commission;
    END IF;
    IF NEW.vendeur_recoit_fcfa IS NOT DISTINCT FROM v_net_before THEN
      NEW.vendeur_recoit_fcfa := NEW.seller_net_amount;
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.orders_zero_loss_guard() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_z_orders_zero_loss_guard ON public.orders;
CREATE TRIGGER trg_z_orders_zero_loss_guard
  BEFORE INSERT ON public.orders
  FOR EACH ROW EXECUTE FUNCTION public.orders_zero_loss_guard();

COMMIT;
