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
--
-- Durcissement (PR fix/094-hardening, réserves QA sur #88, avant toute application ; 094 jamais appliquée) :
--  1. Écriture de la clé zero_loss_guard réservée au super_admin : trigger BEFORE INSERT/UPDATE/DELETE
--     trg_zero_loss_guard_settings_guard sur platform_settings. Un rôle client (authenticated, anon) n'est
--     accepté que si le sub du JWT est un super_admin actif de admin_roles. Les rôles de confiance
--     (postgres, service_role, supabase_admin : migrations, SQL Editor, serveur) restent acceptés.
--     Un admin ne peut plus l'allumer, ni renommer la clé, ni la supprimer puis la recréer.
--     Chaque changement de la clé (valeur, description, renommage, insertion, suppression) est tracé dans
--     pricing_param_audit (trigger AFTER trg_zero_loss_guard_settings_audit) : qui (actor_id, db_role),
--     quand (changed_at), ancienne et nouvelle ligne.
--  2. Toutes les fonctions de 094 : SET search_path = public, pg_temp.
--  3. Drapeau allumé : si platform_settings.payout_fee_cost est absent, NULL, JSON null ou non numérique,
--     l'INSERT est refusé (zero_loss_payout_fee_missing) au lieu de compter le payout à 0. Drapeau éteint :
--     aucun effet.
--  4. TRUNCATE de platform_settings (NO-GO QA sur #97 @85f4d08) : les triggers ligne par ligne et la RLS ne
--     couvrent pas TRUNCATE, qui effacerait la clé zero_loss_guard sans trace. REVOKE TRUNCATE ON
--     public.platform_settings FROM PUBLIC, anon, authenticated, et trigger BEFORE TRUNCATE FOR EACH
--     STATEMENT trg_zero_loss_guard_settings_no_truncate : refuse (zero_loss_guard_truncate_forbidden) sauf
--     aux mêmes rôles de confiance que la garde du drapeau (postgres, service_role, supabase_admin, SQL
--     direct). Les droits TRUNCATE d'origine (et le commentaire éventuel de la table) sont mémorisés une
--     seule fois dans le commentaire de table, pour que le rollback les restaure exactement.
--     Compatibilité 095 (#99) : le rollback ne rend ces droits que si 095 n'est pas appliquée. Détection :
--     sans marqueur : privilèges par défaut de postgres sur les tables de public présents et sans TRUNCATE
--     pour PUBLIC, anon et authenticated ; ou, sans tels défauts, aucune autre relation de public avec
--     TRUNCATE pour anon ou authenticated (détail dans le rollback).
--     4d : trigger AFTER TRUNCATE qui trace dans pricing_param_audit tout TRUNCATE réussi.

BEGIN;

-- Durcissement 1a : écriture de zero_loss_guard réservée au super_admin -------------------------------------
CREATE OR REPLACE FUNCTION public.zero_loss_guard_settings_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_role text := current_setting('role', true);
  v_sub text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.key IS DISTINCT FROM 'zero_loss_guard' THEN RETURN NEW; END IF;
  ELSIF TG_OP = 'DELETE' THEN
    IF OLD.key IS DISTINCT FROM 'zero_loss_guard' THEN RETURN OLD; END IF;
  ELSE
    IF OLD.key IS DISTINCT FROM 'zero_loss_guard' AND NEW.key IS DISTINCT FROM 'zero_loss_guard' THEN RETURN NEW; END IF;
    -- Réécriture à l'identique (valeur, clé, description) : pas un changement.
    IF NEW.key IS NOT DISTINCT FROM OLD.key AND NEW.value IS NOT DISTINCT FROM OLD.value
       AND NEW.description IS NOT DISTINCT FROM OLD.description THEN
      RETURN NEW;
    END IF;
  END IF;

  -- Rôles de confiance : migrations, SQL Editor (postgres), serveur (service_role).
  IF v_role IS NULL OR v_role IN ('none', 'postgres', 'service_role', 'supabase_admin') THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  -- Rôles clients (authenticated, anon, autres) : super_admin actif identifié par le sub du JWT uniquement.
  IF v_role = 'authenticated' THEN
    v_sub := NULLIF(current_setting('request.jwt.claim.sub', true), '');
    IF v_sub IS NULL THEN
      BEGIN
        v_sub := NULLIF(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub';
      EXCEPTION WHEN others THEN
        v_sub := NULL;
      END;
    END IF;
    IF v_sub ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       AND EXISTS (SELECT 1 FROM public.admin_roles ar
                   WHERE ar.user_id = v_sub::uuid AND ar.role = 'super_admin' AND ar.is_active IS TRUE) THEN
      IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
      RETURN NEW;
    END IF;
  END IF;

  RAISE EXCEPTION 'zero_loss_guard_super_admin_only'
    USING ERRCODE = '42501',
          DETAIL = format('role=%s op=%s', v_role, TG_OP),
          HINT = 'Seul un super_admin peut modifier platform_settings.zero_loss_guard.';
END;
$function$;

REVOKE ALL ON FUNCTION public.zero_loss_guard_settings_guard() FROM PUBLIC, anon, authenticated;

-- Durcissement 1b : trace de chaque changement de zero_loss_guard dans pricing_param_audit ----------------
-- Même modèle que gwa_pricing_param_audit (089) : AFTER trigger, acteur = gwa.actor_id sinon sub du JWT.
CREATE OR REPLACE FUNCTION public.zero_loss_guard_settings_audit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_old jsonb := CASE WHEN TG_OP IN ('UPDATE', 'DELETE') THEN to_jsonb(OLD) END;
  v_new jsonb := CASE WHEN TG_OP IN ('INSERT', 'UPDATE') THEN to_jsonb(NEW) END;
  v_actor text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.key IS DISTINCT FROM 'zero_loss_guard' THEN RETURN NULL; END IF;
  ELSIF TG_OP = 'DELETE' THEN
    IF OLD.key IS DISTINCT FROM 'zero_loss_guard' THEN RETURN NULL; END IF;
  ELSE
    IF OLD.key IS DISTINCT FROM 'zero_loss_guard' AND NEW.key IS DISTINCT FROM 'zero_loss_guard' THEN RETURN NULL; END IF;
    IF (v_old - 'updated_at' - 'updated_by') = (v_new - 'updated_at' - 'updated_by') THEN RETURN NULL; END IF;
  END IF;

  IF current_setting('role', true) = 'authenticated' THEN
    -- rôle client : le sub du JWT seulement (gwa.actor_id est réglable par la session).
    v_actor := NULLIF(current_setting('request.jwt.claim.sub', true), '');
  ELSE
    v_actor := COALESCE(NULLIF(current_setting('gwa.actor_id', true), ''), NULLIF(current_setting('request.jwt.claim.sub', true), ''));
  END IF;
  IF v_actor IS NULL THEN
    BEGIN
      v_actor := NULLIF(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub';
    EXCEPTION WHEN others THEN
      v_actor := NULL;
    END;
  END IF;
  IF v_actor IS NULL OR v_actor !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    v_actor := NULL;
  END IF;

  INSERT INTO public.pricing_param_audit (table_name, row_key, action, old_value, new_value, actor_id, db_role)
  VALUES ('platform_settings', 'zero_loss_guard', TG_OP, v_old, v_new, v_actor::uuid,
          COALESCE(NULLIF(current_setting('role', true), 'none'), session_user::text));
  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION public.zero_loss_guard_settings_audit() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_zero_loss_guard_settings_guard ON public.platform_settings;
CREATE TRIGGER trg_zero_loss_guard_settings_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.platform_settings
  FOR EACH ROW EXECUTE FUNCTION public.zero_loss_guard_settings_guard();

DROP TRIGGER IF EXISTS trg_zero_loss_guard_settings_audit ON public.platform_settings;
CREATE TRIGGER trg_zero_loss_guard_settings_audit
  AFTER INSERT OR UPDATE OR DELETE ON public.platform_settings
  FOR EACH ROW EXECUTE FUNCTION public.zero_loss_guard_settings_audit();

-- Durcissement 4 : TRUNCATE de platform_settings fermé aux rôles clients -------------------------------------
-- 4a. Mémoire des droits TRUNCATE d'origine (et du commentaire de table d'origine), écrite une seule fois :
--     une réapplication de 094 ne doit pas mémoriser l'état déjà révoqué. Lue par le rollback.
DO $do$
DECLARE
  c_mark constant text := '[094 truncate_acl ';
  v_comment text := obj_description('public.platform_settings'::regclass, 'pg_class');
  v_acl jsonb;
  v_others boolean;
BEGIN
  IF v_comment IS NULL OR position(c_mark in v_comment) = 0 THEN
    SELECT COALESCE(jsonb_agg(DISTINCT g.grantee ORDER BY g.grantee), '[]'::jsonb) INTO v_acl
    FROM information_schema.role_table_grants g
    WHERE g.table_schema = 'public' AND g.table_name = 'platform_settings' AND g.privilege_type = 'TRUNCATE'
      AND g.grantee IN ('PUBLIC', 'anon', 'authenticated');
    -- Une autre relation de public accorde-t-elle encore TRUNCATE à anon/authenticated ? (lu par le rollback
    -- pour détecter 095 quand il n'y a pas de privilèges par défaut sur les tables)
    SELECT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                   WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
                     AND c.oid <> 'public.platform_settings'::regclass
                     AND (has_table_privilege('anon', c.oid, 'TRUNCATE')
                          OR has_table_privilege('authenticated', c.oid, 'TRUNCATE'))) INTO v_others;
    EXECUTE format('COMMENT ON TABLE public.platform_settings IS %L',
      COALESCE(v_comment || E'\n', '') || c_mark
      || jsonb_build_object('grantees', v_acl, 'comment', v_comment, 'others_truncate', v_others)::text || ']');
  END IF;
END
$do$;

-- 4b. Plus de TRUNCATE pour les rôles clients.
REVOKE TRUNCATE ON TABLE public.platform_settings FROM PUBLIC, anon, authenticated;

-- 4c. Trigger d'instruction : refuse TRUNCATE sauf aux rôles de confiance (même liste que la garde du drapeau).
CREATE OR REPLACE FUNCTION public.zero_loss_guard_settings_no_truncate()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_role text := current_setting('role', true);
BEGIN
  -- Rôles de confiance : migrations, SQL Editor (postgres), serveur (service_role).
  IF v_role IS NULL OR v_role IN ('none', 'postgres', 'service_role', 'supabase_admin') THEN
    RETURN NULL;
  END IF;
  RAISE EXCEPTION 'zero_loss_guard_truncate_forbidden'
    USING ERRCODE = '42501',
          DETAIL = format('role=%s op=%s', v_role, TG_OP),
          HINT = 'TRUNCATE de public.platform_settings réservé aux rôles de confiance (094).';
END;
$function$;

REVOKE ALL ON FUNCTION public.zero_loss_guard_settings_no_truncate() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_zero_loss_guard_settings_no_truncate ON public.platform_settings;
CREATE TRIGGER trg_zero_loss_guard_settings_no_truncate
  BEFORE TRUNCATE ON public.platform_settings
  FOR EACH STATEMENT EXECUTE FUNCTION public.zero_loss_guard_settings_no_truncate();

-- 4d. Trace d'un TRUNCATE réussi (rôles de confiance : service_role, postgres) dans pricing_param_audit.
--     pricing_param_audit.action n'accepte que INSERT, UPDATE, DELETE (089) : la contrainte est élargie à
--     'TRUNCATE' (même nom de contrainte conservé). Le rollback la rétablit si aucune ligne TRUNCATE n'existe.
DO $do$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT c.conname
    FROM pg_constraint c
    WHERE c.conrelid = 'public.pricing_param_audit'::regclass AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) LIKE '%action%'
      AND pg_get_constraintdef(c.oid) NOT LIKE '%TRUNCATE%'
  LOOP
    EXECUTE format('ALTER TABLE public.pricing_param_audit DROP CONSTRAINT %I', r.conname);
    EXECUTE format('ALTER TABLE public.pricing_param_audit ADD CONSTRAINT %I CHECK (action IN (''INSERT'', ''UPDATE'', ''DELETE'', ''TRUNCATE''))', r.conname);
  END LOOP;
END
$do$;

CREATE OR REPLACE FUNCTION public.zero_loss_guard_settings_truncate_audit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_actor text;
BEGIN
  IF current_setting('role', true) = 'authenticated' THEN
    v_actor := NULLIF(current_setting('request.jwt.claim.sub', true), '');
  ELSE
    v_actor := COALESCE(NULLIF(current_setting('gwa.actor_id', true), ''), NULLIF(current_setting('request.jwt.claim.sub', true), ''));
  END IF;
  IF v_actor IS NULL THEN
    BEGIN
      v_actor := NULLIF(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub';
    EXCEPTION WHEN others THEN
      v_actor := NULL;
    END;
  END IF;
  IF v_actor IS NULL OR v_actor !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    v_actor := NULL;
  END IF;

  INSERT INTO public.pricing_param_audit (table_name, row_key, action, old_value, new_value, actor_id, db_role)
  VALUES ('platform_settings', '*', 'TRUNCATE', NULL,
          jsonb_build_object('session_user', session_user::text, 'current_user', current_user::text),
          v_actor::uuid,
          COALESCE(NULLIF(current_setting('role', true), 'none'), session_user::text));
  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION public.zero_loss_guard_settings_truncate_audit() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_zero_loss_guard_settings_truncate_audit ON public.platform_settings;
CREATE TRIGGER trg_zero_loss_guard_settings_truncate_audit
  AFTER TRUNCATE ON public.platform_settings
  FOR EACH STATEMENT EXECUTE FUNCTION public.zero_loss_guard_settings_truncate_audit();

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
SET search_path = public, pg_temp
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
  v_payout_cfg jsonb;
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

  -- Durcissement 3 : un coût de payout absent ou NULL n'est jamais compté 0.
  SELECT value INTO v_payout_cfg FROM public.platform_settings WHERE key = 'payout_fee_cost';
  IF NOT FOUND OR v_payout_cfg IS NULL OR NOT (
       jsonb_typeof(v_payout_cfg) = 'number'
       OR (jsonb_typeof(v_payout_cfg) = 'string' AND (v_payout_cfg #>> '{}') ~ '^[0-9]+$')) THEN
    RAISE EXCEPTION 'zero_loss_payout_fee_missing'
      USING ERRCODE = 'P0001',
            DETAIL = 'platform_settings.payout_fee_cost absent, NULL ou non numérique',
            HINT = 'Renseigner platform_settings.payout_fee_cost avant de créer des commandes (platform_settings.zero_loss_guard allumé).';
  END IF;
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
