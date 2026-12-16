-- Rollback 097 : retour exact à l'état 093 (fonction gwa_execute_claimed_purge de 093, contrainte
-- d'événements de 093, trigger, fonction et table privée 097 retirés).
-- À exécuter AVANT le rollback de 093.
-- Les demandes déjà clôturées par 097 restent « executed » (état réel : compte supprimé).
-- Si des événements AUTH_USER_DELETED_OUTSIDE_PURGE existent, la contrainte de 093 ne peut pas être
-- reposée : elle est alors laissée avec le code 097 (NOTICE), sans échec.
BEGIN;

DROP TRIGGER IF EXISTS trg_profile_deletion_outside_purge ON auth.users;
DROP FUNCTION IF EXISTS public.gwa_profile_deletion_on_auth_delete();
DROP TABLE IF EXISTS public.gwa_purge_in_progress;

-- gwa_execute_claimed_purge : définition 093 (sans table privée).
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

DO $rb$
BEGIN
  IF to_regclass('public.profile_deletion_events') IS NULL THEN RETURN; END IF;
  IF EXISTS (SELECT 1 FROM public.profile_deletion_events WHERE event_code = 'AUTH_USER_DELETED_OUTSIDE_PURGE') THEN
    RAISE NOTICE '097 ROLLBACK : événements AUTH_USER_DELETED_OUTSIDE_PURGE présents — contrainte conservée avec ce code';
    RETURN;
  END IF;
  ALTER TABLE public.profile_deletion_events DROP CONSTRAINT IF EXISTS profile_deletion_events_event_code_check;
  ALTER TABLE public.profile_deletion_events ADD CONSTRAINT profile_deletion_events_event_code_check
    CHECK (event_code IN ('APPROVAL_EXPIRED', 'APPROVAL_REOPENED', 'REAPPROVED', 'ALERT_RESPONSIBLE', 'ESCALATED_SUPER_ADMIN', 'ANONYMIZED_FALLBACK', 'LIMITED_PROCESSING', 'PURGE_CLAIMED', 'PURGE_ABORTED_STATE_CHANGED', 'AUTH_IDENTITY_ANONYMIZED', 'AUTH_USER_DELETED_SQL'));
END
$rb$;

COMMIT;
