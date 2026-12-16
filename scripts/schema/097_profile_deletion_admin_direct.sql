-- 097 — Suivi de #90 (QA @7c2bdf8, P2 non bloquant) : suppression directe par un admin d'un compte
--       ayant une demande de purge hard ouverte (approved, réclamée ou non, ou pending).
-- Correctif : trigger AFTER DELETE sur auth.users. Pour chaque demande hard approved de la cible :
--   - statut terminal « executed » (statut existant : le compte est effectivement supprimé), executed_at,
--     conservation d'audit 5 ans comme gwa_mark_deletion_executed, target_user_id remis à NULL ;
--   - réclamation libérée (trg_clear_purge_claim, dès que le statut n'est plus approved) ;
--   - les 9 préfixes Storage (uuid/) mis en file profile_storage_erasure_queue, comme gwa_execute_claimed_purge ;
--   - audit sans PII : événement AUTH_USER_DELETED_OUTSIDE_PURGE (request_id + pseudo_id aléatoire).
-- Demande hard pending (jamais approuvée) : fichiers mis en file, statut terminal « cancelled » (la purge
--   n'a pas été approuvée ; le compte n'existe plus, la demande ne peut plus aboutir), cible remise à NULL,
--   même audit.
-- Purge normale (gwa_execute_claimed_purge) : elle inscrit (txid_current(), request_id) dans la table privée
--   public.gwa_purge_in_progress avant son DELETE et retire la ligne ensuite, dans la même transaction.
--   Le trigger ne fait rien pour une demande approved seulement si cette ligne existe. Aucun rôle client
--   n'a de droit sur cette table (QA @cfa2608 : l'ancien marqueur GUC gwa.purge_request était falsifiable).
-- Erreur du trigger : elle annule la suppression du compte (comportement voulu, voir le body de la PR).
-- Prérequis : 093 appliquée. Idempotente. Aucune donnée existante modifiée à l'application.
-- NON APPLIQUÉE : application en prod = go écrit de Yao.
BEGIN;

DO $pre$
BEGIN
  IF to_regclass('public.profile_deletion_requests') IS NULL
     OR to_regclass('public.profile_storage_erasure_queue') IS NULL
     OR to_regclass('public.profile_deletion_events') IS NULL
     OR to_regprocedure('public.gwa_execute_claimed_purge(uuid)') IS NULL THEN
    RAISE EXCEPTION '097 : 093 doit être appliquée avant 097';
  END IF;
END
$pre$;

-- Audit : nouveau code d'événement (liste 093 conservée, un code ajouté).
ALTER TABLE public.profile_deletion_events DROP CONSTRAINT IF EXISTS profile_deletion_events_event_code_check;
ALTER TABLE public.profile_deletion_events ADD CONSTRAINT profile_deletion_events_event_code_check
  CHECK (event_code IN ('APPROVAL_EXPIRED', 'APPROVAL_REOPENED', 'REAPPROVED', 'ALERT_RESPONSIBLE', 'ESCALATED_SUPER_ADMIN', 'ANONYMIZED_FALLBACK', 'LIMITED_PROCESSING', 'PURGE_CLAIMED', 'PURGE_ABORTED_STATE_CHANGED', 'AUTH_IDENTITY_ANONYMIZED', 'AUTH_USER_DELETED_SQL', 'AUTH_USER_DELETED_OUTSIDE_PURGE'));

-- Table privée des purges normales en cours (QA @cfa2608). Aucune donnée personnelle durable : lignes
-- retirées dans la même transaction ; une ligne résiduelle d'une transaction terminée ne correspond
-- plus à txid_current() et est ignorée.
CREATE TABLE IF NOT EXISTS public.gwa_purge_in_progress (
  txid bigint NOT NULL,
  request_id uuid NOT NULL,
  PRIMARY KEY (txid, request_id)
);
ALTER TABLE public.gwa_purge_in_progress ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.gwa_purge_in_progress FROM PUBLIC, anon, authenticated, service_role;

-- Purge normale : ligne (txid_current(), demande) dans gwa_purge_in_progress, posée juste avant le DELETE.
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
  -- 097 : marque la suppression comme purge normale pour trg_profile_deletion_outside_purge.
  INSERT INTO public.gwa_purge_in_progress (txid, request_id) VALUES (txid_current(), p_request)
  ON CONFLICT DO NOTHING;
  DELETE FROM auth.users WHERE id = v_target;
  DELETE FROM public.gwa_purge_in_progress WHERE txid = txid_current() AND request_id = p_request;
  -- QA @763432a : le DELETE SQL sur auth.users n'écrit pas l'entrée d'audit GoTrue « user deleted ».
  -- Trace dans le journal du flux (request_id, pseudo_id aléatoire) : aucune PII, aucun user_id en clair.
  INSERT INTO public.profile_deletion_events (request_id, pseudo_id, event_code) VALUES (p_request, v_pseudo, 'AUTH_USER_DELETED_SQL');
  RETURN 'DELETED';
END;
$$;
REVOKE ALL ON FUNCTION public.gwa_execute_claimed_purge(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.gwa_execute_claimed_purge(uuid) TO service_role;

-- Suppression du compte auth hors purge normale (admin direct, GoTrue deleteUser, SQL).
CREATE OR REPLACE FUNCTION public.gwa_profile_deletion_on_auth_delete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  r record;
BEGIN
  -- 093 déjà annulée (rollback de 093 lancé avant celui de 097) : ne rien faire, la suppression suit son cours.
  IF to_regclass('public.profile_deletion_requests') IS NULL
     OR to_regclass('public.profile_storage_erasure_queue') IS NULL
     OR to_regclass('public.profile_deletion_events') IS NULL THEN
    RETURN OLD;
  END IF;
  FOR r IN
    SELECT id, pseudo_id, status FROM public.profile_deletion_requests
    WHERE target_user_id = OLD.id AND kind = 'hard' AND status IN ('approved', 'pending')
    FOR UPDATE
  LOOP
    -- Purge normale de cette demande : ligne privée pour CETTE transaction et CETTE demande.
    CONTINUE WHEN r.status = 'approved'
      AND to_regclass('public.gwa_purge_in_progress') IS NOT NULL
      AND EXISTS (SELECT 1 FROM public.gwa_purge_in_progress m
                  WHERE m.txid = txid_current() AND m.request_id = r.id);
    -- Fichiers Storage : mêmes 9 préfixes que gwa_execute_claimed_purge.
    INSERT INTO public.profile_storage_erasure_queue (user_id, bucket_id, prefix, request_id)
    SELECT OLD.id, b.bucket_id, OLD.id::text || '/', r.id
    FROM unnest(ARRAY['kyc-documents', 'avatars', 'products', 'posts', 'community', 'cooperatives', 'chat-media', 'documents', 'orders']) AS b(bucket_id)
    ON CONFLICT (user_id, bucket_id, prefix) DO UPDATE SET status = 'pending', done_at = NULL, last_error = NULL;
    IF r.status = 'approved' THEN
      -- Statut terminal « executed », cible effacée du journal ; trg_clear_purge_claim libère la réclamation.
      UPDATE public.profile_deletion_requests
      SET status = 'executed',
          executed_at = COALESCE(executed_at, now()),
          audit_retention_until = COALESCE(audit_retention_until, (now() + interval '5 years')::date),
          target_user_id = NULL
      WHERE id = r.id;
    ELSE
      -- Demande jamais approuvée : statut terminal « cancelled », cible effacée du journal.
      UPDATE public.profile_deletion_requests
      SET status = 'cancelled',
          target_user_id = NULL
      WHERE id = r.id;
    END IF;
    INSERT INTO public.profile_deletion_events (request_id, pseudo_id, event_code)
    VALUES (r.id, r.pseudo_id, 'AUTH_USER_DELETED_OUTSIDE_PURGE');
  END LOOP;
  RETURN OLD;
END;
$$;
REVOKE ALL ON FUNCTION public.gwa_profile_deletion_on_auth_delete() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_profile_deletion_outside_purge ON auth.users;
CREATE TRIGGER trg_profile_deletion_outside_purge
  AFTER DELETE ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.gwa_profile_deletion_on_auth_delete();

COMMIT;
