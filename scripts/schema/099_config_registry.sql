-- 099 — Lot A (#104) : socle de configuration.
-- Registre de paramètres versionné par pays avec date d'effet, règles de drapeaux compatibles
-- OpenFeature, quatre yeux génériques (change_requests) et journaux append-only chaînés (SHA-256).
--
-- ADDITIVE : aucune table existante n'est modifiée (feature_flags reçoit seulement 2 lignes éteintes).
-- Aucun prix ni comportement ne change : l'application ne lit le registre que si le drapeau
-- « config_registry » est allumé (éteint par défaut). Les valeurs de platform_settings sont copiées
-- À L'IDENTIQUE (même jsonb), platform_settings reste la source lue tant que le drapeau est éteint.
-- Hors périmètre : wallet (lib/wallet, 065/079, 082), affacturage (D7/D8), D2. Les drapeaux
-- wallet, internal_wallet, factoring, profile_deletion et zero_loss_guard sont VERROUILLÉS :
-- aucune règle ne peut les allumer (trigger) et gwa_flag_enabled renvoie leur valeur actuelle.
-- NON APPLIQUÉE EN PROD : go écrit de Yao requis.
-- Rollback : 099_config_registry.rollback.sql. Vérification : tests/099_config_registry_verify.sql.

BEGIN;

-- 1. Drapeaux du lot A, éteints. (Pas d'ON CONFLICT : l'unicité de feature_flags.name n'est pas garantie par un script du repo.)
INSERT INTO public.feature_flags (name, is_active_public, is_active_beta, description)
SELECT v.name, false, false, v.description
  FROM (VALUES
    ('config_registry', '099 : registre de paramètres, règles de drapeaux et quatre yeux (lot A). Éteint = comportement actuel.'),
    ('maintenance_mode', '099 : coupe-circuit global lu par le proxy (D5). Éteint = site normal.')
  ) AS v(name, description)
 WHERE NOT EXISTS (SELECT 1 FROM public.feature_flags f WHERE f.name = v.name);

-- 2. Pays (ISO 3166-1, ISO 4217, BCP 47, IANA, E.164). Import depuis country_configs (CI).
CREATE TABLE public.countries (
  code char(2) PRIMARY KEY CHECK (code ~ '^[A-Z]{2}$'),
  name_fr text NOT NULL,
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  currency_minor_units smallint NOT NULL DEFAULT 0 CHECK (currency_minor_units BETWEEN 0 AND 4),
  locale text NOT NULL,
  timezone text NOT NULL,
  phone_prefix text NOT NULL CHECK (phone_prefix ~ '^\+[1-9][0-9]{0,3}$'),
  payment_providers text[] NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'pilot', 'live', 'suspended')),
  regulatory jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(regulatory) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO public.countries (code, name_fr, currency, currency_minor_units, locale, timezone, phone_prefix, payment_providers, status, regulatory)
SELECT 'CI', 'Côte d''Ivoire', cc.currency, 0, 'fr-CI', 'Africa/Abidjan', '+225', ARRAY[cc.payment_provider],
       CASE WHEN cc.is_active THEN 'live' ELSE 'draft' END,
       '{"wallet_allowed": false, "factoring_mode": "partner_only", "data_authority": "ARTCI"}'::jsonb
  FROM public.country_configs cc
 WHERE cc.country_code = 'CI';

-- 3. Quatre yeux génériques.
CREATE TABLE public.change_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CONSTRAINT change_requests_kind_check CHECK (kind IN ('config_parameter_value', 'feature_flag_rule')),
  target_id text NOT NULL CHECK (length(target_id) BETWEEN 1 AND 200),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 3 AND 500),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled', 'applied', 'failed')),
  requested_by uuid NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  decided_by uuid,
  decided_at timestamptz,
  decision_reason text CHECK (decision_reason IS NULL OR length(btrim(decision_reason)) BETWEEN 3 AND 500),
  applied_at timestamptz,
  apply_result jsonb,
  CONSTRAINT change_requests_four_eyes CHECK (status IN ('pending', 'cancelled') OR (decided_by IS NOT NULL AND decided_by <> requested_by)),
  CONSTRAINT change_requests_reject_reason CHECK (status <> 'rejected' OR decision_reason IS NOT NULL)
);
CREATE UNIQUE INDEX change_requests_one_open ON public.change_requests (kind, target_id) WHERE status IN ('pending', 'approved');
CREATE INDEX change_requests_status_idx ON public.change_requests (status, requested_at DESC);

-- 4. Registre de paramètres.
CREATE TABLE public.config_parameters (
  key text PRIMARY KEY CHECK (key ~ '^[a-z][a-z0-9_]*([.][a-z0-9_]+)+$'),
  domain text NOT NULL CHECK (domain IN ('pricing', 'payment', 'payout', 'scg', 'kyc', 'catalog', 'sla', 'limits', 'content', 'country', 'ops')),
  value_schema jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(value_schema) = 'object'),
  unit text,
  scopes text[] NOT NULL DEFAULT '{}' CHECK (scopes <@ ARRAY['country', 'plan_code', 'user_type']::text[]),
  sensitivity text NOT NULL DEFAULT 'sensitive' CHECK (sensitivity IN ('normal', 'sensitive', 'regulated')),
  default_value jsonb,
  legacy_source text,
  owner text,
  description_fr text NOT NULL,
  description_en text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.config_parameter_values (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  key text NOT NULL REFERENCES public.config_parameters (key),
  country_code char(2) REFERENCES public.countries (code),
  scope jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(scope) = 'object'),
  value jsonb NOT NULL,
  version integer NOT NULL CHECK (version >= 1),
  effective_from timestamptz NOT NULL,
  effective_to timestamptz,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'retired')),
  change_request_id uuid REFERENCES public.change_requests (id),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  closed_by uuid,
  closed_at timestamptz,
  CHECK (effective_to IS NULL OR effective_to > effective_from),
  CONSTRAINT config_parameter_values_version_unique UNIQUE NULLS NOT DISTINCT (key, country_code, scope, version)
);
CREATE INDEX config_parameter_values_lookup ON public.config_parameter_values (key, status, effective_from);

-- Catalogue initial : uniquement les clés platform_settings réellement lues par la tarification.
INSERT INTO public.config_parameters (key, domain, value_schema, unit, scopes, sensitivity, legacy_source, owner, description_fr) VALUES
  ('pricing.buyer_service_fee_fixed', 'pricing', '{"type": "integer", "minimum": 0, "maximum": 100000}', 'XOF_minor', '{country}', 'sensitive', 'platform_settings.buyer_service_fee_fixed', 'finance', 'Frais de service acheteur fixe par commande'),
  ('pricing.franchise_surplus_rate', 'pricing', '{"type": "number", "minimum": 0, "maximum": 1}', 'ratio', '{country}', 'sensitive', 'platform_settings.franchise_surplus_rate', 'finance', 'Taux de surplus au-delà de la franchise'),
  ('pricing.franchise_surplus_mode', 'pricing', '{"type": "string", "enum": ["legacy", "commission_minus_1pt", "grid"]}', NULL, '{country}', 'regulated', 'platform_settings.franchise_surplus_mode', 'finance', 'Mode de calcul du surplus (088/089)'),
  ('payout.fee_cost', 'payout', '{"type": "integer", "minimum": 0, "maximum": 100000}', 'XOF_minor', '{country}', 'sensitive', 'platform_settings.payout_fee_cost', 'finance', 'Coût d''un versement');

-- Import À L'IDENTIQUE (jsonb copié tel quel, portée globale, version 1). Fait avant la pose des triggers.
INSERT INTO public.config_parameter_values (key, country_code, scope, value, version, effective_from, status)
SELECT m.key, NULL, '{}'::jsonb, ps.value, 1, '2000-01-01 00:00:00+00'::timestamptz, 'active'
  FROM (VALUES
    ('pricing.buyer_service_fee_fixed', 'buyer_service_fee_fixed'),
    ('pricing.franchise_surplus_rate', 'franchise_surplus_rate'),
    ('pricing.franchise_surplus_mode', 'franchise_surplus_mode'),
    ('payout.fee_cost', 'payout_fee_cost')
  ) AS m(key, legacy_key)
  JOIN public.platform_settings ps ON ps.key = m.legacy_key;

-- 5. Règles de drapeaux (OpenFeature : contexte d'évaluation, ciblage par priorité, seau déterministe).
CREATE TABLE public.feature_flag_rules (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  flag_key text NOT NULL,
  priority integer NOT NULL DEFAULT 100,
  country_code char(2) REFERENCES public.countries (code),
  user_types text[],
  admin_roles text[],
  audience text NOT NULL DEFAULT 'all' CHECK (audience IN ('all', 'beta', 'internal', 'test', 'allowlist')),
  allowlist uuid[],
  rollout_percent smallint NOT NULL DEFAULT 100 CHECK (rollout_percent BETWEEN 0 AND 100),
  enabled boolean NOT NULL,
  valid_from timestamptz NOT NULL DEFAULT now(),
  valid_to timestamptz,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'retired')),
  change_request_id uuid REFERENCES public.change_requests (id),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  retired_by uuid,
  retired_at timestamptz,
  CHECK (valid_to IS NULL OR valid_to > valid_from),
  CHECK (audience <> 'allowlist' OR coalesce(cardinality(allowlist), 0) > 0)
);
CREATE INDEX feature_flag_rules_lookup ON public.feature_flag_rules (flag_key, status, priority);

-- 6. Journaux append-only chaînés. id attribué APRÈS le verrou (chaîne = ordre des id).
CREATE SEQUENCE public.config_parameter_changes_seq;
CREATE SEQUENCE public.feature_flag_changes_seq;
CREATE SEQUENCE public.change_request_events_seq;

CREATE TABLE public.config_parameter_changes (
  id bigint PRIMARY KEY,
  created_at timestamptz NOT NULL,
  value_id bigint NOT NULL,
  key text NOT NULL,
  country_code text,
  scope jsonb NOT NULL,
  action text NOT NULL CHECK (action IN ('insert', 'close', 'retire')),
  before jsonb,
  after jsonb NOT NULL,
  actor_id uuid,
  change_request_id uuid,
  prev_hash text,
  hash text NOT NULL
);
CREATE TABLE public.feature_flag_changes (
  id bigint PRIMARY KEY,
  created_at timestamptz NOT NULL,
  rule_id bigint NOT NULL,
  flag_key text NOT NULL,
  action text NOT NULL CHECK (action IN ('insert', 'retire')),
  before jsonb,
  after jsonb NOT NULL,
  actor_id uuid,
  change_request_id uuid,
  prev_hash text,
  hash text NOT NULL
);
CREATE TABLE public.change_request_events (
  id bigint PRIMARY KEY,
  created_at timestamptz NOT NULL,
  request_id uuid NOT NULL,
  kind text NOT NULL,
  target_id text NOT NULL,
  from_status text,
  to_status text NOT NULL,
  actor_id uuid,
  detail jsonb NOT NULL,
  prev_hash text,
  hash text NOT NULL
);

-- Corps haché : la ligne sans hash/prev_hash/created_at + created_at en epoch (indépendant du TimeZone de session).
CREATE FUNCTION public.gwa_journal_body(p_row jsonb, p_created_at timestamptz)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = public, pg_temp AS $$
  SELECT ((p_row - 'hash' - 'prev_hash' - 'created_at') || jsonb_build_object('created_at_epoch', extract(epoch FROM p_created_at)::text))::text
$$;

CREATE FUNCTION public.gwa_journal_chain()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_prev text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('gwa_journal:' || TG_TABLE_NAME));
  EXECUTE format('SELECT hash FROM %I.%I ORDER BY id DESC LIMIT 1', TG_TABLE_SCHEMA, TG_TABLE_NAME) INTO v_prev;
  NEW.id := nextval(format('%I.%I', TG_TABLE_SCHEMA, TG_ARGV[0])::regclass);
  NEW.created_at := now();
  NEW.prev_hash := v_prev;
  NEW.hash := encode(sha256(convert_to(coalesce(v_prev, '') || '|' || public.gwa_journal_body(to_jsonb(NEW), NEW.created_at), 'UTF8')), 'hex');
  RETURN NEW;
END;
$$;

CREATE FUNCTION public.gwa_journal_append_only()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'append-only: % refusé sur %', TG_OP, TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER trg_journal_chain BEFORE INSERT ON public.config_parameter_changes FOR EACH ROW EXECUTE FUNCTION public.gwa_journal_chain('config_parameter_changes_seq');
CREATE TRIGGER trg_journal_chain BEFORE INSERT ON public.feature_flag_changes FOR EACH ROW EXECUTE FUNCTION public.gwa_journal_chain('feature_flag_changes_seq');
CREATE TRIGGER trg_journal_chain BEFORE INSERT ON public.change_request_events FOR EACH ROW EXECUTE FUNCTION public.gwa_journal_chain('change_request_events_seq');
CREATE TRIGGER trg_journal_append_only BEFORE UPDATE OR DELETE ON public.config_parameter_changes FOR EACH ROW EXECUTE FUNCTION public.gwa_journal_append_only();
CREATE TRIGGER trg_journal_append_only BEFORE UPDATE OR DELETE ON public.feature_flag_changes FOR EACH ROW EXECUTE FUNCTION public.gwa_journal_append_only();
CREATE TRIGGER trg_journal_append_only BEFORE UPDATE OR DELETE ON public.change_request_events FOR EACH ROW EXECUTE FUNCTION public.gwa_journal_append_only();
CREATE TRIGGER trg_journal_no_truncate BEFORE TRUNCATE ON public.config_parameter_changes FOR EACH STATEMENT EXECUTE FUNCTION public.gwa_journal_append_only();
CREATE TRIGGER trg_journal_no_truncate BEFORE TRUNCATE ON public.feature_flag_changes FOR EACH STATEMENT EXECUTE FUNCTION public.gwa_journal_append_only();
CREATE TRIGGER trg_journal_no_truncate BEFORE TRUNCATE ON public.change_request_events FOR EACH STATEMENT EXECUTE FUNCTION public.gwa_journal_append_only();

-- Vérification d'intégrité d'un journal (premier id cassé, NULL si la chaîne est intacte).
CREATE FUNCTION public.gwa_journal_verify(p_journal text)
RETURNS TABLE (ok boolean, rows_checked bigint, first_broken_id bigint)
LANGUAGE plpgsql STABLE SET search_path = public, pg_temp AS $$
DECLARE
  r record;
  v_prev text := NULL;
  v_n bigint := 0;
BEGIN
  IF p_journal NOT IN ('config_parameter_changes', 'feature_flag_changes', 'change_request_events') THEN
    RAISE EXCEPTION 'journal inconnu : %', p_journal;
  END IF;
  FOR r IN EXECUTE format('SELECT t.id, t.created_at, t.prev_hash, t.hash, to_jsonb(t) AS j FROM public.%I t ORDER BY t.id', p_journal) LOOP
    v_n := v_n + 1;
    IF r.prev_hash IS DISTINCT FROM v_prev
       OR r.hash IS DISTINCT FROM encode(sha256(convert_to(coalesce(v_prev, '') || '|' || public.gwa_journal_body(r.j, r.created_at), 'UTF8')), 'hex') THEN
      ok := false; rows_checked := v_n; first_broken_id := r.id; RETURN NEXT; RETURN;
    END IF;
    v_prev := r.hash;
  END LOOP;
  ok := true; rows_checked := v_n; first_broken_id := NULL; RETURN NEXT;
END;
$$;

-- 7. Garde-fous des quatre yeux.
CREATE FUNCTION public.gwa_is_change_approver(p_user uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM public.admin_roles ar
                  WHERE ar.user_id = p_user AND ar.is_active = true AND ar.role IN ('super_admin', 'finance_admin'))
$$;

CREATE FUNCTION public.gwa_change_requests_guard()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'pending' OR NEW.decided_by IS NOT NULL OR NEW.decided_at IS NOT NULL OR NEW.applied_at IS NOT NULL THEN
      RAISE EXCEPTION 'change_request: création en attente uniquement' USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.admin_roles ar WHERE ar.user_id = NEW.requested_by AND ar.is_active = true) THEN
      RAISE EXCEPTION 'change_request: initiateur non administrateur' USING ERRCODE = 'insufficient_privilege';
    END IF;
    NEW.requested_at := now();
    RETURN NEW;
  END IF;

  IF NEW.kind IS DISTINCT FROM OLD.kind OR NEW.target_id IS DISTINCT FROM OLD.target_id OR NEW.payload IS DISTINCT FROM OLD.payload
     OR NEW.reason IS DISTINCT FROM OLD.reason OR NEW.requested_by IS DISTINCT FROM OLD.requested_by OR NEW.requested_at IS DISTINCT FROM OLD.requested_at THEN
    RAISE EXCEPTION 'change_request: champs immuables' USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.status = 'pending' AND NEW.status IN ('approved', 'rejected') THEN
    IF NEW.decided_by IS NULL OR NEW.decided_by = OLD.requested_by THEN
      RAISE EXCEPTION 'four_eyes: l''approbateur doit être différent de l''initiateur' USING ERRCODE = 'check_violation';
    END IF;
    IF NOT public.gwa_is_change_approver(NEW.decided_by) THEN
      RAISE EXCEPTION 'four_eyes: rôle approbateur requis (super_admin ou finance_admin)' USING ERRCODE = 'insufficient_privilege';
    END IF;
    NEW.decided_at := now();
  ELSIF OLD.status = 'pending' AND NEW.status = 'cancelled' THEN
    IF NEW.decided_by IS DISTINCT FROM OLD.requested_by THEN
      RAISE EXCEPTION 'change_request: seul l''initiateur peut annuler' USING ERRCODE = 'insufficient_privilege';
    END IF;
    NEW.decided_at := now();
  ELSIF OLD.status = 'approved' AND NEW.status IN ('applied', 'failed') THEN
    IF NEW.decided_by IS DISTINCT FROM OLD.decided_by OR NEW.decided_at IS DISTINCT FROM OLD.decided_at
       OR NEW.decision_reason IS DISTINCT FROM OLD.decision_reason THEN
      RAISE EXCEPTION 'change_request: décision immuable' USING ERRCODE = 'check_violation';
    END IF;
    NEW.applied_at := now();
  ELSE
    RAISE EXCEPTION 'change_request: transition % -> % refusée', OLD.status, NEW.status USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER trg_change_requests_guard BEFORE INSERT OR UPDATE ON public.change_requests FOR EACH ROW EXECUTE FUNCTION public.gwa_change_requests_guard();
CREATE TRIGGER trg_change_requests_no_delete BEFORE DELETE ON public.change_requests FOR EACH ROW EXECUTE FUNCTION public.gwa_journal_append_only();

CREATE FUNCTION public.gwa_change_requests_journal()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  INSERT INTO public.change_request_events (request_id, kind, target_id, from_status, to_status, actor_id, detail)
  VALUES (NEW.id, NEW.kind, NEW.target_id,
          CASE WHEN TG_OP = 'UPDATE' THEN OLD.status END, NEW.status,
          CASE WHEN TG_OP = 'INSERT' THEN NEW.requested_by ELSE NEW.decided_by END,
          jsonb_build_object('payload', NEW.payload, 'reason', NEW.reason, 'decision_reason', NEW.decision_reason, 'apply_result', NEW.apply_result));
  RETURN NULL;
END;
$$;
CREATE TRIGGER trg_change_requests_journal AFTER INSERT OR UPDATE ON public.change_requests FOR EACH ROW EXECUTE FUNCTION public.gwa_change_requests_journal();

-- 8. Validation d'une valeur contre le schéma (sous-ensemble JSON Schema : type, minimum, maximum, enum).
CREATE FUNCTION public.gwa_config_validate(p_schema jsonb, p_value jsonb)
RETURNS text LANGUAGE plpgsql IMMUTABLE SET search_path = public, pg_temp AS $$
DECLARE
  v_type text := p_schema ->> 'type';
BEGIN
  IF v_type IN ('number', 'integer') THEN
    IF jsonb_typeof(p_value) <> 'number' THEN RETURN 'nombre attendu'; END IF;
    IF v_type = 'integer' AND (p_value #>> '{}')::numeric <> trunc((p_value #>> '{}')::numeric) THEN RETURN 'entier attendu'; END IF;
    IF p_schema ? 'minimum' AND (p_value #>> '{}')::numeric < (p_schema ->> 'minimum')::numeric THEN RETURN 'valeur sous le minimum'; END IF;
    IF p_schema ? 'maximum' AND (p_value #>> '{}')::numeric > (p_schema ->> 'maximum')::numeric THEN RETURN 'valeur au-dessus du maximum'; END IF;
  ELSIF v_type = 'boolean' THEN
    IF jsonb_typeof(p_value) <> 'boolean' THEN RETURN 'booléen attendu'; END IF;
  ELSIF v_type = 'string' THEN
    IF jsonb_typeof(p_value) <> 'string' THEN RETURN 'texte attendu'; END IF;
  ELSIF v_type IS NOT NULL THEN
    RETURN 'type de schéma non géré';
  END IF;
  IF p_schema ? 'enum' AND NOT (p_schema -> 'enum') @> jsonb_build_array(p_value) THEN RETURN 'valeur hors liste'; END IF;
  RETURN NULL;
END;
$$;

CREATE FUNCTION public.gwa_config_values_guard()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  p public.config_parameters%ROWTYPE;
  v_err text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.key IS DISTINCT FROM OLD.key OR NEW.country_code IS DISTINCT FROM OLD.country_code OR NEW.scope IS DISTINCT FROM OLD.scope
       OR NEW.value IS DISTINCT FROM OLD.value OR NEW.version IS DISTINCT FROM OLD.version OR NEW.effective_from IS DISTINCT FROM OLD.effective_from
       OR NEW.change_request_id IS DISTINCT FROM OLD.change_request_id OR NEW.created_by IS DISTINCT FROM OLD.created_by OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'config: valeur immuable (seules la fin d''effet et le retrait sont permis)' USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.status = 'retired' THEN
      RAISE EXCEPTION 'config: valeur retirée' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.closed_by IS NULL THEN
      RAISE EXCEPTION 'config: closed_by requis' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.effective_to IS DISTINCT FROM OLD.effective_to AND OLD.effective_to IS NOT NULL AND (NEW.effective_to IS NULL OR NEW.effective_to > OLD.effective_to) THEN
      RAISE EXCEPTION 'config: la fin d''effet ne peut qu''avancer' USING ERRCODE = 'check_violation';
    END IF;
    NEW.closed_at := now();
    RETURN NEW;
  END IF;

  SELECT * INTO p FROM public.config_parameters WHERE key = NEW.key;
  v_err := public.gwa_config_validate(p.value_schema, NEW.value);
  IF v_err IS NOT NULL THEN
    RAISE EXCEPTION 'config: valeur invalide pour % (%)', NEW.key, v_err USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.country_code IS NOT NULL AND NOT ('country' = ANY (p.scopes)) THEN
    RAISE EXCEPTION 'config: % n''admet pas de portée pays', NEW.key USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_object_keys(NEW.scope) k WHERE NOT (k = ANY (p.scopes)) OR k = 'country') THEN
    RAISE EXCEPTION 'config: portée non admise pour %', NEW.key USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status <> 'active' THEN
    RAISE EXCEPTION 'config: insertion active uniquement' USING ERRCODE = 'check_violation';
  END IF;
  IF p.sensitivity <> 'normal' AND NOT EXISTS (
       SELECT 1 FROM public.change_requests cr
        WHERE cr.id = NEW.change_request_id AND cr.kind = 'config_parameter_value' AND cr.target_id = NEW.key AND cr.status = 'approved') THEN
    RAISE EXCEPTION 'four_eyes: paramètre % (%) : demande approuvée requise', NEW.key, p.sensitivity USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('gwa_config:' || NEW.key || ':' || coalesce(NEW.country_code::text, '*') || ':' || NEW.scope::text));
  IF EXISTS (
       SELECT 1 FROM public.config_parameter_values v
        WHERE v.key = NEW.key AND v.country_code IS NOT DISTINCT FROM NEW.country_code AND v.scope = NEW.scope AND v.status = 'active'
          AND tstzrange(v.effective_from, v.effective_to) && tstzrange(NEW.effective_from, NEW.effective_to)) THEN
    RAISE EXCEPTION 'config: chevauchement de valeurs actives pour %', NEW.key USING ERRCODE = 'exclusion_violation';
  END IF;
  NEW.created_at := now();
  RETURN NEW;
END;
$$;
CREATE TRIGGER trg_config_values_guard BEFORE INSERT OR UPDATE ON public.config_parameter_values FOR EACH ROW EXECUTE FUNCTION public.gwa_config_values_guard();
CREATE TRIGGER trg_config_values_no_delete BEFORE DELETE ON public.config_parameter_values FOR EACH ROW EXECUTE FUNCTION public.gwa_journal_append_only();

CREATE FUNCTION public.gwa_config_values_journal()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  INSERT INTO public.config_parameter_changes (value_id, key, country_code, scope, action, before, after, actor_id, change_request_id)
  VALUES (NEW.id, NEW.key, NEW.country_code, NEW.scope,
          CASE WHEN TG_OP = 'INSERT' THEN 'insert' WHEN NEW.status = 'retired' THEN 'retire' ELSE 'close' END,
          CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) END, to_jsonb(NEW),
          CASE WHEN TG_OP = 'INSERT' THEN NEW.created_by ELSE NEW.closed_by END, NEW.change_request_id);
  RETURN NULL;
END;
$$;
CREATE TRIGGER trg_config_values_journal AFTER INSERT OR UPDATE ON public.config_parameter_values FOR EACH ROW EXECUTE FUNCTION public.gwa_config_values_journal();

-- Pose atomique d'une valeur datée : ferme la valeur courante à la date d'effet puis insère la version suivante.
CREATE FUNCTION public.gwa_config_set_value(p_key text, p_country text, p_scope jsonb, p_value jsonb, p_effective_from timestamptz, p_change_request uuid, p_actor uuid)
RETURNS bigint LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  v_scope jsonb := coalesce(p_scope, '{}'::jsonb);
  v_id bigint;
  v_version integer;
BEGIN
  IF p_actor IS NULL OR p_effective_from IS NULL THEN RAISE EXCEPTION 'config: acteur et date d''effet requis'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('gwa_config_set:' || p_key || ':' || coalesce(p_country, '*') || ':' || v_scope::text));
  IF EXISTS (SELECT 1 FROM public.config_parameter_values v
              WHERE v.key = p_key AND v.country_code IS NOT DISTINCT FROM p_country::char(2) AND v.scope = v_scope
                AND v.status = 'active' AND v.effective_from >= p_effective_from) THEN
    RAISE EXCEPTION 'config: une valeur prend déjà effet à cette date ou après (retirez-la d''abord)' USING ERRCODE = 'exclusion_violation';
  END IF;
  UPDATE public.config_parameter_values v
     SET effective_to = p_effective_from, closed_by = p_actor
   WHERE v.key = p_key AND v.country_code IS NOT DISTINCT FROM p_country::char(2) AND v.scope = v_scope AND v.status = 'active'
     AND v.effective_from < p_effective_from AND (v.effective_to IS NULL OR v.effective_to > p_effective_from);
  SELECT coalesce(max(v.version), 0) + 1 INTO v_version FROM public.config_parameter_values v
   WHERE v.key = p_key AND v.country_code IS NOT DISTINCT FROM p_country::char(2) AND v.scope = v_scope;
  INSERT INTO public.config_parameter_values (key, country_code, scope, value, version, effective_from, status, change_request_id, created_by)
  VALUES (p_key, p_country, v_scope, p_value, v_version, p_effective_from, 'active', p_change_request, p_actor)
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- Résolution : pays + portée → pays → global + portée → global → défaut du catalogue.
CREATE FUNCTION public.gwa_param(p_key text, p_country text DEFAULT NULL, p_scope jsonb DEFAULT '{}'::jsonb, p_at timestamptz DEFAULT now())
RETURNS jsonb LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT coalesce(
    (SELECT v.value FROM public.config_parameter_values v
      WHERE v.key = p_key AND v.status = 'active'
        AND v.effective_from <= p_at AND (v.effective_to IS NULL OR v.effective_to > p_at)
        AND (v.country_code IS NULL OR v.country_code::text = p_country)
        AND (v.scope = '{}'::jsonb OR v.scope = coalesce(p_scope, '{}'::jsonb))
      ORDER BY (v.country_code IS NOT NULL) DESC, (v.scope <> '{}'::jsonb) DESC
      LIMIT 1),
    (SELECT p.default_value FROM public.config_parameters p WHERE p.key = p_key))
$$;

-- 9. Drapeaux : verrou, seau déterministe, évaluation.
CREATE FUNCTION public.gwa_flag_locked(p_key text)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = public, pg_temp AS $$
  SELECT p_key IN ('wallet', 'internal_wallet', 'factoring', 'profile_deletion', 'zero_loss_guard')
$$;

CREATE FUNCTION public.gwa_flag_bucket(p_key text, p_user text)
RETURNS integer LANGUAGE sql IMMUTABLE SET search_path = public, pg_temp AS $$
  SELECT (((get_byte(h, 0)::bigint << 24) | (get_byte(h, 1)::bigint << 16) | (get_byte(h, 2)::bigint << 8) | get_byte(h, 3)::bigint) % 100)::integer
    FROM (SELECT sha256(convert_to(p_key || ':' || p_user, 'UTF8')) AS h) s
$$;

CREATE FUNCTION public.gwa_flag_rules_guard()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.status <> 'active' OR NEW.status <> 'retired' OR NEW.retired_by IS NULL
       OR (to_jsonb(NEW) - 'status' - 'retired_by' - 'retired_at') IS DISTINCT FROM (to_jsonb(OLD) - 'status' - 'retired_by' - 'retired_at') THEN
      RAISE EXCEPTION 'flag_rule: seul le retrait (status retired, retired_by) est permis' USING ERRCODE = 'check_violation';
    END IF;
    NEW.retired_at := now();
    RETURN NEW;
  END IF;
  IF NEW.status <> 'active' THEN
    RAISE EXCEPTION 'flag_rule: insertion active uniquement' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.feature_flags f WHERE f.name = NEW.flag_key) THEN
    RAISE EXCEPTION 'flag_rule: drapeau inconnu %', NEW.flag_key USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF NEW.enabled AND public.gwa_flag_locked(NEW.flag_key) THEN
    RAISE EXCEPTION 'flag_rule: drapeau verrouillé % (activation hors lot A)', NEW.flag_key USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Coupe-circuit : une règle qui ÉTEINT s'applique directement ; une règle qui allume exige les quatre yeux.
  IF NEW.enabled AND NOT EXISTS (
       SELECT 1 FROM public.change_requests cr
        WHERE cr.id = NEW.change_request_id AND cr.kind = 'feature_flag_rule' AND cr.target_id = NEW.flag_key AND cr.status = 'approved') THEN
    RAISE EXCEPTION 'four_eyes: règle d''activation de % : demande approuvée requise', NEW.flag_key USING ERRCODE = 'insufficient_privilege';
  END IF;
  NEW.created_at := now();
  RETURN NEW;
END;
$$;
CREATE TRIGGER trg_flag_rules_guard BEFORE INSERT OR UPDATE ON public.feature_flag_rules FOR EACH ROW EXECUTE FUNCTION public.gwa_flag_rules_guard();
CREATE TRIGGER trg_flag_rules_no_delete BEFORE DELETE ON public.feature_flag_rules FOR EACH ROW EXECUTE FUNCTION public.gwa_journal_append_only();

CREATE FUNCTION public.gwa_flag_rules_journal()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  INSERT INTO public.feature_flag_changes (rule_id, flag_key, action, before, after, actor_id, change_request_id)
  VALUES (NEW.id, NEW.flag_key, CASE WHEN TG_OP = 'INSERT' THEN 'insert' ELSE 'retire' END,
          CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) END, to_jsonb(NEW),
          CASE WHEN TG_OP = 'INSERT' THEN NEW.created_by ELSE NEW.retired_by END, NEW.change_request_id);
  RETURN NULL;
END;
$$;
CREATE TRIGGER trg_flag_rules_journal AFTER INSERT OR UPDATE ON public.feature_flag_rules FOR EACH ROW EXECUTE FUNCTION public.gwa_flag_rules_journal();

-- Évaluation : sans règle active → valeur actuelle de feature_flags.is_active_public (compatibilité) ;
-- avec règles → la première qui correspond (priorité, id) décide ; aucune ne correspond → false.
-- Même algorithme que lib/feature-flags/rules.ts (vecteurs partagés : tests/fixtures/099_vectors.json).
CREATE FUNCTION public.gwa_flag_enabled(p_key text, p_ctx jsonb DEFAULT '{}'::jsonb, p_at timestamptz DEFAULT now())
RETURNS boolean LANGUAGE plpgsql STABLE SET search_path = public, pg_temp AS $$
DECLARE
  r public.feature_flag_rules%ROWTYPE;
  v_ctx jsonb := coalesce(p_ctx, '{}'::jsonb);
  v_legacy boolean;
  v_any boolean := false;
  v_uid text := v_ctx ->> 'user_id';
  v_match boolean;
BEGIN
  SELECT coalesce(bool_or(f.is_active_public = true), false) INTO v_legacy FROM public.feature_flags f WHERE f.name = p_key;
  IF public.gwa_flag_locked(p_key) THEN RETURN v_legacy; END IF;
  FOR r IN SELECT * FROM public.feature_flag_rules fr
            WHERE fr.flag_key = p_key AND fr.status = 'active' AND fr.valid_from <= p_at AND (fr.valid_to IS NULL OR fr.valid_to > p_at)
            ORDER BY fr.priority, fr.id LOOP
    v_any := true;
    CONTINUE WHEN r.country_code IS NOT NULL AND r.country_code::text IS DISTINCT FROM (v_ctx ->> 'country');
    CONTINUE WHEN r.user_types IS NOT NULL AND NOT coalesce((v_ctx ->> 'user_type') = ANY (r.user_types), false);
    CONTINUE WHEN r.admin_roles IS NOT NULL AND NOT coalesce((v_ctx ->> 'admin_role') = ANY (r.admin_roles), false);
    v_match := CASE r.audience
      WHEN 'all' THEN true
      WHEN 'beta' THEN coalesce(v_ctx ->> 'is_beta', '') = 'true'
      WHEN 'internal' THEN coalesce(v_ctx ->> 'admin_role', '') <> ''
      WHEN 'test' THEN coalesce(v_ctx ->> 'is_test', '') = 'true'
      WHEN 'allowlist' THEN v_uid IS NOT NULL AND v_uid = ANY (r.allowlist::text[])
      ELSE false END;
    CONTINUE WHEN NOT v_match;
    IF NOT r.enabled THEN RETURN false; END IF;
    IF r.rollout_percent >= 100 THEN RETURN true; END IF;
    IF r.rollout_percent <= 0 OR v_uid IS NULL THEN RETURN false; END IF;
    RETURN public.gwa_flag_bucket(p_key, v_uid) < r.rollout_percent;
  END LOOP;
  IF v_any THEN RETURN false; END IF;
  RETURN v_legacy;
END;
$$;

-- 10. Journal unifié en lecture (les 3 journaux chaînés du lot A).
CREATE VIEW public.admin_audit_journal WITH (security_invoker = true) AS
  SELECT 'config_parameter_changes'::text AS source, c.id, c.created_at, c.actor_id, c.action, c.key AS subject, c.change_request_id, c.hash
    FROM public.config_parameter_changes c
  UNION ALL
  SELECT 'feature_flag_changes', f.id, f.created_at, f.actor_id, f.action, f.flag_key, f.change_request_id, f.hash
    FROM public.feature_flag_changes f
  UNION ALL
  SELECT 'change_request_events', e.id, e.created_at, e.actor_id, coalesce(e.from_status, 'new') || '->' || e.to_status, e.kind || ':' || e.target_id, e.request_id, e.hash
    FROM public.change_request_events e;

-- 11. Droits : RLS sans policy (aucun accès membre), service_role limité, journaux en lecture seule.
ALTER TABLE public.countries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.change_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.config_parameters ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.config_parameter_values ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.feature_flag_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.config_parameter_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.feature_flag_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.change_request_events ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.countries, public.change_requests, public.config_parameters, public.config_parameter_values,
  public.feature_flag_rules, public.config_parameter_changes, public.feature_flag_changes, public.change_request_events,
  public.admin_audit_journal FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON SEQUENCE public.config_parameter_changes_seq, public.feature_flag_changes_seq, public.change_request_events_seq FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.countries, public.config_parameters TO service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.change_requests, public.config_parameter_values, public.feature_flag_rules TO service_role;
GRANT SELECT ON TABLE public.config_parameter_changes, public.feature_flag_changes, public.change_request_events, public.admin_audit_journal TO service_role;

REVOKE ALL ON FUNCTION public.gwa_journal_body(jsonb, timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.gwa_journal_chain() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.gwa_journal_append_only() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.gwa_journal_verify(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.gwa_is_change_approver(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.gwa_change_requests_guard() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.gwa_change_requests_journal() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.gwa_config_validate(jsonb, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.gwa_config_values_guard() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.gwa_config_values_journal() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.gwa_config_set_value(text, text, jsonb, jsonb, timestamptz, uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.gwa_param(text, text, jsonb, timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.gwa_flag_locked(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.gwa_flag_bucket(text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.gwa_flag_rules_guard() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.gwa_flag_rules_journal() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.gwa_flag_enabled(text, jsonb, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.gwa_journal_body(jsonb, timestamptz), public.gwa_journal_verify(text), public.gwa_is_change_approver(uuid),
  public.gwa_config_validate(jsonb, jsonb), public.gwa_config_set_value(text, text, jsonb, jsonb, timestamptz, uuid, uuid),
  public.gwa_param(text, text, jsonb, timestamptz), public.gwa_flag_locked(text), public.gwa_flag_bucket(text, text),
  public.gwa_flag_enabled(text, jsonb, timestamptz) TO service_role;

COMMIT;
