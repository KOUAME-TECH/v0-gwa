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

-- Validité d'une approbation de purge : 7 jours après approved_at (QA P2). Au-delà, la demande
-- passe « expired » et il faut une nouvelle demande (nouvelle revue à quatre yeux).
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
    -- Demandes d'abonnement (amount_fcfa, FK user_id CASCADE) : jamais effacées par la purge (QA P1).
    OR EXISTS (SELECT 1 FROM public.subscription_requests s WHERE s.user_id = p_user_id);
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
  UPDATE public.profile_deletion_requests
  SET status = 'cancelled',
      last_error = 'PROFILE_RESTORED',
      last_attempt_at = now()
  WHERE target_user_id = p_target AND kind = 'hard' AND status IN ('pending', 'approved');
END;
$$;
REVOKE ALL ON FUNCTION public.gwa_restore_profile(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.gwa_restore_profile(uuid) TO service_role;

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
  ), false);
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

-- 6. Drapeau, créé ÉTEINT. Jamais réactivé par une réapplication.
INSERT INTO public.feature_flags (name, is_active_public, is_active_beta, description)
VALUES ('profile_deletion', false, false,
        'Suppression des faux profils (093). super_admin uniquement. Durées : avis Juridique du 09/12/2026, à valider expert-comptable/avocat.')
ON CONFLICT (name) DO NOTHING;

COMMIT;
