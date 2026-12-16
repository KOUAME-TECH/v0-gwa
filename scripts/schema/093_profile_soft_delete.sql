-- 093 : suppression des faux profils (directive CEO du 03/12/2026, CDC v2.1 §conformité,
-- avis Juridique du 09/12/2026 — durées « à valider expert-comptable/avocat »).
--
-- Principes (avis Juridique) :
--  * Suppression logique IMMÉDIATE : connexion bloquée (is_suspended + ban auth posé par l'API),
--    profil et annonces retirés (products.status = 'paused'). Aucun autre traitement pendant la grâce.
--  * Délai de grâce avant purge : 30 jours si GWA supprime, 14 jours si l'utilisateur le demande.
--  * Purge (suppression du compte auth.users, cascade sur profiles) : seulement après la grâce, sans gel
--    ni blocage (litige ouvert, commande en cours, séquestre / retrait en attente, gel manuel), et
--    seulement pour un profil SANS aucune écriture. Un profil avec écritures est REFUSÉ à la purge
--    (écritures conservées 10 ans, jamais réécrites ; la couche identité ne peut être pseudonymisée que
--    par une table de correspondance à accès restreint, non créée ici : voir
--    /workspace/gsac-notes/directive-0312/pseudonymisation-design.md).
--  * Revue humaine obligatoire : rien d'automatique ; initiateur ≠ approbateur, tracés.
--  * Journal minimal : request_id, pseudo_id, origine, code motif neutre, décision, réviseurs, dates.
--    Aucune PII, aucun KYC. TODO(Juridique) : troncature de audit_logs.ip_address à 12 mois.
--
-- Révision après revue QA du 09/12 (PR #90 @63dcfca, NO-GO) :
--  * Connexion réellement coupée : ban GoTrue (API) PUIS gwa_revoke_user_sessions (auth.sessions et
--    refresh tokens supprimés). Access token encore valide : écritures refusées par les policies
--    RESTRICTIVE de products (gwa_current_member_blocked) et par le garde applicatif.
--  * Réactivation : gwa_restore_profile (puis levée du ban par l'API).
--  * subscription_requests compte comme écriture (jamais effacée par la purge).
--  * Pré-contrôle gwa_profile_purge_fk_blockers : refus clair LINKED_DATA_PRESENT au lieu d'un 502.
--  * Origine « user » (14 j) réservée au titulaire lui-même ; un administrateur obtient 30 j.
--  * Approbation valable 7 jours (gwa_deletion_approval_valid_days), statut « expired » ensuite.
--  * service_role : SELECT / INSERT / UPDATE seulement sur les nouvelles tables.
--  * Aucune modification de FK prod dans 093.
--
-- HORS fenêtre 090+091. Tant que 093 n'est pas appliquée, le code reste inerte
-- (drapeau feature_flags.profile_deletion éteint + détection du schéma → 503).
-- 093 crée la ligne de drapeau ÉTEINTE ; l'activation est une décision séparée
-- (super_admin uniquement, SUPER_ADMIN_ONLY_FLAGS).
--
-- Idempotente : IF NOT EXISTS / CREATE OR REPLACE / ON CONFLICT DO NOTHING.
-- Aucun GRANT à anon / authenticated. Rollback exact : 093_profile_soft_delete.rollback.sql.

BEGIN;

-- 1. Colonnes de suppression logique sur profiles
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS deleted_at timestamptz,
  ADD COLUMN IF NOT EXISTS deleted_by uuid,
  ADD COLUMN IF NOT EXISTS deletion_reason text,
  ADD COLUMN IF NOT EXISTS moderation_flag text;

ALTER TABLE public.profiles DROP CONSTRAINT IF EXISTS profiles_moderation_flag_check;
ALTER TABLE public.profiles
  ADD CONSTRAINT profiles_moderation_flag_check
  CHECK (moderation_flag IS NULL OR moderation_flag IN ('fake_profile'));

CREATE INDEX IF NOT EXISTS idx_profiles_deleted_at
  ON public.profiles (deleted_at)
  WHERE deleted_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_profiles_moderation_flag
  ON public.profiles (moderation_flag)
  WHERE moderation_flag IS NOT NULL;

-- 2. Les membres (anon / authenticated) ne peuvent ni écrire ni effacer ces
--    colonnes sur leur propre ligne (authenticated a INSERT/UPDATE au niveau table
--    sur profiles : sans ce trigger, un profil supprimé pourrait se « restaurer »).
--    Même détection du rôle que protect_profile_privileged_fields (086).
CREATE OR REPLACE FUNCTION public.gwa_protect_profile_deletion_fields()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_claims text := nullif(current_setting('request.jwt.claims', true), '');
  v_jwt    text := coalesce(nullif(current_setting('request.jwt.claim.role', true), ''),
                            CASE WHEN v_claims IS NOT NULL THEN v_claims::jsonb ->> 'role' END);
  v_member boolean := (current_user IN ('anon', 'authenticated')) OR coalesce(v_jwt IN ('anon', 'authenticated'), false);
BEGIN
  IF NOT v_member THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.deleted_at        := NULL;
    NEW.deleted_by        := NULL;
    NEW.deletion_reason   := NULL;
    NEW.moderation_flag   := NULL;
    RETURN NEW;
  END IF;
  NEW.deleted_at        := OLD.deleted_at;
  NEW.deleted_by        := OLD.deleted_by;
  NEW.deletion_reason   := OLD.deletion_reason;
  NEW.moderation_flag   := OLD.moderation_flag;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.gwa_protect_profile_deletion_fields() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_1_protect_profile_deletion ON public.profiles;
CREATE TRIGGER trg_1_protect_profile_deletion
  BEFORE INSERT OR UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.gwa_protect_profile_deletion_fields();

-- 3. Journal minimal des demandes. Pas de clé étrangère vers profiles / auth.users :
--    la ligne survit à la purge. Ni PII ni texte libre : seulement des codes neutres.
--    target_user_id est remis à NULL à la purge ; pseudo_id (aléatoire) reste.
CREATE TABLE IF NOT EXISTS public.profile_deletion_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  pseudo_id uuid NOT NULL DEFAULT gen_random_uuid(),
  target_user_id uuid,
  kind text NOT NULL CHECK (kind IN ('soft', 'hard')),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected', 'executed', 'cancelled', 'expired')),
  origin text NOT NULL DEFAULT 'gwa' CHECK (origin IN ('gwa', 'user')),
  reason_code text NOT NULL
    CHECK (reason_code IN ('fake_profile', 'duplicate_account', 'fraud_suspected', 'abuse', 'user_request', 'legal_request', 'other')),
  initiated_by uuid NOT NULL,
  initiated_at timestamptz NOT NULL DEFAULT now(),
  approved_by uuid,
  approved_at timestamptz,
  rejected_by uuid,
  rejected_at timestamptz,
  rejection_reason_code text
    CHECK (rejection_reason_code IS NULL OR rejection_reason_code IN ('fake_profile', 'duplicate_account', 'fraud_suspected', 'abuse', 'user_request', 'legal_request', 'other')),
  grace_until timestamptz,
  executed_at timestamptz,
  audit_retention_until date,
  attempt_count integer NOT NULL DEFAULT 0,
  last_attempt_at timestamptz,
  last_error text CHECK (last_error IS NULL OR last_error ~ '^[A-Z_]{3,60}$'),
  CONSTRAINT profile_deletion_requests_distinct_approver
    CHECK (approved_by IS NULL OR approved_by <> initiated_by),
  CONSTRAINT profile_deletion_requests_distinct_rejecter
    CHECK (rejected_by IS NULL OR rejected_by <> initiated_by),
  -- Origine « user » (grâce 14 j) : seulement si la demande vient du titulaire lui-même
  -- (initiateur = cible). Un administrateur ne peut pas la choisir (QA P2, 30 j sinon).
  CONSTRAINT profile_deletion_requests_user_origin_self
    CHECK (origin <> 'user' OR target_user_id IS NULL OR initiated_by = target_user_id)
);

CREATE INDEX IF NOT EXISTS idx_profile_deletion_requests_target
  ON public.profile_deletion_requests (target_user_id, status);

-- Une seule purge en cours (pending ou approved non exécutée) par profil.
CREATE UNIQUE INDEX IF NOT EXISTS uq_profile_deletion_requests_open_hard
  ON public.profile_deletion_requests (target_user_id)
  WHERE kind = 'hard' AND status IN ('pending', 'approved');

ALTER TABLE public.profile_deletion_requests ENABLE ROW LEVEL SECURITY;
-- Aucune policy : seul service_role (BYPASSRLS) lit et écrit. Les default privileges prod
-- donnent ALL à service_role : on retire DELETE / TRUNCATE / REFERENCES / TRIGGER (journal
-- jamais effacé par l'application ; la purge du journal après 5 ans est un job supervisé).
REVOKE ALL ON TABLE public.profile_deletion_requests FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.profile_deletion_requests TO service_role;

-- 3 bis. Gels manuels (plainte, réquisition, ARTCI, contrôle fiscal) : bloquent la purge.
--        Aucun texte libre. Un gel actif = released_at IS NULL.
CREATE TABLE IF NOT EXISTS public.profile_deletion_holds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  target_user_id uuid NOT NULL,
  hold_type text NOT NULL CHECK (hold_type IN ('complaint', 'requisition', 'artci', 'tax_audit', 'other')),
  placed_by uuid NOT NULL,
  placed_at timestamptz NOT NULL DEFAULT now(),
  released_by uuid,
  released_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_profile_deletion_holds_active
  ON public.profile_deletion_holds (target_user_id, hold_type) WHERE released_at IS NULL;
ALTER TABLE public.profile_deletion_holds ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.profile_deletion_holds FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.profile_deletion_holds TO service_role;

-- 4. Paramètres de conservation (avis Juridique du 09/12/2026 — À VALIDER expert-comptable/avocat).
--    Écritures : 31/12 de (année de l'écriture + 10). Journal : 5 ans après la purge.
--    Grâce : 30 jours (GWA) / 14 jours (utilisateur, maximum absolu 30).
CREATE OR REPLACE FUNCTION public.gwa_deletion_grace_days(p_origin text)
RETURNS integer
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $$ SELECT CASE WHEN p_origin = 'user' THEN 14 ELSE 30 END $$;

-- Validité d'une approbation de purge : 7 jours (avis Juridique B : contrôle interne à quatre yeux).
-- Fin de validité = max(approved_at, fin de grâce) + 7 jours (colonne approval_valid_until, trigger).
CREATE OR REPLACE FUNCTION public.gwa_deletion_approval_valid_days()
RETURNS integer
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $$ SELECT 7 $$;

CREATE OR REPLACE FUNCTION public.gwa_accounting_retention_until(p_entry_year integer)
RETURNS date
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $$ SELECT make_date(p_entry_year + 10, 12, 31) $$;

-- 5. Écritures : présence → purge refusée. Date de conservation = 31/12/(dernière année + 10).
CREATE OR REPLACE FUNCTION public.gwa_profile_has_accounting(p_user_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT
    EXISTS (SELECT 1 FROM public.orders o WHERE o.buyer_id = p_user_id OR o.seller_id = p_user_id)
    OR EXISTS (SELECT 1 FROM public.financial_ledger fl WHERE fl.actor = p_user_id)
    OR EXISTS (SELECT 1 FROM public.invoices i WHERE i.buyer_id = p_user_id OR i.seller_id = p_user_id)
    OR EXISTS (SELECT 1 FROM public.withdrawal_requests w WHERE w.user_id = p_user_id)
    OR EXISTS (SELECT 1 FROM public.factoring_requests f WHERE f.requester_id = p_user_id)
    -- Demandes d'abonnement payées ou facturées (avis Juridique 3, QA P2.10) : écriture conservée.
    -- Les demandes rejetées, annulées ou jamais payées (sans flux d'argent) ne bloquent pas la purge.
    OR EXISTS (SELECT 1 FROM public.subscription_requests s WHERE s.user_id = p_user_id
               AND (s.status IN ('paid', 'activated') OR s.activated_at IS NOT NULL));
$$;
-- escrow_transactions n'a pas de colonne utilisateur : chaque tranche est liée
-- à une commande, déjà couverte par orders.

CREATE OR REPLACE FUNCTION public.gwa_profile_accounting_retention_until(p_user_id uuid)
RETURNS date
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT public.gwa_accounting_retention_until(max(y)::integer) FROM (
    SELECT extract(year FROM o.created_at) y FROM public.orders o WHERE o.buyer_id = p_user_id OR o.seller_id = p_user_id
    UNION ALL SELECT extract(year FROM fl.created_at) FROM public.financial_ledger fl WHERE fl.actor = p_user_id
    UNION ALL SELECT extract(year FROM i.created_at) FROM public.invoices i WHERE i.buyer_id = p_user_id OR i.seller_id = p_user_id
    UNION ALL SELECT extract(year FROM w.created_at) FROM public.withdrawal_requests w WHERE w.user_id = p_user_id
    UNION ALL SELECT extract(year FROM f.created_at) FROM public.factoring_requests f WHERE f.requester_id = p_user_id
    UNION ALL SELECT extract(year FROM s.created_at) FROM public.subscription_requests s WHERE s.user_id = p_user_id
  ) t;
$$;

-- 5 bis. Gels qui bloquent la purge (codes neutres). Ne jamais effacer un solde.
CREATE OR REPLACE FUNCTION public.gwa_profile_deletion_blockers(p_user_id uuid)
RETURNS text[]
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT array_remove(ARRAY[
    CASE WHEN EXISTS (
      SELECT 1 FROM public.disputes d
      LEFT JOIN public.orders o ON o.id = d.order_id
      WHERE d.status IN ('open', 'under_review', 'escalated')
        AND (d.opened_by = p_user_id OR o.buyer_id = p_user_id OR o.seller_id = p_user_id)
    ) THEN 'OPEN_DISPUTE' END,
    CASE WHEN EXISTS (
      SELECT 1 FROM public.orders o
      WHERE (o.buyer_id = p_user_id OR o.seller_id = p_user_id)
        AND o.status IN ('pending', 'paid', 'paid_preorder', 'confirmed', 'processing', 'shipped', 'disputed')
    ) THEN 'ORDER_IN_PROGRESS' END,
    CASE WHEN EXISTS (
      SELECT 1 FROM public.escrow_transactions e
      JOIN public.orders o ON o.id = e.order_id
      WHERE (o.buyer_id = p_user_id OR o.seller_id = p_user_id)
        AND e.status NOT IN ('released', 'refunded', 'cancelled', 'completed', 'paid_out')
    ) OR EXISTS (
      SELECT 1 FROM public.withdrawal_requests w
      WHERE w.user_id = p_user_id AND w.status IN ('pending', 'processing')
    ) THEN 'ESCROW_OR_PAYOUT_PENDING' END,
    CASE WHEN EXISTS (
      SELECT 1 FROM public.profile_deletion_holds h
      WHERE h.target_user_id = p_user_id AND h.released_at IS NULL
    ) THEN 'MANUAL_HOLD' END
  ], NULL);
$$;

-- 5 bis-2. Pré-contrôle des clés étrangères bloquantes (QA P1) : toute FK NO ACTION / RESTRICT
--          vers profiles ou auth.users qui pointe sur la cible ferait échouer deleteUser (502
--          réessayable sans fin). Liste lue dans le catalogue au moment de l'appel (suit les
--          futures migrations). Renvoie des noms « table.colonne » (aucune donnée personnelle).
--          La propre ligne profiles de la cible est exclue (elle part avec la purge).
--          Stratégie future (anonymisation / tombstone) : note de conception, hors 093.
CREATE OR REPLACE FUNCTION public.gwa_profile_purge_fk_blockers(p_user_id uuid)
RETURNS text[]
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  r record;
  v_found boolean;
  v_out text[] := ARRAY[]::text[];
BEGIN
  FOR r IN
    SELECT c.conrelid::regclass AS tbl, a.attname AS col,
           (c.conrelid = 'public.profiles'::regclass) AS is_profiles
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
    WHERE c.contype = 'f'
      AND array_length(c.conkey, 1) = 1
      AND c.confdeltype IN ('a', 'r')
      AND c.confrelid IN ('public.profiles'::regclass, 'auth.users'::regclass)
      AND c.connamespace <> 'auth'::regnamespace
    ORDER BY 1, 2
  LOOP
    IF r.is_profiles THEN
      EXECUTE format('SELECT EXISTS (SELECT 1 FROM %s WHERE %I = $1 AND id <> $1)', r.tbl, r.col)
        INTO v_found USING p_user_id;
    ELSE
      EXECUTE format('SELECT EXISTS (SELECT 1 FROM %s WHERE %I = $1)', r.tbl, r.col)
        INTO v_found USING p_user_id;
    END IF;
    IF v_found THEN
      v_out := v_out || (r.tbl::text || '.' || r.col::text);
    END IF;
  END LOOP;
  RETURN v_out;
END;
$$;

REVOKE ALL ON FUNCTION public.gwa_deletion_grace_days(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.gwa_deletion_approval_valid_days() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.gwa_profile_purge_fk_blockers(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.gwa_deletion_approval_valid_days() TO service_role;
GRANT EXECUTE ON FUNCTION public.gwa_profile_purge_fk_blockers(uuid) TO service_role;
REVOKE ALL ON FUNCTION public.gwa_accounting_retention_until(integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.gwa_profile_has_accounting(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.gwa_profile_accounting_retention_until(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.gwa_profile_deletion_blockers(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.gwa_deletion_grace_days(text) TO service_role;
GRANT EXECUTE ON FUNCTION public.gwa_accounting_retention_until(integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.gwa_profile_has_accounting(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.gwa_profile_accounting_retention_until(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.gwa_profile_deletion_blockers(uuid) TO service_role;

-- 5 ter. Suppression logique IMMÉDIATE et idempotente : profil suspendu et retiré, annonces
--        mises en pause. AUCUNE anonymisation ni réécriture comptable. Retourne la fin de grâce.
--        Le ban de connexion auth est posé par l'API (auth.admin.updateUserById).
CREATE OR REPLACE FUNCTION public.gwa_soft_delete_profile(
  p_target uuid,
  p_actor uuid,
  p_reason_code text,
  p_origin text DEFAULT 'gwa'
)
RETURNS timestamptz
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_deleted timestamptz;
BEGIN
  IF p_reason_code IS NULL OR p_reason_code NOT IN
     ('fake_profile', 'duplicate_account', 'fraud_suspected', 'abuse', 'user_request', 'legal_request', 'other') THEN
    RAISE EXCEPTION 'REASON_CODE_INVALID';
  END IF;
  IF p_origin IS NULL OR p_origin NOT IN ('gwa', 'user') THEN
    RAISE EXCEPTION 'ORIGIN_INVALID';
  END IF;
  -- Grâce réduite (14 j) seulement si le titulaire demande lui-même (source « user ») :
  -- un administrateur ne peut pas la choisir pour un tiers (QA P2).
  IF p_origin = 'user' AND p_actor IS DISTINCT FROM p_target THEN
    RAISE EXCEPTION 'USER_ORIGIN_REQUIRES_SELF';
  END IF;

  UPDATE public.profiles
  SET
    deleted_at = COALESCE(deleted_at, now()),
    deleted_by = COALESCE(deleted_by, p_actor),
    deletion_reason = COALESCE(deletion_reason, p_reason_code),
    is_suspended = true,
    suspended_reason = COALESCE(suspended_reason, p_reason_code),
    suspended_at = COALESCE(suspended_at, now()),
    moderation_flag = CASE WHEN p_reason_code = 'fake_profile' THEN COALESCE(moderation_flag, 'fake_profile') ELSE moderation_flag END,
    updated_at = now()
  WHERE id = p_target
  RETURNING deleted_at INTO v_deleted;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'PROFILE_NOT_FOUND';
  END IF;

  UPDATE public.products SET status = 'paused' WHERE seller_id = p_target AND status = 'active';

  RETURN v_deleted + make_interval(days => public.gwa_deletion_grace_days(p_origin));
END;
$$;
-- suspended_by n'est pas renseigné : sa clé étrangère vers auth.users (NO ACTION)
-- bloquerait ensuite la purge du compte de l'administrateur.

REVOKE ALL ON FUNCTION public.gwa_soft_delete_profile(uuid, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.gwa_soft_delete_profile(uuid, uuid, text, text) TO service_role;

COMMENT ON FUNCTION public.gwa_soft_delete_profile(uuid, uuid, text, text) IS
  'Suppression logique immédiate (093) : aucune anonymisation, écritures intactes. service_role uniquement.';

-- 5 quater. Clôture atomique d'une purge : cible effacée du journal, échéance de conservation = purge + 5 ans
--           (à prolonger tant qu'un gel est actif ou que la table de correspondance existe : TODO Juridique).
CREATE OR REPLACE FUNCTION public.gwa_mark_deletion_executed(p_request uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  UPDATE public.profile_deletion_requests
  SET status = 'executed',
      executed_at = COALESCE(executed_at, now()),
      audit_retention_until = COALESCE(audit_retention_until, (now() + interval '5 years')::date),
      target_user_id = NULL,
      attempt_count = attempt_count + 1,
      last_attempt_at = now(),
      last_error = NULL
  WHERE id = p_request AND kind = 'hard'
    AND (status = 'executed'
         OR (status = 'approved'
             AND approved_at >= now() - make_interval(days => public.gwa_deletion_approval_valid_days())));
  IF NOT FOUND THEN
    RAISE EXCEPTION 'REQUEST_NOT_FOUND_OR_APPROVAL_EXPIRED';
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.gwa_mark_deletion_executed(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.gwa_mark_deletion_executed(uuid) TO service_role;

-- 5 quinquies. Révocation des sessions (QA P1) : le ban GoTrue n'efface ni auth.sessions ni les
--              refresh tokens. Supprime les sessions de la cible (refresh tokens en cascade,
--              FK refresh_tokens.session_id ON DELETE CASCADE) et les refresh tokens sans session.
--              Les access tokens déjà émis restent valides jusqu'à leur expiration (JWT) : les
--              écritures sont alors refusées par gwa_current_member_blocked (RLS products) et par
--              le garde applicatif des routes membres. Appelée par l'API APRÈS le ban (aucune
--              reconnexion possible entre les deux). Idempotente. Retourne le nombre de sessions.
CREATE OR REPLACE FUNCTION public.gwa_revoke_user_sessions(p_user uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_count integer;
BEGIN
  IF p_user IS NULL THEN
    RAISE EXCEPTION 'USER_REQUIRED';
  END IF;
  DELETE FROM auth.refresh_tokens WHERE user_id = p_user::text;
  DELETE FROM auth.sessions WHERE user_id = p_user;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;
REVOKE ALL ON FUNCTION public.gwa_revoke_user_sessions(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.gwa_revoke_user_sessions(uuid) TO service_role;

-- 5 sexies. Réactivation (erreur ou contestation pendant la grâce) : efface la suppression logique,
--           lève la suspension, annule toute purge ouverte (pending / approved). Les annonces restent
--           en pause (le vendeur les republie). Le ban auth est levé par l'API APRÈS cet appel.
--           Idempotente. Refusée si le profil n'existe plus (purge exécutée).
CREATE OR REPLACE FUNCTION public.gwa_restore_profile(p_target uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  -- QA P1.3 (16/12) : après le repli irréversible, plus de réactivation possible.
  -- (Table créée plus bas dans 093 ; plpgsql résout à l'exécution.)
  IF EXISTS (SELECT 1 FROM public.profile_purge_pseudonyms m WHERE m.user_id = p_target AND m.anonymized_at IS NOT NULL) THEN
    RAISE EXCEPTION 'PROFILE_ANONYMIZED_IRREVERSIBLE';
  END IF;
  UPDATE public.profiles
  SET deleted_at = NULL,
      deleted_by = NULL,
      deletion_reason = NULL,
      moderation_flag = NULL,
      is_suspended = false,
      suspended_reason = NULL,
      suspended_at = NULL,
      suspended_by = NULL,
      updated_at = now()
  WHERE id = p_target;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PROFILE_NOT_FOUND';
  END IF;
  DELETE FROM public.profile_deletion_markers WHERE user_id = p_target;
  -- Réactivation (erreur ou contestation aboutie) : les empreintes de ce profil sont SUPPRIMÉES
  -- (avis Juridique C), sauf gel par un litige en cours.
  DELETE FROM public.profile_identity_blocklist b
  WHERE b.subject_user_id = p_target AND NOT public.gwa_blocklist_subject_frozen(b.subject_user_id);
  UPDATE public.profile_identity_reviews SET status = 'cleared', decided_at = now()
  WHERE user_id = p_target AND status = 'pending';

  UPDATE public.profile_deletion_requests
  SET status = 'cancelled',
      last_error = 'PROFILE_RESTORED',
      last_attempt_at = now()
  WHERE target_user_id = p_target AND kind = 'hard' AND status IN ('pending', 'approved');
END;
$$;
REVOKE ALL ON FUNCTION public.gwa_restore_profile(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.gwa_restore_profile(uuid) TO service_role;

-- 5 septies-0. Paramètres (modifiables sans changer le code) et file de revue humaine des empreintes.
--    Empreintes anti-réinscription : durée = 5 ans après la purge AU MAXIMUM (avis Juridique C,
--    choix de prudence). Valeur À VALIDER PAR JURIDIQUE ; plafond imposé par la contrainte.
CREATE TABLE IF NOT EXISTS public.profile_deletion_settings (
  key text PRIMARY KEY,
  value_int integer NOT NULL,
  note text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT profile_deletion_settings_blocklist_years
    CHECK (key <> 'blocklist_retention_years' OR value_int BETWEEN 0 AND 5),
  -- QA P2 (16/12) : correspondance user_id → pseudo_id, défaut aligné sur le journal d'audit (5 ans).
  CONSTRAINT profile_deletion_settings_pseudonym_years
    CHECK (key <> 'pseudonym_retention_years' OR value_int BETWEEN 1 AND 10)
);
INSERT INTO public.profile_deletion_settings (key, value_int, note)
VALUES ('blocklist_retention_years', 5, 'Années de conservation des empreintes après la purge (max 5). À VALIDER PAR JURIDIQUE.'),
       ('pseudonym_retention_years', 5, 'Années de conservation de la correspondance user_id → pseudo_id (défaut = journal d''audit, 5 ans). À VALIDER PAR JURIDIQUE.')
ON CONFLICT (key) DO NOTHING;
ALTER TABLE public.profile_deletion_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.profile_deletion_settings FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, UPDATE ON TABLE public.profile_deletion_settings TO service_role;

--    File de revue : une correspondance d'empreinte à l'inscription ou au changement d'e-mail /
--    téléphone n'est JAMAIS un refus automatique (loi 2013-450 art. 25 al. 2, avis Juridique C).
--    Le compte est créé, mis en attente de revue humaine (écritures bloquées pendant la revue).
CREATE TABLE IF NOT EXISTS public.profile_identity_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  matched_subject_user_id uuid,
  identifier_kind text NOT NULL CHECK (identifier_kind IN ('email', 'phone')),
  trigger_op text NOT NULL CHECK (trigger_op IN ('INSERT', 'UPDATE')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'cleared', 'confirmed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_by uuid,
  decided_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_profile_identity_reviews_pending
  ON public.profile_identity_reviews (user_id) WHERE status = 'pending';
ALTER TABLE public.profile_identity_reviews ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.profile_identity_reviews FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, UPDATE ON TABLE public.profile_identity_reviews TO service_role;

-- 5 septies. Garde central des écritures membres (QA P1) : un profil supprimé logiquement ou
--            suspendu ne peut plus écrire ses annonces, même avec un access token encore valide.
--            Fonction sans argument (statut de l'appelant seulement : aucune fuite sur un tiers).
CREATE OR REPLACE FUNCTION public.gwa_current_member_blocked()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE((
    SELECT p.deleted_at IS NOT NULL OR COALESCE(p.is_suspended, false)
    FROM public.profiles p
    WHERE p.id = auth.uid()
  ), false)
  OR EXISTS (
    SELECT 1 FROM public.profile_identity_reviews r
    WHERE r.user_id = auth.uid() AND r.status = 'pending'
  );
$$;
REVOKE ALL ON FUNCTION public.gwa_current_member_blocked() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gwa_current_member_blocked() TO authenticated, service_role;

-- Policies RESTRICTIVE (combinées en ET avec les policies existantes products_*_own) :
-- INSERT / UPDATE / DELETE refusés à un membre bloqué. La lecture n'est pas modifiée.
DROP POLICY IF EXISTS products_block_deleted_member_insert ON public.products;
CREATE POLICY products_block_deleted_member_insert ON public.products
  AS RESTRICTIVE FOR INSERT TO authenticated
  WITH CHECK (NOT public.gwa_current_member_blocked());
DROP POLICY IF EXISTS products_block_deleted_member_update ON public.products;
CREATE POLICY products_block_deleted_member_update ON public.products
  AS RESTRICTIVE FOR UPDATE TO authenticated
  USING (NOT public.gwa_current_member_blocked())
  WITH CHECK (NOT public.gwa_current_member_blocked());
DROP POLICY IF EXISTS products_block_deleted_member_delete ON public.products;
CREATE POLICY products_block_deleted_member_delete ON public.products
  AS RESTRICTIVE FOR DELETE TO authenticated
  USING (NOT public.gwa_current_member_blocked());

-- 7. P1 (Coordinator 16/12) — Profil supprimé retiré des lectures publiques.
--    profiles_select_all reste USING (true) : on ajoute des policies RESTRICTIVE (ET) sur profiles
--    et sur les tables publiques qui exposent le profil ou ses contenus (annonces, avis, publications,
--    commentaires, abonnements, membres de coopérative, demandes d'achat ouvertes). Les vues
--    profiles_public et profiles_self_pii sont security_invoker : elles suivent la RLS de profiles.
--    Visibles malgré tout : le titulaire (sa propre ligne) et le super_admin. Le back-office lit en
--    service_role (BYPASSRLS). Aucune donnée n'est effacée pendant la grâce.
--    « Supprimé » = deleted_at posé (suppression logique, demande de purge en attente comprise).
CREATE OR REPLACE FUNCTION public.gwa_profile_is_deleted(p_user uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT p_user IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.profiles p WHERE p.id = p_user AND p.deleted_at IS NOT NULL
  );
$$;
REVOKE ALL ON FUNCTION public.gwa_profile_is_deleted(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.gwa_profile_is_deleted(uuid) TO anon, authenticated, service_role;

-- Lecteur autorisé à voir un profil supprimé : le titulaire lui-même ou un super_admin actif.
CREATE OR REPLACE FUNCTION public.gwa_deleted_profile_visible_to_reader(p_user uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT NOT public.gwa_profile_is_deleted(p_user)
      OR p_user = (SELECT auth.uid())
      OR COALESCE(public.is_super_admin((SELECT auth.uid())), false);
$$;
REVOKE ALL ON FUNCTION public.gwa_deleted_profile_visible_to_reader(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.gwa_deleted_profile_visible_to_reader(uuid) TO anon, authenticated, service_role;

DROP POLICY IF EXISTS profiles_hide_deleted_select ON public.profiles;
CREATE POLICY profiles_hide_deleted_select ON public.profiles
  AS RESTRICTIVE FOR SELECT TO anon, authenticated
  USING (deleted_at IS NULL OR id = (SELECT auth.uid()) OR COALESCE(public.is_super_admin((SELECT auth.uid())), false));

DROP POLICY IF EXISTS products_hide_deleted_seller_select ON public.products;
CREATE POLICY products_hide_deleted_seller_select ON public.products
  AS RESTRICTIVE FOR SELECT TO anon, authenticated
  USING (public.gwa_deleted_profile_visible_to_reader(seller_id));

DROP POLICY IF EXISTS reviews_hide_deleted_profiles_select ON public.reviews;
CREATE POLICY reviews_hide_deleted_profiles_select ON public.reviews
  AS RESTRICTIVE FOR SELECT TO anon, authenticated
  USING (public.gwa_deleted_profile_visible_to_reader(seller_id) AND public.gwa_deleted_profile_visible_to_reader(reviewer_id));

DROP POLICY IF EXISTS posts_hide_deleted_author_select ON public.posts;
CREATE POLICY posts_hide_deleted_author_select ON public.posts
  AS RESTRICTIVE FOR SELECT TO anon, authenticated
  USING (public.gwa_deleted_profile_visible_to_reader(author_id));

DROP POLICY IF EXISTS post_comments_hide_deleted_author_select ON public.post_comments;
CREATE POLICY post_comments_hide_deleted_author_select ON public.post_comments
  AS RESTRICTIVE FOR SELECT TO anon, authenticated
  USING (public.gwa_deleted_profile_visible_to_reader(author_id));

DROP POLICY IF EXISTS followers_hide_deleted_profiles_select ON public.followers;
CREATE POLICY followers_hide_deleted_profiles_select ON public.followers
  AS RESTRICTIVE FOR SELECT TO anon, authenticated
  USING (public.gwa_deleted_profile_visible_to_reader(follower_id) AND public.gwa_deleted_profile_visible_to_reader(following_id));

DROP POLICY IF EXISTS cooperative_members_hide_deleted_select ON public.cooperative_members;
CREATE POLICY cooperative_members_hide_deleted_select ON public.cooperative_members
  AS RESTRICTIVE FOR SELECT TO anon, authenticated
  USING (public.gwa_deleted_profile_visible_to_reader(user_id));

DROP POLICY IF EXISTS rfq_requests_hide_deleted_buyer_select ON public.rfq_requests;
CREATE POLICY rfq_requests_hide_deleted_buyer_select ON public.rfq_requests
  AS RESTRICTIVE FOR SELECT TO anon, authenticated
  USING (public.gwa_deleted_profile_visible_to_reader(buyer_id));

-- 8. P1 (Coordinator 16/12) — Pas de contournement par suppression puis recréation.
--    8a. Un membre ne peut plus supprimer SA ligne profiles s'il est suspendu, supprimé logiquement
--        ou marqué faux profil (Copilot P1 : DELETE puis INSERT avec un JWT encore valide).
DROP POLICY IF EXISTS profiles_block_blocked_member_delete ON public.profiles;
CREATE POLICY profiles_block_blocked_member_delete ON public.profiles
  AS RESTRICTIVE FOR DELETE TO anon, authenticated
  USING (NOT (COALESCE(is_suspended, false) OR deleted_at IS NOT NULL OR moderation_flag IS NOT NULL));

--    8b. Empreintes pseudonymisées (HMAC-SHA256 salé) de l'e-mail, de l'e-mail lié et du téléphone.
--        Sel : généré à l'application, gardé dans Supabase Vault (nom gwa_profile_blocklist_pepper),
--        jamais dans une table publique ni dans ce fichier. Aucune PII en clair.
--        Conservation (avis Juridique du 09/12/2026) : comme le journal des suppressions, 5 ans
--        après la purge (2a) ; tant que le profil n'est pas purgé (grâce, refus comptable ou FK),
--        l'empreinte reste active. Durée à valider par un avocat (voir note).
CREATE TABLE IF NOT EXISTS public.profile_identity_blocklist (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_user_id uuid NOT NULL,
  identifier_kind text NOT NULL CHECK (identifier_kind IN ('email', 'phone')),
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  reason_code text NOT NULL
    CHECK (reason_code IN ('fake_profile', 'duplicate_account', 'fraud_suspected', 'abuse', 'user_request', 'legal_request', 'other', 'suspended')),
  created_at timestamptz NOT NULL DEFAULT now(),
  purged_at timestamptz,
  retention_until date,
  released_at timestamptz,
  -- Portée : « deletion » (suppression par GWA, faux profil) ou « suspension » (simple suspension :
  -- empreinte supprimée dès la levée de la suspension ou si la contestation aboutit, avis C).
  scope text NOT NULL DEFAULT 'deletion' CHECK (scope IN ('deletion', 'suspension')),
  CONSTRAINT profile_identity_blocklist_unique UNIQUE (subject_user_id, identifier_kind, fingerprint)
);
ALTER TABLE public.profile_identity_blocklist ADD COLUMN IF NOT EXISTS scope text NOT NULL DEFAULT 'deletion';
CREATE INDEX IF NOT EXISTS idx_profile_identity_blocklist_fp
  ON public.profile_identity_blocklist (identifier_kind, fingerprint) WHERE released_at IS NULL;

CREATE OR REPLACE FUNCTION public.gwa_blocklist_retention_years()
RETURNS integer
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$ SELECT LEAST(5, GREATEST(0, COALESCE((SELECT value_int FROM public.profile_deletion_settings WHERE key = 'blocklist_retention_years'), 5))) $$;
REVOKE ALL ON FUNCTION public.gwa_blocklist_retention_years() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.gwa_blocklist_retention_years() TO service_role;

-- Gel de l'empreinte pendant un litige (avis C) : litige ouvert impliquant le sujet, ou gel manuel actif.
CREATE OR REPLACE FUNCTION public.gwa_blocklist_subject_frozen(p_user uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.disputes d
    LEFT JOIN public.orders o ON o.id = d.order_id
    WHERE d.status IN ('open', 'under_review', 'escalated')
      AND (d.opened_by = p_user OR o.buyer_id = p_user OR o.seller_id = p_user)
  ) OR EXISTS (
    SELECT 1 FROM public.profile_deletion_holds h WHERE h.target_user_id = p_user AND h.released_at IS NULL
  );
$$;
REVOKE ALL ON FUNCTION public.gwa_blocklist_subject_frozen(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.gwa_blocklist_subject_frozen(uuid) TO service_role;
ALTER TABLE public.profile_identity_blocklist ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.profile_identity_blocklist FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.profile_identity_blocklist TO service_role;

DO $pepper$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'gwa_profile_blocklist_pepper') THEN
    PERFORM vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'gwa_profile_blocklist_pepper',
                                'Sel HMAC des empreintes anti-réinscription (093). Ne pas supprimer tant que des empreintes existent.');
  END IF;
END
$pepper$;

CREATE OR REPLACE FUNCTION public.gwa_identity_fingerprint(p_kind text, p_value text)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_norm text;
  v_pepper text;
BEGIN
  IF p_value IS NULL OR btrim(p_value) = '' THEN
    RETURN NULL;
  END IF;
  IF p_kind = 'email' THEN
    -- E-mail : minuscules, sans aucun espace (avis Juridique C).
    v_norm := lower(regexp_replace(p_value, '\s', '', 'g'));
  ELSIF p_kind = 'phone' THEN
    -- Téléphone : E.164 (+ puis indicatif pays et numéro), avis Juridique C.
    v_norm := regexp_replace(p_value, '[^0-9]', '', 'g');
    IF v_norm LIKE '00%' THEN
      v_norm := substr(v_norm, 3);
    END IF;
    -- Numéro ivoirien national à 10 chiffres : indicatif 225 ajouté.
    IF length(v_norm) = 10 THEN
      v_norm := '225' || v_norm;
    END IF;
    IF v_norm = '' THEN
      RETURN NULL;
    END IF;
    v_norm := '+' || v_norm;
  ELSE
    RETURN NULL;
  END IF;
  SELECT decrypted_secret INTO v_pepper FROM vault.decrypted_secrets WHERE name = 'gwa_profile_blocklist_pepper';
  IF v_pepper IS NULL THEN
    RAISE EXCEPTION 'BLOCKLIST_PEPPER_MISSING';
  END IF;
  RETURN encode(extensions.hmac(convert_to(p_kind || ':' || v_norm, 'UTF8'), convert_to(v_pepper, 'UTF8'), 'sha256'), 'hex');
END;
$$;
REVOKE ALL ON FUNCTION public.gwa_identity_fingerprint(text, text) FROM PUBLIC, anon, authenticated, service_role;

-- Enregistre les empreintes d'un profil (idempotent).
CREATE OR REPLACE FUNCTION public.gwa_blocklist_record_profile(p_user uuid, p_reason text, p_scope text DEFAULT 'deletion')
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  r record;
  v_auth_email text;
  v_auth_phone text;
  v_n integer := 0;
  v_fp text;
  k record;
BEGIN
  SELECT p.email, p.linked_email, p.phone INTO r FROM public.profiles p WHERE p.id = p_user;
  SELECT u.email, u.phone INTO v_auth_email, v_auth_phone FROM auth.users u WHERE u.id = p_user;
  FOR k IN
    SELECT 'email'::text AS kind, v AS val FROM unnest(ARRAY[r.email, r.linked_email, v_auth_email]) v
    UNION ALL
    SELECT 'phone', v FROM unnest(ARRAY[r.phone, v_auth_phone]) v
  LOOP
    v_fp := public.gwa_identity_fingerprint(k.kind, k.val);
    IF v_fp IS NOT NULL THEN
      INSERT INTO public.profile_identity_blocklist (subject_user_id, identifier_kind, fingerprint, reason_code, scope)
      VALUES (p_user, k.kind, v_fp, COALESCE(p_reason, 'other'), CASE WHEN p_scope = 'suspension' THEN 'suspension' ELSE 'deletion' END)
      ON CONFLICT ON CONSTRAINT profile_identity_blocklist_unique DO UPDATE
        -- Une suppression l'emporte sur une simple suspension.
        SET scope = CASE WHEN EXCLUDED.scope = 'deletion' THEN 'deletion' ELSE public.profile_identity_blocklist.scope END;
      v_n := v_n + 1;
    END IF;
  END LOOP;
  RETURN v_n;
END;
$$;
DROP FUNCTION IF EXISTS public.gwa_blocklist_record_profile(uuid, text);
REVOKE ALL ON FUNCTION public.gwa_blocklist_record_profile(uuid, text, text) FROM PUBLIC, anon, authenticated, service_role;

-- Suppression logique → empreintes (origine GWA seulement : une demande du titulaire lui-même
-- n'interdit pas sa réinscription, avis Juridique « après purge… réinscription »).
-- QA P2 (16/12) : marqueur de suppression logique par id de profil, pour TOUS les motifs (user_request
-- compris), pendant la grâce. Aucune donnée personnelle (id technique, date, code motif), distinct des
-- empreintes anti-réinscription (aucune empreinte pour une demande du titulaire). Supprimé à la
-- restauration (gwa_restore_profile) et à la purge (cascade depuis auth.users). Sert au trigger de
-- recréation (trg_3) pour reposer deleted_at et le blocage si la ligne profiles est recréée.
CREATE TABLE IF NOT EXISTS public.profile_deletion_markers (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  deleted_at timestamptz NOT NULL,
  reason_code text CHECK (reason_code IS NULL OR reason_code IN ('fake_profile', 'duplicate_account', 'fraud_suspected', 'abuse', 'user_request', 'legal_request', 'other')),
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.profile_deletion_markers ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.profile_deletion_markers FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.profile_deletion_markers TO service_role;

CREATE OR REPLACE FUNCTION public.gwa_blocklist_on_soft_delete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL THEN
    INSERT INTO public.profile_deletion_markers (user_id, deleted_at, reason_code)
    VALUES (NEW.id, NEW.deleted_at, NEW.deletion_reason)
    ON CONFLICT (user_id) DO NOTHING;
  END IF;
  IF NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL AND COALESCE(NEW.deletion_reason, '') <> 'user_request' THEN
    PERFORM public.gwa_blocklist_record_profile(NEW.id, COALESCE(NEW.deletion_reason, 'other'), 'deletion');
  END IF;
  -- Réactivation : empreintes supprimées (sauf gel par litige), faites par gwa_restore_profile.
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.gwa_blocklist_on_soft_delete() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_2_blocklist_on_soft_delete ON public.profiles;
CREATE TRIGGER trg_2_blocklist_on_soft_delete
  AFTER UPDATE OF deleted_at ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.gwa_blocklist_on_soft_delete();

-- Simple suspension (sans suppression) → empreintes de portée « suspension » ; levée de la
-- suspension → empreintes de suspension SUPPRIMÉES (avis Juridique C), sauf gel par litige.
CREATE OR REPLACE FUNCTION public.gwa_blocklist_on_suspension()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF COALESCE(NEW.is_suspended, false) AND NOT COALESCE(OLD.is_suspended, false) AND NEW.deleted_at IS NULL THEN
    PERFORM public.gwa_blocklist_record_profile(NEW.id, 'suspended', 'suspension');
  ELSIF NOT COALESCE(NEW.is_suspended, false) AND COALESCE(OLD.is_suspended, false) AND NEW.deleted_at IS NULL THEN
    DELETE FROM public.profile_identity_blocklist b
    WHERE b.subject_user_id = NEW.id AND b.scope = 'suspension'
      AND NOT public.gwa_blocklist_subject_frozen(b.subject_user_id);
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.gwa_blocklist_on_suspension() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_2_blocklist_on_suspension ON public.profiles;
CREATE TRIGGER trg_2_blocklist_on_suspension
  AFTER UPDATE OF is_suspended ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.gwa_blocklist_on_suspension();

-- Profil supprimé (ligne profiles, ou compte auth puis cascade) alors qu'il est suspendu, supprimé
-- logiquement ou marqué faux profil → empreintes AVANT l'effacement de l'identité ; échéance =
-- purge + durée paramétrée (≤ 5 ans).
CREATE OR REPLACE FUNCTION public.gwa_blocklist_on_profile_delete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF OLD.deleted_at IS NOT NULL OR COALESCE(OLD.is_suspended, false) OR OLD.moderation_flag IS NOT NULL THEN
    IF COALESCE(OLD.deletion_reason, '') <> 'user_request' THEN
      PERFORM public.gwa_blocklist_record_profile(OLD.id,
        COALESCE(OLD.deletion_reason, CASE WHEN OLD.moderation_flag = 'fake_profile' THEN 'fake_profile' ELSE 'suspended' END),
        CASE WHEN OLD.deleted_at IS NULL AND OLD.moderation_flag IS NULL THEN 'suspension' ELSE 'deletion' END);
    END IF;
    UPDATE public.profile_identity_blocklist
    SET purged_at = COALESCE(purged_at, now()),
        retention_until = COALESCE(retention_until, (now() + make_interval(years => public.gwa_blocklist_retention_years()))::date),
        scope = CASE WHEN OLD.deleted_at IS NOT NULL OR OLD.moderation_flag IS NOT NULL THEN 'deletion' ELSE scope END
    WHERE subject_user_id = OLD.id;
  END IF;
  RETURN OLD;
END;
$$;
REVOKE ALL ON FUNCTION public.gwa_blocklist_on_profile_delete() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_2_blocklist_on_profile_delete ON public.profiles;
CREATE TRIGGER trg_2_blocklist_on_profile_delete
  BEFORE DELETE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.gwa_blocklist_on_profile_delete();

-- Purge des empreintes échues (durée paramétrée) : job supervisé. Une empreinte gelée par un litige
-- n'est pas purgée. Retourne le nombre de lignes supprimées.
CREATE OR REPLACE FUNCTION public.gwa_blocklist_purge_expired()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE v_n integer;
BEGIN
  DELETE FROM public.profile_identity_blocklist b
  WHERE b.retention_until IS NOT NULL AND b.retention_until < current_date
    AND NOT public.gwa_blocklist_subject_frozen(b.subject_user_id);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END;
$$;
REVOKE ALL ON FUNCTION public.gwa_blocklist_purge_expired() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.gwa_blocklist_purge_expired() TO service_role;

-- Contrôle à l'inscription (handle_new_user insère profiles) et à toute insertion / changement
-- d'identifiant. AUCUN refus automatique (avis Juridique C) : une correspondance place le compte
-- dans la file de revue humaine (profile_identity_reviews, statut pending).
-- QA P1.2 : si la ligne profiles d'un compte supprimé ou suspendu est supprimée puis recréée
-- (même id), l'état deleted_at / is_suspended / moderation_flag est REPOSÉ depuis la blocklist.
CREATE OR REPLACE FUNCTION public.gwa_blocklist_check_profile()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_auth_email text;
  v_auth_phone text;
  k record;
  v_fp text;
  v_match record;
  v_same record;
  v_marker record;
BEGIN
  IF TG_OP = 'UPDATE'
     AND NEW.email IS NOT DISTINCT FROM OLD.email
     AND NEW.linked_email IS NOT DISTINCT FROM OLD.linked_email
     AND NEW.phone IS NOT DISTINCT FROM OLD.phone THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    -- Marqueur de grâce (tous motifs) : la ligne recréée reste supprimée et bloquée.
    SELECT m.deleted_at, m.reason_code INTO v_marker FROM public.profile_deletion_markers m WHERE m.user_id = NEW.id;
    IF FOUND THEN
      NEW.deleted_at := COALESCE(NEW.deleted_at, v_marker.deleted_at);
      NEW.deletion_reason := COALESCE(NEW.deletion_reason, v_marker.reason_code);
      NEW.is_suspended := true;
      NEW.suspended_at := COALESCE(NEW.suspended_at, now());
      NEW.suspended_reason := COALESCE(NEW.suspended_reason, v_marker.reason_code);
      IF v_marker.reason_code = 'fake_profile' THEN
        NEW.moderation_flag := COALESCE(NEW.moderation_flag, 'fake_profile');
      END IF;
    END IF;
    SELECT b.scope, b.reason_code INTO v_same
    FROM public.profile_identity_blocklist b
    WHERE b.subject_user_id = NEW.id AND b.released_at IS NULL
      AND (b.retention_until IS NULL OR b.retention_until >= current_date)
    ORDER BY (b.scope = 'deletion') DESC
    LIMIT 1;
    IF FOUND THEN
      NEW.is_suspended := true;
      NEW.suspended_at := COALESCE(NEW.suspended_at, now());
      IF v_same.scope = 'deletion' THEN
        NEW.deleted_at := COALESCE(NEW.deleted_at, now());
        IF v_same.reason_code IN ('fake_profile', 'duplicate_account', 'fraud_suspected', 'abuse', 'legal_request', 'other') THEN
          NEW.deletion_reason := COALESCE(NEW.deletion_reason, v_same.reason_code);
        END IF;
        IF v_same.reason_code = 'fake_profile' THEN
          NEW.moderation_flag := COALESCE(NEW.moderation_flag, 'fake_profile');
        END IF;
      END IF;
      INSERT INTO public.profile_identity_reviews (user_id, matched_subject_user_id, identifier_kind, trigger_op)
      VALUES (NEW.id, NEW.id, 'email', 'INSERT')
      ON CONFLICT (user_id) WHERE status = 'pending' DO NOTHING;
      RETURN NEW;
    END IF;
  END IF;

  SELECT u.email, u.phone INTO v_auth_email, v_auth_phone FROM auth.users u WHERE u.id = NEW.id;
  FOR k IN
    SELECT 'email'::text AS kind, v AS val FROM unnest(ARRAY[NEW.email, NEW.linked_email, v_auth_email]) v
    UNION ALL
    SELECT 'phone', v FROM unnest(ARRAY[NEW.phone, v_auth_phone]) v
  LOOP
    v_fp := public.gwa_identity_fingerprint(k.kind, k.val);
    IF v_fp IS NULL THEN
      CONTINUE;
    END IF;
    SELECT b.subject_user_id INTO v_match
    FROM public.profile_identity_blocklist b
    WHERE b.identifier_kind = k.kind
      AND b.fingerprint = v_fp
      AND b.released_at IS NULL
      AND (b.retention_until IS NULL OR b.retention_until >= current_date)
      -- Mise à jour de son propre compte (même id) : pas de revue.
      AND NOT (b.subject_user_id = NEW.id AND TG_OP = 'UPDATE')
    LIMIT 1;
    IF FOUND THEN
      INSERT INTO public.profile_identity_reviews (user_id, matched_subject_user_id, identifier_kind, trigger_op)
      VALUES (NEW.id, v_match.subject_user_id, k.kind, TG_OP)
      ON CONFLICT (user_id) WHERE status = 'pending' DO NOTHING;
      EXIT;
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.gwa_blocklist_check_profile() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_3_blocklist_check_profile ON public.profiles;
CREATE TRIGGER trg_3_blocklist_check_profile
  BEFORE INSERT OR UPDATE OF email, linked_email, phone ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.gwa_blocklist_check_profile();

-- Décision humaine sur une revue (service_role) : « cleared » (pas de lien : écritures rendues)
-- ou « confirmed » (lien confirmé : profil suspendu). Journalisée par l'appelant. Aucune PII.
CREATE OR REPLACE FUNCTION public.gwa_identity_review_decide(p_review uuid, p_decision text, p_actor uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE v_user uuid;
BEGIN
  IF p_decision NOT IN ('cleared', 'confirmed') THEN
    RAISE EXCEPTION 'DECISION_INVALID';
  END IF;
  UPDATE public.profile_identity_reviews
  SET status = p_decision, decided_by = p_actor, decided_at = now()
  WHERE id = p_review AND status = 'pending'
  RETURNING user_id INTO v_user;
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'REVIEW_NOT_FOUND_OR_DECIDED';
  END IF;
  IF p_decision = 'confirmed' THEN
    UPDATE public.profiles SET is_suspended = true, suspended_at = COALESCE(suspended_at, now()), updated_at = now()
    WHERE id = v_user;
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.gwa_identity_review_decide(uuid, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.gwa_identity_review_decide(uuid, text, uuid) TO service_role;

-- Message neutre montré au titulaire pendant la revue (aucune qualification, avis C).
CREATE OR REPLACE FUNCTION public.gwa_current_identity_review_pending()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$ SELECT EXISTS (SELECT 1 FROM public.profile_identity_reviews r WHERE r.user_id = auth.uid() AND r.status = 'pending') $$;
REVOKE ALL ON FUNCTION public.gwa_current_identity_review_pending() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gwa_current_identity_review_pending() TO authenticated, service_role;

-- 9. QA P1.3 — Fenêtre résiduelle de l'access token (≈ 1 h) : garde RESTRICTIVE générique sur
--    INSERT / UPDATE / DELETE, pour authenticated, sur TOUTES les tables du schéma public dont la RLS
--    est active et sur lesquelles authenticated a un droit d'écriture (liste lue dans le catalogue à
--    l'application : suit les tables existantes). Un membre supprimé, suspendu ou en revue d'identité
--    ne peut plus écrire (messages, orders, reviews, withdrawal_requests…). products et profiles
--    gardent aussi leurs policies dédiées. Exception : profiles INSERT (la recréation est traitée par
--    trg_3, qui repose l'état). Les policies RESTRICTIVE se combinent en ET avec les policies existantes.
DO $guard$
DECLARE
  t record;
BEGIN
  FOR t IN
    SELECT c.relname
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND c.relrowsecurity
      AND (has_table_privilege('authenticated', c.oid, 'INSERT')
        OR has_table_privilege('authenticated', c.oid, 'UPDATE')
        OR has_table_privilege('authenticated', c.oid, 'DELETE'))
    ORDER BY c.relname
  LOOP
    IF t.relname <> 'profiles' THEN
      EXECUTE format('DROP POLICY IF EXISTS gwa_block_blocked_member_insert ON public.%I', t.relname);
      EXECUTE format('CREATE POLICY gwa_block_blocked_member_insert ON public.%I AS RESTRICTIVE FOR INSERT TO authenticated WITH CHECK (NOT public.gwa_current_member_blocked())', t.relname);
    END IF;
    EXECUTE format('DROP POLICY IF EXISTS gwa_block_blocked_member_update ON public.%I', t.relname);
    EXECUTE format('CREATE POLICY gwa_block_blocked_member_update ON public.%I AS RESTRICTIVE FOR UPDATE TO authenticated USING (NOT public.gwa_current_member_blocked()) WITH CHECK (NOT public.gwa_current_member_blocked())', t.relname);
    EXECUTE format('DROP POLICY IF EXISTS gwa_block_blocked_member_delete ON public.%I', t.relname);
    EXECUTE format('CREATE POLICY gwa_block_blocked_member_delete ON public.%I AS RESTRICTIVE FOR DELETE TO authenticated USING (NOT public.gwa_current_member_blocked())', t.relname);
  END LOOP;
END
$guard$;

-- 10. Avis Juridique B — approbation de purge.
--     approval_valid_until = max(approved_at, grace_until) + 7 jours, posé par trigger.
--     Journal des expirations, réapprobations, alertes et escalades (codes neutres, aucune PII).
ALTER TABLE public.profile_deletion_requests
  ADD COLUMN IF NOT EXISTS approval_valid_until timestamptz,
  ADD COLUMN IF NOT EXISTS approval_round integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS escalated_at timestamptz,
  ADD COLUMN IF NOT EXISTS alert_code text,
  -- QA P2.9 : motif user_request traçable (canal, date, référence de vérification d'identité, art. 31).
  ADD COLUMN IF NOT EXISTS request_channel text,
  ADD COLUMN IF NOT EXISTS request_received_at timestamptz,
  ADD COLUMN IF NOT EXISTS identity_check_ref text;
ALTER TABLE public.profile_deletion_requests DROP CONSTRAINT IF EXISTS profile_deletion_requests_channel_check;
ALTER TABLE public.profile_deletion_requests
  ADD CONSTRAINT profile_deletion_requests_channel_check
  CHECK (request_channel IS NULL OR request_channel IN ('email', 'in_app', 'support', 'postal', 'phone', 'other'));
ALTER TABLE public.profile_deletion_requests DROP CONSTRAINT IF EXISTS profile_deletion_requests_identity_ref_check;
ALTER TABLE public.profile_deletion_requests
  ADD CONSTRAINT profile_deletion_requests_identity_ref_check
  CHECK (identity_check_ref IS NULL OR identity_check_ref ~ '^[A-Za-z0-9_-]{3,64}$');
ALTER TABLE public.profile_deletion_requests DROP CONSTRAINT IF EXISTS profile_deletion_requests_alert_check;
ALTER TABLE public.profile_deletion_requests
  ADD CONSTRAINT profile_deletion_requests_alert_check
  CHECK (alert_code IS NULL OR alert_code IN ('APPROVAL_EXPIRED_REOPENED', 'ABSOLUTE_DEADLINE_ESCALATED'));
-- user_request : canal, date et référence obligatoires (traçabilité de la demande).
ALTER TABLE public.profile_deletion_requests DROP CONSTRAINT IF EXISTS profile_deletion_requests_user_request_traced;
ALTER TABLE public.profile_deletion_requests
  ADD CONSTRAINT profile_deletion_requests_user_request_traced
  CHECK (reason_code <> 'user_request' OR (request_channel IS NOT NULL AND request_received_at IS NOT NULL AND identity_check_ref IS NOT NULL));

CREATE TABLE IF NOT EXISTS public.profile_deletion_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id uuid NOT NULL,
  pseudo_id uuid,
  event_code text NOT NULL CHECK (event_code IN ('APPROVAL_EXPIRED', 'APPROVAL_REOPENED', 'REAPPROVED', 'ALERT_RESPONSIBLE', 'ESCALATED_SUPER_ADMIN', 'ANONYMIZED_FALLBACK', 'LIMITED_PROCESSING', 'PURGE_CLAIMED', 'PURGE_ABORTED_STATE_CHANGED', 'AUTH_IDENTITY_ANONYMIZED', 'AUTH_USER_DELETED_SQL')),
  actor uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_profile_deletion_events_request ON public.profile_deletion_events (request_id, created_at);
-- QA @763432a : trace de la suppression SQL du compte auth (le DELETE SQL n'écrit pas l'audit GoTrue « user deleted »).
ALTER TABLE public.profile_deletion_events DROP CONSTRAINT IF EXISTS profile_deletion_events_event_code_check;
ALTER TABLE public.profile_deletion_events ADD CONSTRAINT profile_deletion_events_event_code_check
  CHECK (event_code IN ('APPROVAL_EXPIRED', 'APPROVAL_REOPENED', 'REAPPROVED', 'ALERT_RESPONSIBLE', 'ESCALATED_SUPER_ADMIN', 'ANONYMIZED_FALLBACK', 'LIMITED_PROCESSING', 'PURGE_CLAIMED', 'PURGE_ABORTED_STATE_CHANGED', 'AUTH_IDENTITY_ANONYMIZED', 'AUTH_USER_DELETED_SQL'));
ALTER TABLE public.profile_deletion_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.profile_deletion_events FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON TABLE public.profile_deletion_events TO service_role;

CREATE OR REPLACE FUNCTION public.gwa_set_approval_valid_until()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.status = 'approved' AND NEW.approved_at IS NOT NULL
     AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'approved' OR OLD.approved_at IS DISTINCT FROM NEW.approved_at
          OR OLD.grace_until IS DISTINCT FROM NEW.grace_until) THEN
    NEW.approval_valid_until := GREATEST(NEW.approved_at, COALESCE(NEW.grace_until, NEW.approved_at))
                                + make_interval(days => public.gwa_deletion_approval_valid_days());
  END IF;
  IF NEW.status = 'approved' AND NEW.approved_at IS NOT NULL
     AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'approved') THEN
    NEW.approval_round := COALESCE(NEW.approval_round, 0) + 1;
    IF NEW.approval_round > 1 THEN
      INSERT INTO public.profile_deletion_events (request_id, pseudo_id, event_code, actor)
      VALUES (NEW.id, NEW.pseudo_id, 'REAPPROVED', NEW.approved_by);
    END IF;
    NEW.alert_code := NULL;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.gwa_set_approval_valid_until() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_approval_valid_until ON public.profile_deletion_requests;
CREATE TRIGGER trg_approval_valid_until
  BEFORE INSERT OR UPDATE ON public.profile_deletion_requests
  FOR EACH ROW EXECUTE FUNCTION public.gwa_set_approval_valid_until();

-- Approbation expirée → journalisée, puis NOUVELLE tâche d'approbation immédiate (retour « pending »),
-- alerte du responsable. Ne touche JAMAIS grace_until ni initiated_at (le compteur de grâce n'est pas
-- remis à zéro). Échéance absolue : 30 jours après la demande ; au-delà, sans gel documenté,
-- escalade au super_admin. À appeler périodiquement (job) et avant toute décision.
CREATE OR REPLACE FUNCTION public.gwa_process_approval_expirations()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  r record;
  v_n integer := 0;
  v_hold boolean;
BEGIN
  FOR r IN
    SELECT * FROM public.profile_deletion_requests
    WHERE kind = 'hard' AND status = 'approved'
      AND COALESCE(approval_valid_until, approved_at + make_interval(days => public.gwa_deletion_approval_valid_days())) < now()
    FOR UPDATE
  LOOP
    INSERT INTO public.profile_deletion_events (request_id, pseudo_id, event_code) VALUES (r.id, r.pseudo_id, 'APPROVAL_EXPIRED');
    UPDATE public.profile_deletion_requests
    SET status = 'pending', approved_by = NULL, approved_at = NULL, approval_valid_until = NULL,
        last_error = 'APPROVAL_EXPIRED', last_attempt_at = now(),
        alert_code = 'APPROVAL_EXPIRED_REOPENED'
    WHERE id = r.id;
    INSERT INTO public.profile_deletion_events (request_id, pseudo_id, event_code) VALUES (r.id, r.pseudo_id, 'APPROVAL_REOPENED');
    IF r.origin = 'user' THEN
      INSERT INTO public.profile_deletion_events (request_id, pseudo_id, event_code) VALUES (r.id, r.pseudo_id, 'ALERT_RESPONSIBLE');
    END IF;
    v_n := v_n + 1;
  END LOOP;

  -- Échéance absolue 30 jours après la demande (origine user), sans gel documenté → escalade.
  FOR r IN
    SELECT * FROM public.profile_deletion_requests
    WHERE kind = 'hard' AND origin = 'user' AND status IN ('pending', 'approved')
      AND escalated_at IS NULL AND initiated_at + interval '30 days' < now()
    FOR UPDATE
  LOOP
    v_hold := COALESCE(array_length(public.gwa_profile_deletion_blockers(r.target_user_id), 1), 0) > 0;
    IF NOT v_hold THEN
      UPDATE public.profile_deletion_requests SET escalated_at = now(), alert_code = 'ABSOLUTE_DEADLINE_ESCALATED' WHERE id = r.id;
      INSERT INTO public.profile_deletion_events (request_id, pseudo_id, event_code) VALUES (r.id, r.pseudo_id, 'ESCALATED_SUPER_ADMIN');
    END IF;
  END LOOP;
  RETURN v_n;
END;
$$;
REVOKE ALL ON FUNCTION public.gwa_process_approval_expirations() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.gwa_process_approval_expirations() TO service_role;

-- Clôture : validité selon approval_valid_until ; gels revérifiés par l'API juste avant (étape 2).
CREATE OR REPLACE FUNCTION public.gwa_mark_deletion_executed(p_request uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  UPDATE public.profile_deletion_requests
  SET status = 'executed',
      executed_at = COALESCE(executed_at, now()),
      audit_retention_until = COALESCE(audit_retention_until, (now() + interval '5 years')::date),
      target_user_id = NULL,
      attempt_count = attempt_count + 1,
      last_attempt_at = now(),
      last_error = NULL
  WHERE id = p_request AND kind = 'hard'
    AND (status = 'executed'
         OR (status = 'approved'
             AND COALESCE(approval_valid_until, approved_at + make_interval(days => public.gwa_deletion_approval_valid_days())) >= now()));
  IF NOT FOUND THEN
    RAISE EXCEPTION 'REQUEST_NOT_FOUND_OR_APPROVAL_EXPIRED';
  END IF;
END;
$$;

-- 11. Avis Juridique 3 / QA P1.4-8 — purge : pseudonymisation des auteurs d'audit, effacement des
--     champs libres de contact_messages, troncature des IP ; repli par anonymisation irréversible.
--     Les FK audit_logs.user_id et order_audit_log.performed_by (ON DELETE SET NULL vers auth.users)
--     sont retirées pour pouvoir écrire un pseudo_id aléatoire (tombstone sans donnée personnelle).
--     Rollback : FK recréées à l'identique.
ALTER TABLE public.audit_logs DROP CONSTRAINT IF EXISTS audit_logs_user_id_fkey;
ALTER TABLE public.order_audit_log DROP CONSTRAINT IF EXISTS order_audit_log_performed_by_fkey;

-- Correspondance interne user_id → pseudo_id (accès service_role en lecture seule ; détruite au rollback).
CREATE TABLE IF NOT EXISTS public.profile_purge_pseudonyms (
  user_id uuid PRIMARY KEY,
  pseudo_id uuid NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- QA P2 (16/12) : durée paramétrable (profile_deletion_settings.pseudonym_retention_years).
  retention_until date,
  -- Repli irréversible appliqué (QA P1.3 16/12) : la réactivation est alors refusée.
  anonymized_at timestamptz
);
ALTER TABLE public.profile_purge_pseudonyms ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.profile_purge_pseudonyms FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.profile_purge_pseudonyms TO service_role;

CREATE OR REPLACE FUNCTION public.gwa_pseudonym_retention_years()
RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT LEAST(10, GREATEST(1, COALESCE(
    (SELECT value_int FROM public.profile_deletion_settings WHERE key = 'pseudonym_retention_years'), 5)));
$$;
REVOKE ALL ON FUNCTION public.gwa_pseudonym_retention_years() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.gwa_pseudonym_retention_years() TO service_role;

-- Destruction des correspondances échues (sauf gel actif) : les lignes d'audit gardent un pseudo_id
-- qui ne renvoie plus à personne. Planifiée par l'exploitation (service_role). Retourne le nombre.
CREATE OR REPLACE FUNCTION public.gwa_pseudonyms_purge_expired()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE v_count integer;
BEGIN
  DELETE FROM public.profile_purge_pseudonyms m
  WHERE m.retention_until IS NOT NULL AND m.retention_until < current_date
    AND NOT EXISTS (SELECT 1 FROM public.profile_deletion_holds h WHERE h.target_user_id = m.user_id AND h.released_at IS NULL);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;
REVOKE ALL ON FUNCTION public.gwa_pseudonyms_purge_expired() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.gwa_pseudonyms_purge_expired() TO service_role;

CREATE OR REPLACE FUNCTION public.gwa_purge_pseudo_for(p_user uuid)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE v_pseudo uuid;
BEGIN
  SELECT pseudo_id INTO v_pseudo FROM public.profile_purge_pseudonyms WHERE user_id = p_user;
  IF v_pseudo IS NOT NULL THEN RETURN v_pseudo; END IF;
  SELECT pseudo_id INTO v_pseudo FROM public.profile_deletion_requests
  WHERE target_user_id = p_user ORDER BY initiated_at DESC LIMIT 1;
  IF v_pseudo IS NULL THEN v_pseudo := gen_random_uuid(); END IF;
  INSERT INTO public.profile_purge_pseudonyms (user_id, pseudo_id, retention_until)
  VALUES (p_user, v_pseudo, (now() + make_interval(years => public.gwa_pseudonym_retention_years()))::date)
  ON CONFLICT (user_id) DO NOTHING;
  RETURN v_pseudo;
END;
$$;
REVOKE ALL ON FUNCTION public.gwa_purge_pseudo_for(uuid) FROM PUBLIC, anon, authenticated, service_role;

-- Troncature IP : IPv4 sans le dernier octet, IPv6 sans les 80 derniers bits (avis 5).
CREATE OR REPLACE FUNCTION public.gwa_truncate_ip(p_ip text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
DECLARE v inet;
BEGIN
  IF p_ip IS NULL OR btrim(p_ip) = '' THEN RETURN p_ip; END IF;
  BEGIN
    v := btrim(p_ip)::inet;
  EXCEPTION WHEN others THEN
    RETURN NULL;
  END;
  IF family(v) = 4 THEN
    RETURN host(network(set_masklen(v, 24)));
  END IF;
  RETURN host(network(set_masklen(v, 48)));
END;
$$;
REVOKE ALL ON FUNCTION public.gwa_truncate_ip(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.gwa_truncate_ip(text) TO service_role;

-- Avant la suppression du compte auth : pseudonymiser les auteurs, tronquer les IP, effacer les
-- champs libres de contact_messages (user_id y passe à NULL par la FK SET NULL : accepté).
CREATE OR REPLACE FUNCTION public.gwa_pseudonymize_audit_before_purge()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE v_pseudo uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = OLD.id AND p.deleted_at IS NOT NULL) THEN
    RETURN OLD;
  END IF;
  v_pseudo := public.gwa_purge_pseudo_for(OLD.id);
  UPDATE public.audit_logs
  SET user_id = v_pseudo, ip_address = public.gwa_truncate_ip(ip_address)
  WHERE user_id = OLD.id;
  UPDATE public.audit_logs SET ip_address = public.gwa_truncate_ip(ip_address)
  WHERE target_id = OLD.id AND target_type = 'profile' AND ip_address IS NOT NULL;
  UPDATE public.order_audit_log
  SET performed_by = v_pseudo, ip_address = public.gwa_truncate_ip(ip_address)
  WHERE performed_by = OLD.id;
  UPDATE public.contact_messages
  SET name = '[effacé]', email = '[effacé]', subject = '[effacé]', message = '[effacé]', admin_notes = NULL
  WHERE user_id = OLD.id;
  RETURN OLD;
END;
$$;
REVOKE ALL ON FUNCTION public.gwa_pseudonymize_audit_before_purge() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_pseudonymize_audit_before_purge ON auth.users;
CREATE TRIGGER trg_pseudonymize_audit_before_purge
  BEFORE DELETE ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.gwa_pseudonymize_audit_before_purge();

-- QA P2.10 : subscription_requests.user_id passe de ON DELETE CASCADE à ON DELETE RESTRICT.
-- Les demandes sans flux d'argent (ni payées ni activées) sont retirées avant la suppression du compte ;
-- une demande payée restante bloque la suppression (jamais de perte de amount_fcfa).
ALTER TABLE public.subscription_requests DROP CONSTRAINT IF EXISTS subscription_requests_user_id_fkey;
ALTER TABLE public.subscription_requests
  ADD CONSTRAINT subscription_requests_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE RESTRICT;

CREATE OR REPLACE FUNCTION public.gwa_subscription_requests_before_purge()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  DELETE FROM public.subscription_requests s
  WHERE s.user_id = OLD.id AND NOT (s.status IN ('paid', 'activated') OR s.activated_at IS NOT NULL);
  RETURN OLD;
END;
$$;
REVOKE ALL ON FUNCTION public.gwa_subscription_requests_before_purge() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_0_subscription_requests_before_purge ON auth.users;
CREATE TRIGGER trg_0_subscription_requests_before_purge
  BEFORE DELETE ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.gwa_subscription_requests_before_purge();

-- File de suppression des objets Storage (QA P1.3 16/12) : SQL ne fait que marquer ; l'API supprime
-- avec le client Storage service_role puis marque « done ». Aucune donnée personnelle (préfixe = uuid).
CREATE TABLE IF NOT EXISTS public.profile_storage_erasure_queue (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  bucket_id text NOT NULL,
  prefix text NOT NULL,
  request_id uuid,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'failed')),
  last_error text CHECK (last_error IS NULL OR last_error ~ '^[A-Z_]{3,60}$'),
  requested_at timestamptz NOT NULL DEFAULT now(),
  done_at timestamptz,
  UNIQUE (user_id, bucket_id, prefix)
);
ALTER TABLE public.profile_storage_erasure_queue ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.profile_storage_erasure_queue FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.profile_storage_erasure_queue TO service_role;
GRANT UPDATE (status, last_error, done_at) ON TABLE public.profile_storage_erasure_queue TO service_role;

-- Repli quand la purge échoue (FK NO ACTION : LINKED_DATA_PRESENT) ou profil avec écritures
-- (limitation de traitement) — avis Juridique 2 et 3 : anonymisation irréversible des champs
-- identifiants, compte auth conservé mais banni (les FK empêchent sa suppression). Le profil reste
-- supprimé logiquement (retiré des pages publiques). Ne touche aucune écriture comptable.
CREATE OR REPLACE FUNCTION public.gwa_anonymize_profile_fallback(p_target uuid, p_request uuid DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_accounting boolean;
  v_pseudo uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = p_target AND deleted_at IS NOT NULL) THEN
    RAISE EXCEPTION 'PROFILE_NOT_SOFT_DELETED';
  END IF;
  v_accounting := public.gwa_profile_has_accounting(p_target);
  v_pseudo := public.gwa_purge_pseudo_for(p_target);
  UPDATE public.profiles SET
    full_name = CASE WHEN v_accounting THEN full_name ELSE 'Profil retiré' END,
    email = CASE WHEN v_accounting THEN email ELSE NULL END,
    phone = NULL, linked_email = NULL, address = NULL, avatar_url = NULL, bio = NULL,
    onesignal_player_id = NULL, coordonnees_gps = NULL, latitude = NULL, longitude = NULL,
    rccm_numero = NULL, president_name = NULL, secretary_name = NULL, commercial_contact = NULL,
    updated_at = now()
  WHERE id = p_target;
  UPDATE public.contact_messages
  SET name = '[effacé]', email = '[effacé]', subject = '[effacé]', message = '[effacé]', admin_notes = NULL
  WHERE user_id = p_target;
  UPDATE public.audit_logs SET user_id = v_pseudo, ip_address = public.gwa_truncate_ip(ip_address) WHERE user_id = p_target;
  UPDATE public.audit_logs SET ip_address = public.gwa_truncate_ip(ip_address)
  WHERE target_id = p_target AND target_type = 'profile' AND ip_address IS NOT NULL;
  UPDATE public.order_audit_log SET performed_by = v_pseudo, ip_address = public.gwa_truncate_ip(ip_address) WHERE performed_by = p_target;
  -- QA P1.3 (16/12) : messages effacés (contenu et média), auteur gardé sous son identifiant
  -- technique (profil anonymisé : pseudonyme). Avis Juridique 2 : les messages ne sont pas des pièces.
  UPDATE public.messages SET content = '[message supprimé]', media_url = NULL, is_edited = true
  WHERE sender_id = p_target;
  -- KYC : références aux documents et notes effacées ; les objets Storage sont marqués pour
  -- suppression (file ci-dessous) et supprimés par l'API avec le client Storage service_role.
  UPDATE public.verification_requests SET documents = NULL, notes = NULL WHERE user_id = p_target;
  INSERT INTO public.profile_storage_erasure_queue (user_id, bucket_id, prefix, request_id)
  SELECT p_target, b.bucket_id, p_target::text || '/', p_request
  FROM unnest(ARRAY['kyc-documents', 'avatars', 'products', 'posts', 'community', 'cooperatives', 'chat-media', 'documents', 'orders']) AS b(bucket_id)
  -- Avec écritures (limitation de traitement) : les buckets pouvant contenir des pièces (orders,
  -- documents) sont conservés.
  WHERE NOT (v_accounting AND b.bucket_id IN ('orders', 'documents'))
  ON CONFLICT (user_id, bucket_id, prefix) DO UPDATE SET status = 'pending', done_at = NULL, last_error = NULL;
  -- Compte d'authentification : deleteUser est impossible (FK bloquantes) → identité auth
  -- anonymisée de façon non réversible (e-mail dérivé du pseudo_id aléatoire, téléphone effacé,
  -- mot de passe invalidé, métadonnées vidées, identités OAuth supprimées), ban ≈ 100 ans,
  -- sessions révoquées. Choix documenté dans la note de conception (§6).
  DELETE FROM auth.identities WHERE user_id = p_target;
  UPDATE auth.users SET
    email = v_pseudo::text || '@deleted.invalid',
    phone = NULL,
    encrypted_password = '',
    raw_user_meta_data = '{}'::jsonb,
    email_change = '',
    phone_change = '',
    banned_until = now() + interval '100 years'
  WHERE id = p_target;
  PERFORM public.gwa_revoke_user_sessions(p_target);
  UPDATE public.profile_purge_pseudonyms SET anonymized_at = COALESCE(anonymized_at, now()) WHERE user_id = p_target;
  IF p_request IS NOT NULL THEN
    INSERT INTO public.profile_deletion_events (request_id, pseudo_id, event_code)
    VALUES (p_request, v_pseudo, 'AUTH_IDENTITY_ANONYMIZED');
    INSERT INTO public.profile_deletion_events (request_id, pseudo_id, event_code)
    VALUES (p_request, v_pseudo, CASE WHEN v_accounting THEN 'LIMITED_PROCESSING' ELSE 'ANONYMIZED_FALLBACK' END);
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.gwa_anonymize_profile_fallback(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.gwa_anonymize_profile_fallback(uuid, uuid) TO service_role;

-- 12. QA NO-GO @f0ffae8 (16/12).
-- 12a. P1.1 — Course entre la purge et une restauration / un gel / un litige intercalés avant
--      deleteUser. L'API « réclame » la purge (gwa_claim_purge : verrous FOR UPDATE sur la demande et
--      le profil, revérification complète) juste avant deleteUser ; puis, DANS la transaction de
--      suppression du compte auth, le trigger trg_00_purge_recheck reverrouille et revérifie statut,
--      approbation, deleted_at, suspension, gels et litiges. Si l'état a changé, la suppression est
--      annulée (exception, rien n'est supprimé). Les insertions de gel et de litige verrouillent la
--      ligne profiles concernée : elles attendent une purge en cours, ou la font échouer.
ALTER TABLE public.profile_deletion_requests ADD COLUMN IF NOT EXISTS purge_claimed_at timestamptz;

CREATE OR REPLACE FUNCTION public.gwa_purge_recheck(p_target uuid, p_request uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  r record;
  v_deleted timestamptz;
  v_suspended boolean;
BEGIN
  SELECT * INTO r FROM public.profile_deletion_requests WHERE id = p_request FOR UPDATE;
  IF NOT FOUND OR r.kind <> 'hard' OR r.target_user_id IS DISTINCT FROM p_target THEN
    RETURN 'REQUEST_MISMATCH';
  END IF;
  IF r.status <> 'approved' THEN
    RETURN 'REQUEST_NOT_APPROVED';
  END IF;
  IF COALESCE(r.approval_valid_until, r.approved_at + make_interval(days => public.gwa_deletion_approval_valid_days())) < now() THEN
    RETURN 'APPROVAL_EXPIRED';
  END IF;
  IF r.grace_until IS NULL OR r.grace_until > now() THEN
    RETURN 'GRACE_PERIOD_ACTIVE';
  END IF;
  SELECT deleted_at, is_suspended INTO v_deleted, v_suspended FROM public.profiles WHERE id = p_target FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'PROFILE_MISSING';
  END IF;
  IF v_deleted IS NULL OR v_suspended IS NOT TRUE THEN
    RETURN 'PROFILE_RESTORED';
  END IF;
  IF cardinality(public.gwa_profile_deletion_blockers(p_target)) > 0 THEN
    RETURN 'PURGE_BLOCKED';
  END IF;
  RETURN 'OK';
END;
$$;
REVOKE ALL ON FUNCTION public.gwa_purge_recheck(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.gwa_claim_purge(p_request uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_target uuid;
  v_pseudo uuid;
  v_code text;
BEGIN
  SELECT target_user_id, pseudo_id INTO v_target, v_pseudo FROM public.profile_deletion_requests WHERE id = p_request;
  IF NOT FOUND THEN
    RETURN 'REQUEST_MISMATCH';
  END IF;
  v_code := public.gwa_purge_recheck(v_target, p_request);
  IF v_code IN ('OK', 'PROFILE_MISSING') THEN
    UPDATE public.profile_deletion_requests SET purge_claimed_at = now() WHERE id = p_request;
    INSERT INTO public.profile_deletion_events (request_id, pseudo_id, event_code) VALUES (p_request, v_pseudo, 'PURGE_CLAIMED');
  ELSE
    INSERT INTO public.profile_deletion_events (request_id, pseudo_id, event_code) VALUES (p_request, v_pseudo, 'PURGE_ABORTED_STATE_CHANGED');
  END IF;
  RETURN v_code;
END;
$$;
REVOKE ALL ON FUNCTION public.gwa_claim_purge(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.gwa_claim_purge(uuid) TO service_role;

-- Dans la transaction de deleteUser : seule la dernière purge réclamée pour ce compte compte.
-- Sans purge réclamée, le trigger ne fait rien (autres suppressions de compte inchangées).
CREATE OR REPLACE FUNCTION public.gwa_purge_recheck_before_auth_delete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_req uuid;
  v_code text;
BEGIN
  SELECT id INTO v_req FROM public.profile_deletion_requests
  WHERE target_user_id = OLD.id AND kind = 'hard' AND purge_claimed_at IS NOT NULL AND status = 'approved'
  ORDER BY purge_claimed_at DESC LIMIT 1;
  IF v_req IS NULL THEN
    RETURN OLD;
  END IF;
  v_code := public.gwa_purge_recheck(OLD.id, v_req);
  IF v_code NOT IN ('OK', 'PROFILE_MISSING') THEN
    RAISE EXCEPTION 'PURGE_ABORTED_STATE_CHANGED %', v_code;
  END IF;
  RETURN OLD;
END;
$$;
REVOKE ALL ON FUNCTION public.gwa_purge_recheck_before_auth_delete() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_00_purge_recheck ON auth.users;
CREATE TRIGGER trg_00_purge_recheck
  BEFORE DELETE ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.gwa_purge_recheck_before_auth_delete();

-- Gel ou litige : verrou de la ligne profiles concernée (sérialise avec une purge en cours).
CREATE OR REPLACE FUNCTION public.gwa_lock_profile_for_hold()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_TABLE_NAME = 'profile_deletion_holds' THEN
    PERFORM 1 FROM public.profiles WHERE id = NEW.target_user_id FOR UPDATE;
  ELSE
    PERFORM 1 FROM public.profiles p
    WHERE p.id = NEW.opened_by
       OR p.id IN (SELECT o.buyer_id FROM public.orders o WHERE o.id = NEW.order_id
                   UNION ALL SELECT o.seller_id FROM public.orders o WHERE o.id = NEW.order_id)
    FOR UPDATE OF p;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.gwa_lock_profile_for_hold() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_lock_profile_for_hold ON public.profile_deletion_holds;
CREATE TRIGGER trg_lock_profile_for_hold
  BEFORE INSERT OR UPDATE OF released_at ON public.profile_deletion_holds
  FOR EACH ROW EXECUTE FUNCTION public.gwa_lock_profile_for_hold();
DROP TRIGGER IF EXISTS trg_lock_profile_for_dispute ON public.disputes;
CREATE TRIGGER trg_lock_profile_for_dispute
  BEFORE INSERT OR UPDATE OF status ON public.disputes
  FOR EACH ROW EXECUTE FUNCTION public.gwa_lock_profile_for_hold();

-- 12b. P1.2 — Fonctions SECURITY DEFINER exécutables par authenticated qui écrivent : elles
--      contournent la RLS (donc la garde RESTRICTIVE). Recensement (catalogue prod du 16/12, lecture
--      seule, et migrations du dépôt) : mark_messages_read et respond_to_price_offer (078) ;
--      request_manual_payout (065, EXECUTE révoqué en prod) ; les autres fonctions DEFINER écrivantes
--      du dépôt sont réservées à service_role. Contrôle explicite ajouté au début des deux fonctions,
--      corps prod inchangé sinon. Rollback : définitions prod restaurées à l'identique.
--      Le verify contrôle qu'aucune autre fonction DEFINER écrivante n'est exécutable par authenticated.
DO $definer$
BEGIN
  IF to_regprocedure('public.mark_messages_read(uuid)') IS NOT NULL THEN
    EXECUTE $fn$
CREATE OR REPLACE FUNCTION public.mark_messages_read(p_conversation_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  -- 093 (QA 16/12) : appelant supprimé, suspendu ou en revue d'identité → refus.
  IF public.gwa_current_member_blocked() THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.conversations c
    WHERE c.id = p_conversation_id
      AND (c.participant_1 = auth.uid() OR c.participant_2 = auth.uid())
  ) THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  UPDATE public.messages
  SET is_read = true,
      status = 'read',
      read_at = now()
  WHERE conversation_id = p_conversation_id
    AND sender_id IS DISTINCT FROM auth.uid()
    AND is_read IS NOT TRUE;
END;
$function$
$fn$;
  END IF;
  IF to_regprocedure('public.respond_to_price_offer(uuid,text)') IS NOT NULL THEN
    EXECUTE $fn$
CREATE OR REPLACE FUNCTION public.respond_to_price_offer(p_message_id uuid, p_status text)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_msg record;
  v_payload jsonb;
  v_content text;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  -- 093 (QA 16/12) : appelant supprimé, suspendu ou en revue d'identité → refus.
  IF public.gwa_current_member_blocked() THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF p_status IS NULL OR p_status NOT IN ('accepted', 'declined') THEN
    RAISE EXCEPTION 'invalid_status';
  END IF;

  SELECT m.id, m.sender_id, m.content, m.message_type, c.participant_1, c.participant_2
    INTO v_msg
  FROM public.messages m
  JOIN public.conversations c ON c.id = m.conversation_id
  WHERE m.id = p_message_id
  FOR UPDATE OF m;

  IF NOT FOUND
     OR auth.uid() NOT IN (v_msg.participant_1, v_msg.participant_2)
     OR v_msg.sender_id = auth.uid() THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF v_msg.message_type IS DISTINCT FROM 'offer' THEN
    RAISE EXCEPTION 'not_an_offer';
  END IF;

  BEGIN
    v_payload := v_msg.content::jsonb;
  EXCEPTION WHEN others THEN
    RAISE EXCEPTION 'not_an_offer';
  END;
  IF v_payload->>'kind' IS DISTINCT FROM 'price_offer' THEN
    RAISE EXCEPTION 'not_an_offer';
  END IF;
  IF coalesce(v_payload->>'status', 'pending') <> 'pending' THEN
    RAISE EXCEPTION 'offer_already_answered';
  END IF;

  v_content := jsonb_set(v_payload, '{status}', to_jsonb(p_status))::text;

  UPDATE public.messages
  SET content = v_content,
      is_edited = true
  WHERE id = p_message_id;

  RETURN v_content;
END;
$function$
$fn$;
  END IF;
END
$definer$;

-- 12a bis. QA @2102a9b P1-1 : purge_claimed_at est effacé dès que la demande n'est plus une purge
--      approuvée active (restauration → cancelled, annulation / rejet, expiration → pending, clôture →
--      executed), et par l'API après un échec de deleteUser (gwa_release_purge_claim). Le trigger
--      trg_00_purge_recheck ne contrôle qu'une demande réclamée ENCORE approved : une suppression auth
--      admin ultérieure d'un compte restauré n'est plus refusée. La course d'origine reste bloquée :
--      une restauration ou une annulation intercalée passe la demande à cancelled, donc la
--      revérification sous verrou (demande toujours approved) échoue.
CREATE OR REPLACE FUNCTION public.gwa_clear_purge_claim()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.purge_claimed_at IS NOT NULL AND (NEW.status <> 'approved' OR NEW.kind <> 'hard') THEN
    NEW.purge_claimed_at := NULL;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.gwa_clear_purge_claim() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_clear_purge_claim ON public.profile_deletion_requests;
CREATE TRIGGER trg_clear_purge_claim
  BEFORE INSERT OR UPDATE ON public.profile_deletion_requests
  FOR EACH ROW EXECUTE FUNCTION public.gwa_clear_purge_claim();
-- Demandes déjà réclamées puis abandonnées avant cette révision.
UPDATE public.profile_deletion_requests SET purge_claimed_at = NULL
WHERE purge_claimed_at IS NOT NULL AND status <> 'approved';

CREATE OR REPLACE FUNCTION public.gwa_release_purge_claim(p_request uuid)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  UPDATE public.profile_deletion_requests SET purge_claimed_at = NULL WHERE id = p_request AND purge_claimed_at IS NOT NULL;
$$;
REVOKE ALL ON FUNCTION public.gwa_release_purge_claim(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.gwa_release_purge_claim(uuid) TO service_role;

-- Purge réclamée exécutée EN SQL (QA @2102a9b) : GoTrue deleteUser est un appel HTTP séparé, sans
-- état de session ; si la restauration efface la réclamation, le trigger ne peut plus distinguer la
-- suppression de la purge en course d'une suppression admin ultérieure. Cette fonction verrouille la
-- demande puis le profil, revérifie que la demande est toujours approved (non cancelled), réclamée,
-- et que profil, gels et litiges n'ont pas changé, puis supprime le compte auth dans la MÊME
-- transaction. Retour : DELETED, ALREADY_DELETED, ou le code de refus (rien n'est supprimé).
-- QA @763432a : met aussi les fichiers Storage en file d'effacement et journalise AUTH_USER_DELETED_SQL.
CREATE OR REPLACE FUNCTION public.gwa_execute_claimed_purge(p_request uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_target uuid;
  v_claimed timestamptz;
  v_pseudo uuid;
  v_code text;
BEGIN
  SELECT target_user_id, purge_claimed_at, pseudo_id INTO v_target, v_claimed, v_pseudo
  FROM public.profile_deletion_requests WHERE id = p_request FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'REQUEST_MISMATCH';
  END IF;
  IF v_target IS NULL THEN
    RETURN 'ALREADY_DELETED';
  END IF;
  IF v_claimed IS NULL THEN
    RETURN 'PURGE_NOT_CLAIMED';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM auth.users WHERE id = v_target) THEN
    RETURN 'ALREADY_DELETED';
  END IF;
  v_code := public.gwa_purge_recheck(v_target, p_request);
  IF v_code <> 'OK' THEN
    UPDATE public.profile_deletion_requests SET purge_claimed_at = NULL WHERE id = p_request;
    INSERT INTO public.profile_deletion_events (request_id, event_code) VALUES (p_request, 'PURGE_ABORTED_STATE_CHANGED');
    RETURN v_code;
  END IF;
  -- QA @763432a P2 : fichiers Storage du compte mis en file d'effacement, même mécanisme que le repli
  -- (profile_storage_erasure_queue ; l'API supprime ensuite avec le client Storage service_role).
  -- Préfixe = uuid, aucune donnée personnelle. Purge dure = profil sans écriture comptable : tous les buckets.
  INSERT INTO public.profile_storage_erasure_queue (user_id, bucket_id, prefix, request_id)
  SELECT v_target, b.bucket_id, v_target::text || '/', p_request
  FROM unnest(ARRAY['kyc-documents', 'avatars', 'products', 'posts', 'community', 'cooperatives', 'chat-media', 'documents', 'orders']) AS b(bucket_id)
  ON CONFLICT (user_id, bucket_id, prefix) DO UPDATE SET status = 'pending', done_at = NULL, last_error = NULL;
  DELETE FROM auth.users WHERE id = v_target;
  -- QA @763432a : le DELETE SQL sur auth.users n'écrit pas l'entrée d'audit GoTrue « user deleted ».
  -- Trace dans le journal du flux (request_id, pseudo_id aléatoire) : aucune PII, aucun user_id en clair.
  INSERT INTO public.profile_deletion_events (request_id, pseudo_id, event_code) VALUES (p_request, v_pseudo, 'AUTH_USER_DELETED_SQL');
  RETURN 'DELETED';
END;
$$;
REVOKE ALL ON FUNCTION public.gwa_execute_claimed_purge(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.gwa_execute_claimed_purge(uuid) TO service_role;

-- 12c. P1.2 — storage.objects (propriétaire prod : supabase_storage_admin) et P2 realtime.messages
--      (propriétaire prod : supabase_realtime_admin). Catalogue prod, lecture seule, 16/12 : postgres
--      n'est membre d'aucun des deux (ni ADMIN ni SET), et CREATE POLICY exige d'être propriétaire.
--      Les policies ne sont posées ici QUE si l'exécutant est propriétaire ou membre du rôle
--      propriétaire (pg_has_role … 'USAGE') ; sinon RAISE NOTICE, sans faire échouer 093.
--      Elles sont alors posées par les scripts séparés 093b_storage.sql (storage.objects, par
--      supabase_storage_admin) et 093b_realtime.sql (realtime.messages, par supabase_realtime_admin), chacun
--      exécuté par le propriétaire de sa table (voir la note de conception §5 ter). Le verify les signale en AVERTISSEMENT si absentes.
--      Gardes RESTRICTIVE INSERT / UPDATE / DELETE pour authenticated (compte supprimé, suspendu ou en
--      revue d'identité). La lecture n'est pas touchée.
CREATE OR REPLACE FUNCTION public.gwa_can_manage_policies(p_table regclass)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE((
    SELECT pg_get_userbyid(c.relowner) = current_user
        OR pg_has_role(current_user, c.relowner, 'USAGE')
        OR COALESCE((SELECT r.rolsuper FROM pg_roles r WHERE r.rolname = current_user), false)
    FROM pg_class c WHERE c.oid = p_table), false);
$$;
REVOKE ALL ON FUNCTION public.gwa_can_manage_policies(regclass) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.gwa_can_manage_policies(regclass) TO service_role;

DO $ext$
DECLARE
  t text;
  v_owner text;
BEGIN
  FOREACH t IN ARRAY ARRAY['storage.objects', 'realtime.messages'] LOOP
    IF to_regclass(t) IS NULL THEN
      CONTINUE;
    END IF;
    SELECT pg_get_userbyid(c.relowner) INTO v_owner FROM pg_class c WHERE c.oid = to_regclass(t);
    IF NOT public.gwa_can_manage_policies(to_regclass(t)) THEN
      RAISE NOTICE '093 AVERTISSEMENT : policies de garde NON posées sur % (propriétaire %), % n''en est ni propriétaire ni membre — exécuter scripts/schema/% avec le propriétaire de la table', t, v_owner, current_user, CASE WHEN t = 'storage.objects' THEN '093b_storage.sql' ELSE '093b_realtime.sql' END;
      CONTINUE;
    END IF;
    BEGIN
      EXECUTE format('DROP POLICY IF EXISTS gwa_block_blocked_member_insert ON %s', t);
      EXECUTE format('CREATE POLICY gwa_block_blocked_member_insert ON %s AS RESTRICTIVE FOR INSERT TO authenticated WITH CHECK (NOT public.gwa_current_member_blocked())', t);
      EXECUTE format('DROP POLICY IF EXISTS gwa_block_blocked_member_update ON %s', t);
      EXECUTE format('CREATE POLICY gwa_block_blocked_member_update ON %s AS RESTRICTIVE FOR UPDATE TO authenticated USING (NOT public.gwa_current_member_blocked()) WITH CHECK (NOT public.gwa_current_member_blocked())', t);
      EXECUTE format('DROP POLICY IF EXISTS gwa_block_blocked_member_delete ON %s', t);
      EXECUTE format('CREATE POLICY gwa_block_blocked_member_delete ON %s AS RESTRICTIVE FOR DELETE TO authenticated USING (NOT public.gwa_current_member_blocked())', t);
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE NOTICE '093 AVERTISSEMENT : policies de garde NON posées sur % (droit insuffisant : %) — exécuter scripts/schema/% avec le propriétaire de la table', t, SQLERRM, CASE WHEN t = 'storage.objects' THEN '093b_storage.sql' ELSE '093b_realtime.sql' END;
    END;
  END LOOP;
END
$ext$;

-- 6. Drapeau, créé ÉTEINT. Jamais réactivé par une réapplication.
INSERT INTO public.feature_flags (name, is_active_public, is_active_beta, description)
VALUES ('profile_deletion', false, false,
        'Suppression des faux profils (093). super_admin uniquement. Durées : avis Juridique du 09/12/2026, à valider expert-comptable/avocat.')
ON CONFLICT (name) DO NOTHING;

COMMIT;
