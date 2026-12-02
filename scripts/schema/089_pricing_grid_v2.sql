-- 089 : grille tarifaire v2, versionnée et paramétrable par pays (règle livrée DÉSACTIVÉE).
-- AUCUN PRIX NE CHANGE : platform_settings.franchise_surplus_mode reste 'legacy' et la version v2 de la CI est
-- créée en 'draft' (sans date d'effet). Le mode 'grid' n'est lu que si la clé vaut exactement "grid" ET qu'une
-- version 'active' est en vigueur (effective_from <= date du devis) pour le pays. Activation séparée :
-- scripts/schema/activation/089_activation_grid.sql (date d'effet en paramètre). En legacy et
-- commission_minus_1pt, gwa_quote_pricing renvoie des devis identiques à l'octet près
-- (scripts/schema/tests/089_grid.pglite.mjs).
--
-- Décision de Yao (2/12, 11:09), relayée par le Coordinator :
--   - paliers inchangés (abonnement, taux, seuils de franchise copiés à l'identique de pricing_plans) ; frais acheteur 250 F ;
--   - plafonds fixes de franchise supprimés en mode grid ;
--   - au-delà du seuil de franchise : taux du palier inférieur (Graine 8 %, Pousse 7 %, Récolte 6 %,
--     Coopérative 6 %, Union 5 %), Fédération au plancher ; plancher par version strictement > 4,5 % (CHECK) ;
--   - seuils de bascule mensuels = écart d'abonnement / écart de taux (300 000, 500 000, 1 200 000),
--     stockés et vérifiés par gwa_pricing_grid_check ;
--   - Fédération « sur devis » (quote_only) : attribuée par un admin actif, jamais en libre-service ;
--   - chaque modification de paramètre est journalisée (pricing_param_audit, triggers).
--
-- Modèle (compatible avec un futur registre de paramètres versionné par pays, lot A) :
--   pricing_country_settings (pays : devise, alias de profiles.country, actif)
--     └─ pricing_grid_versions (UNIQUE pays + version ; statut draft / active / retired ; effective_from ;
--        une seule version active par pays et par date d'effet ; en vigueur = la version active la plus
--        récente dont effective_from <= date du devis)
--          └─ pricing_grid_tiers (paliers de la version ; plan_code = pricing_plans.code)
--   Aucune clé de pays ou de version en dur dans le code : tout est résolu par les données.
--
-- Additif : 4 tables, 4 fonctions, 6 triggers, 1 clé platform_settings ; gwa_quote_pricing remplacée
-- (même signature, langage, volatilité, SECURITY DEFINER, search_path ; CREATE OR REPLACE garde
-- EXECUTE : postgres et service_role). Aucune table existante modifiée, aucun GRANT anon/authenticated.
-- Rollback : 089_pricing_grid_v2.rollback.sql (fonction 088 exacte, refusé si le mode vaut 'grid').

-- 1. Pays, versions de grille, paliers ------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.pricing_country_settings (
  country_code TEXT PRIMARY KEY CHECK (country_code ~ '^[A-Z]{2}$'),
  currency_code TEXT NOT NULL CHECK (currency_code ~ '^[A-Z]{3}$'),
  -- Valeurs libres de profiles.country reconnues pour ce pays (minuscules, apostrophe droite).
  country_aliases TEXT[] NOT NULL DEFAULT '{}',
  is_active BOOLEAN NOT NULL DEFAULT FALSE,
  note TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.pricing_grid_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  country_code TEXT NOT NULL REFERENCES public.pricing_country_settings(country_code),
  version INTEGER NOT NULL CHECK (version > 0),
  label TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'retired')),
  effective_from TIMESTAMPTZ,
  buyer_service_fee_fixed INTEGER NOT NULL CHECK (buyer_service_fee_fixed >= 0),
  buyer_service_fee_rate NUMERIC(7,6) NOT NULL DEFAULT 0 CHECK (buyer_service_fee_rate >= 0 AND buyer_service_fee_rate < 1),
  -- Plancher du taux de surplus : strictement au-dessus de 4,5 % (coût Mobile Money de référence S2).
  surplus_floor NUMERIC(7,6) NOT NULL CONSTRAINT pricing_grid_versions_surplus_floor_check CHECK (surplus_floor > 0.045 AND surplus_floor < 1),
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT pricing_grid_versions_country_version_key UNIQUE (country_code, version),
  CONSTRAINT pricing_grid_versions_active_dated CHECK (status <> 'active' OR effective_from IS NOT NULL)
);
-- Une seule version active par pays et par date d'effet.
CREATE UNIQUE INDEX IF NOT EXISTS pricing_grid_versions_one_active_per_date
  ON public.pricing_grid_versions (country_code, effective_from) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS public.pricing_grid_tiers (
  grid_version_id UUID NOT NULL REFERENCES public.pricing_grid_versions(id) ON DELETE CASCADE,
  plan_code TEXT NOT NULL,                                   -- = pricing_plans.code
  target TEXT NOT NULL CHECK (target IN ('producer', 'cooperative')),
  rank SMALLINT NOT NULL CHECK (rank > 0),                   -- ordre dans l'échelle (1 = entrée)
  monthly_fee INTEGER CHECK (monthly_fee IS NULL OR monthly_fee >= 0),            -- NULL = sur devis
  base_rate NUMERIC(7,6) NOT NULL CHECK (base_rate > 0 AND base_rate < 1),        -- taux de l'offre
  franchise_threshold INTEGER CHECK (franchise_threshold IS NULL OR franchise_threshold > 0), -- NULL = taux de l'offre sur tout le panier
  surplus_rate NUMERIC(7,6) CHECK (surplus_rate IS NULL OR (surplus_rate > 0 AND surplus_rate <= base_rate)), -- NULL = plancher de la version
  switch_to_plan_code TEXT,
  switch_threshold INTEGER CHECK (switch_threshold IS NULL OR switch_threshold > 0),
  quote_only BOOLEAN NOT NULL DEFAULT FALSE,                 -- attribuée par un admin, jamais en libre-service
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (grid_version_id, plan_code),
  UNIQUE (grid_version_id, target, rank),
  CHECK ((switch_to_plan_code IS NULL) = (switch_threshold IS NULL))
);

-- 2. Journal de chaque modification de paramètre (qui, quand, avant, après) ------------------------------
CREATE TABLE IF NOT EXISTS public.pricing_param_audit (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  table_name TEXT NOT NULL,
  row_key TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('INSERT', 'UPDATE', 'DELETE')),
  old_value JSONB,
  new_value JSONB,
  actor_id UUID,                                             -- gwa.actor_id, sinon sub du JWT ; NULL = SQL direct
  db_role TEXT NOT NULL,                                     -- current_user (postgres, service_role…)
  changed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS pricing_param_audit_changed_at_idx ON public.pricing_param_audit (changed_at DESC);

ALTER TABLE public.pricing_country_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pricing_grid_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pricing_grid_tiers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pricing_param_audit ENABLE ROW LEVEL SECURITY;
-- Aucune policy : anon et authenticated n'ont aucun accès (les privilèges par défaut de Supabase sont retirés).
REVOKE ALL ON public.pricing_country_settings, public.pricing_grid_versions, public.pricing_grid_tiers, public.pricing_param_audit FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON public.pricing_country_settings, public.pricing_grid_versions, public.pricing_grid_tiers, public.pricing_param_audit FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON public.pricing_country_settings, public.pricing_grid_versions, public.pricing_grid_tiers, public.pricing_param_audit FROM authenticated';
  END IF;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.pricing_country_settings, public.pricing_grid_versions, public.pricing_grid_tiers TO service_role;
GRANT SELECT ON public.pricing_param_audit TO service_role;   -- lecture seule : écrit par trigger uniquement

CREATE OR REPLACE FUNCTION public.gwa_pricing_param_audit()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_old JSONB := CASE WHEN TG_OP IN ('UPDATE', 'DELETE') THEN to_jsonb(OLD) END;
  v_new JSONB := CASE WHEN TG_OP IN ('INSERT', 'UPDATE') THEN to_jsonb(NEW) END;
  v_row JSONB := COALESCE(v_new, v_old);
  v_key TEXT;
  v_actor TEXT;
BEGIN
  IF TG_TABLE_NAME = 'platform_settings' AND (v_row->>'key') NOT IN ('franchise_surplus_mode', 'franchise_surplus_rate', 'buyer_service_fee_fixed', 'pricing_default_country') THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' AND (v_old - 'updated_at') = (v_new - 'updated_at') THEN
    RETURN NULL;
  END IF;
  v_key := CASE TG_TABLE_NAME
    WHEN 'pricing_grid_tiers' THEN COALESCE((SELECT g.country_code || ':v' || g.version FROM public.pricing_grid_versions g WHERE g.id = (v_row->>'grid_version_id')::uuid), v_row->>'grid_version_id') || ':' || (v_row->>'plan_code')
    WHEN 'pricing_grid_versions' THEN (v_row->>'country_code') || ':v' || (v_row->>'version')
    WHEN 'pricing_country_settings' THEN v_row->>'country_code'
    WHEN 'platform_settings' THEN v_row->>'key'
    WHEN 'pricing_plans' THEN COALESCE(v_row->>'code', v_row->>'id')
    ELSE v_row->>'id' END;
  v_actor := COALESCE(NULLIF(current_setting('gwa.actor_id', TRUE), ''), NULLIF(current_setting('request.jwt.claim.sub', TRUE), ''));
  IF v_actor IS NULL THEN
    BEGIN
      v_actor := NULLIF(current_setting('request.jwt.claims', TRUE), '')::jsonb->>'sub';
    EXCEPTION WHEN others THEN
      v_actor := NULL;
    END;
  END IF;
  IF v_actor !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    v_actor := NULL;
  END IF;
  INSERT INTO public.pricing_param_audit (table_name, row_key, action, old_value, new_value, actor_id, db_role)
  VALUES (TG_TABLE_NAME, v_key, TG_OP, v_old, v_new, v_actor::uuid, current_user::text);
  RETURN NULL;
END;
$$;

-- 3. Garde-fou : un taux de surplus n'est jamais sous le plancher de sa version ------------------------------
CREATE OR REPLACE FUNCTION public.gwa_pricing_floor_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF TG_TABLE_NAME = 'pricing_grid_tiers' THEN
    IF NEW.surplus_rate IS NOT NULL AND NEW.surplus_rate < (SELECT surplus_floor FROM public.pricing_grid_versions WHERE id = NEW.grid_version_id) THEN
      RAISE EXCEPTION 'pricing_surplus_below_floor: %', NEW.plan_code;
    END IF;
  ELSIF EXISTS (SELECT 1 FROM public.pricing_grid_tiers WHERE grid_version_id = NEW.id AND surplus_rate IS NOT NULL AND surplus_rate < NEW.surplus_floor) THEN
    RAISE EXCEPTION 'pricing_floor_above_surplus: % v%', NEW.country_code, NEW.version;
  END IF;
  RETURN NEW;
END;
$$;

-- 4. Pays de tarification d'un vendeur (profiles.country est un texte libre : 'ci', 'Côte d’Ivoire'…) -------
CREATE OR REPLACE FUNCTION public.gwa_pricing_country(p_raw TEXT)
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH n AS (SELECT lower(btrim(replace(COALESCE(p_raw, ''), '’', ''''))) AS v)
  SELECT COALESCE(
    (SELECT c.country_code FROM public.pricing_country_settings c, n
      WHERE c.is_active AND n.v <> '' AND (lower(c.country_code) = n.v OR n.v = ANY (c.country_aliases))
      ORDER BY c.country_code LIMIT 1),
    (SELECT value #>> '{}' FROM public.platform_settings WHERE key = 'pricing_default_country' AND jsonb_typeof(value) = 'string')
  );
$$;

-- 5. Contrôle d'une version de grille avant activation (bloquant dans le script d'activation) -----------------
CREATE OR REPLACE FUNCTION public.gwa_pricing_grid_check(p_country TEXT, p_version INTEGER)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_cs public.pricing_country_settings%ROWTYPE;
  v_gv public.pricing_grid_versions%ROWTYPE;
  v_errors TEXT[] := '{}';
  v_warnings TEXT[] := '{}';
  v_tiers JSONB := '[]'::jsonb;
  r RECORD;
  v_next public.pricing_grid_tiers%ROWTYPE;
  v_computed NUMERIC;
  v_eff NUMERIC;
BEGIN
  SELECT * INTO v_cs FROM public.pricing_country_settings WHERE country_code = p_country;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', FALSE, 'errors', jsonb_build_array('pays absent'));
  END IF;
  SELECT * INTO v_gv FROM public.pricing_grid_versions WHERE country_code = p_country AND version = p_version;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', FALSE, 'errors', jsonb_build_array('version absente'));
  END IF;
  IF NOT v_cs.is_active THEN v_errors := array_append(v_errors, 'pays inactif'::text); END IF;
  FOR r IN SELECT p.code FROM public.pricing_plans p WHERE p.is_active AND NOT EXISTS (
      SELECT 1 FROM public.pricing_grid_tiers t WHERE t.grid_version_id = v_gv.id AND t.plan_code = p.code) LOOP
    v_errors := array_append(v_errors, ('offre active sans palier : ' || r.code)::text);
  END LOOP;
  FOR r IN SELECT t.*, p.commission_rate AS plan_rate, p.target AS plan_target FROM public.pricing_grid_tiers t
      LEFT JOIN public.pricing_plans p ON p.code = t.plan_code WHERE t.grid_version_id = v_gv.id ORDER BY t.target, t.rank LOOP
    IF r.plan_rate IS NULL THEN v_errors := array_append(v_errors, ('palier sans offre : ' || r.plan_code)::text); END IF;
    IF r.plan_target IS DISTINCT FROM r.target THEN v_errors := array_append(v_errors, ('cible différente de l''offre : ' || r.plan_code)::text); END IF;
    IF r.plan_rate IS NOT NULL AND r.plan_rate <> r.base_rate THEN v_warnings := array_append(v_warnings, ('taux différent de pricing_plans : ' || r.plan_code)::text); END IF;
    v_eff := GREATEST(COALESCE(r.surplus_rate, v_gv.surplus_floor), v_gv.surplus_floor);
    IF v_eff > r.base_rate THEN v_errors := array_append(v_errors, ('surplus effectif au-dessus du taux de l''offre : ' || r.plan_code)::text); END IF;
    IF r.quote_only AND r.monthly_fee IS NOT NULL THEN v_warnings := array_append(v_warnings, ('offre sur devis avec abonnement fixe : ' || r.plan_code)::text); END IF;
    v_computed := NULL;
    IF r.switch_to_plan_code IS NOT NULL THEN
      SELECT * INTO v_next FROM public.pricing_grid_tiers WHERE grid_version_id = v_gv.id AND plan_code = r.switch_to_plan_code;
      IF NOT FOUND THEN
        v_errors := array_append(v_errors, ('bascule vers un palier absent : ' || r.plan_code)::text);
      ELSIF v_next.target <> r.target OR v_next.rank <= r.rank THEN
        v_errors := array_append(v_errors, ('bascule hors échelle : ' || r.plan_code)::text);
      ELSIF v_next.quote_only THEN
        v_errors := array_append(v_errors, ('bascule automatique vers une offre sur devis : ' || r.plan_code)::text);
      ELSIF v_next.base_rate >= r.base_rate OR r.monthly_fee IS NULL OR v_next.monthly_fee IS NULL THEN
        v_errors := array_append(v_errors, ('bascule non calculable : ' || r.plan_code)::text);
      ELSE
        v_computed := ROUND((v_next.monthly_fee - r.monthly_fee) / (r.base_rate - v_next.base_rate));
        IF abs(v_computed - r.switch_threshold) > 1 THEN
          v_errors := array_append(v_errors, ('seuil de bascule ≠ abonnement / écart de taux : ' || r.plan_code)::text);
        END IF;
      END IF;
    END IF;
    v_tiers := v_tiers || jsonb_build_object('plan_code', r.plan_code, 'surplus_effective', v_eff, 'switch_threshold', r.switch_threshold, 'switch_computed', v_computed);
  END LOOP;
  FOR r IN SELECT a.plan_code AS lo, b.plan_code AS hi FROM public.pricing_grid_tiers a JOIN public.pricing_grid_tiers b
      ON b.grid_version_id = a.grid_version_id AND b.target = a.target AND b.rank = a.rank + 1
      WHERE a.grid_version_id = v_gv.id AND b.base_rate >= a.base_rate LOOP
    v_errors := array_append(v_errors, ('taux non décroissant : ' || r.lo || ' → ' || r.hi)::text);
  END LOOP;
  RETURN jsonb_build_object('ok', cardinality(v_errors) = 0, 'country_code', p_country, 'version', v_gv.version, 'status', v_gv.status,
    'surplus_floor', v_gv.surplus_floor, 'errors', to_jsonb(v_errors), 'warnings', to_jsonb(v_warnings), 'tiers', v_tiers);
END;
$$;

REVOKE ALL ON FUNCTION public.gwa_pricing_param_audit() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.gwa_pricing_floor_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.gwa_pricing_country(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.gwa_pricing_grid_check(TEXT, INTEGER) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.gwa_pricing_param_audit(), public.gwa_pricing_floor_guard(), public.gwa_pricing_country(TEXT), public.gwa_pricing_grid_check(TEXT, INTEGER) FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.gwa_pricing_param_audit(), public.gwa_pricing_floor_guard(), public.gwa_pricing_country(TEXT), public.gwa_pricing_grid_check(TEXT, INTEGER) FROM authenticated';
  END IF;
END $$;
GRANT EXECUTE ON FUNCTION public.gwa_pricing_country(TEXT), public.gwa_pricing_grid_check(TEXT, INTEGER) TO service_role;

DROP TRIGGER IF EXISTS pricing_grid_tiers_floor_guard ON public.pricing_grid_tiers;
CREATE TRIGGER pricing_grid_tiers_floor_guard BEFORE INSERT OR UPDATE ON public.pricing_grid_tiers
  FOR EACH ROW EXECUTE FUNCTION public.gwa_pricing_floor_guard();
DROP TRIGGER IF EXISTS pricing_grid_versions_floor_guard ON public.pricing_grid_versions;
CREATE TRIGGER pricing_grid_versions_floor_guard BEFORE UPDATE OF surplus_floor ON public.pricing_grid_versions
  FOR EACH ROW EXECUTE FUNCTION public.gwa_pricing_floor_guard();

DROP TRIGGER IF EXISTS pricing_country_settings_audit ON public.pricing_country_settings;
CREATE TRIGGER pricing_country_settings_audit AFTER INSERT OR UPDATE OR DELETE ON public.pricing_country_settings
  FOR EACH ROW EXECUTE FUNCTION public.gwa_pricing_param_audit();
DROP TRIGGER IF EXISTS pricing_grid_versions_audit ON public.pricing_grid_versions;
CREATE TRIGGER pricing_grid_versions_audit AFTER INSERT OR UPDATE OR DELETE ON public.pricing_grid_versions
  FOR EACH ROW EXECUTE FUNCTION public.gwa_pricing_param_audit();
DROP TRIGGER IF EXISTS pricing_grid_tiers_audit ON public.pricing_grid_tiers;
CREATE TRIGGER pricing_grid_tiers_audit AFTER INSERT OR UPDATE OR DELETE ON public.pricing_grid_tiers
  FOR EACH ROW EXECUTE FUNCTION public.gwa_pricing_param_audit();
DROP TRIGGER IF EXISTS platform_settings_pricing_audit ON public.platform_settings;
CREATE TRIGGER platform_settings_pricing_audit AFTER INSERT OR UPDATE OR DELETE ON public.platform_settings
  FOR EACH ROW EXECUTE FUNCTION public.gwa_pricing_param_audit();
DROP TRIGGER IF EXISTS pricing_plans_param_audit ON public.pricing_plans;
CREATE TRIGGER pricing_plans_param_audit AFTER INSERT OR UPDATE OR DELETE ON public.pricing_plans
  FOR EACH ROW EXECUTE FUNCTION public.gwa_pricing_param_audit();

-- 6. Côte d'Ivoire (XOF), version 2 « v2 » en BROUILLON : copiée de pricing_plans à l'identique ---------------
--    (abonnements, taux, seuils de franchise de la prod), surplus et bascules de la décision du 2/12.
INSERT INTO public.platform_settings (key, value, description)
VALUES ('pricing_default_country', '"CI"'::jsonb, 'Pays de tarification par défaut (mode grid) si profiles.country est vide ou inconnu')
ON CONFLICT (key) DO NOTHING;

INSERT INTO public.pricing_country_settings (country_code, currency_code, country_aliases, is_active, note)
VALUES ('CI', 'XOF', ARRAY['ci', 'civ', 'côte d''ivoire', 'cote d''ivoire', 'côte-d''ivoire', 'ivory coast'], TRUE, 'Côte d''Ivoire')
ON CONFLICT (country_code) DO NOTHING;

INSERT INTO public.pricing_grid_versions (country_code, version, label, status, effective_from, buyer_service_fee_fixed, buyer_service_fee_rate, surplus_floor, note)
SELECT 'CI', 2, 'v2', 'draft', NULL,
  (SELECT CASE WHEN jsonb_typeof(value) = 'number' THEN (value #>> '{}')::integer END FROM public.platform_settings WHERE key = 'buyer_service_fee_fixed'),
  0, 0.05,
  'Décision du 2/12/2026 11:09. Plancher 5 % (> 4,5 %, coût Mobile Money S2 + 0,5 pt). v1 = grille historique (legacy).'
ON CONFLICT (country_code, version) DO NOTHING;

INSERT INTO public.pricing_grid_tiers (grid_version_id, plan_code, target, rank, monthly_fee, base_rate, franchise_threshold, surplus_rate, switch_to_plan_code, switch_threshold, quote_only)
SELECT g.id, p.code, p.target, d.rank,
  CASE WHEN d.quote_only THEN NULL ELSE p.monthly_fee END,
  p.commission_rate,
  NULLIF(p.franchise_threshold, 0),
  d.surplus_rate, d.switch_to, d.switch_threshold, d.quote_only
FROM (VALUES
  ('FREE',            1, 0.08::numeric, 'STARTER',  300000, FALSE),
  ('STARTER',         2, 0.07::numeric, 'PRO',      500000, FALSE),
  ('PRO',             3, 0.06::numeric, NULL,         NULL, FALSE),
  ('COOP_START',      1, 0.06::numeric, 'COOP_PRO', 1200000, FALSE),
  ('COOP_PRO',        2, 0.05::numeric, NULL,         NULL, FALSE),
  ('COOP_ENTERPRISE', 3, NULL::numeric, NULL,         NULL, TRUE)   -- Fédération : surplus = plancher de la version
) AS d(code, rank, surplus_rate, switch_to, switch_threshold, quote_only)
JOIN public.pricing_plans p ON p.code = d.code
JOIN public.pricing_grid_versions g ON g.country_code = 'CI' AND g.version = 2
ON CONFLICT (grid_version_id, plan_code) DO NOTHING;

-- 7. gwa_quote_pricing : 3e valeur du mode, 'grid'. Bloc historique strictement inchangé. ----------------------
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
$$;

-- Contrôles : version CI v2 cohérente et en brouillon, mode toujours legacy.
DO $$
BEGIN
  IF (SELECT value FROM public.platform_settings WHERE key = 'franchise_surplus_mode') IS DISTINCT FROM '"legacy"'::jsonb THEN
    RAISE EXCEPTION '089 : franchise_surplus_mode doit rester legacy';
  END IF;
  IF (SELECT buyer_service_fee_fixed FROM public.pricing_grid_versions WHERE country_code = 'CI' AND version = 2) IS NULL THEN
    RAISE EXCEPTION '089 : frais acheteur CI non lus';
  END IF;
  IF NOT (public.gwa_pricing_grid_check('CI', 2)->>'ok')::boolean THEN
    RAISE EXCEPTION '089 : grille CI v2 incohérente : %', public.gwa_pricing_grid_check('CI', 2);
  END IF;
END $$;
