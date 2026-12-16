-- Rollback 093 : retour exact au schéma d'avant 093.
-- ATTENTION : l'historique profile_deletion_requests et profile_deletion_holds est supprimé
-- (l'exporter avant si besoin : journal conservé 5 ans après la purge, avis Juridique du 09/12/2026).
-- Les produits mis en pause et les profils suspendus ne sont pas réactivés ; les sessions
-- révoquées ne sont pas restaurées ; les empreintes anti-réinscription sont supprimées ; le ban GoTrue posé par l'API reste (le lever par l'API admin).
BEGIN;
-- 16/12 (QA @f0ffae8) : course purge/restauration, fonctions DEFINER, storage.objects, file Storage.
DROP TRIGGER IF EXISTS trg_00_purge_recheck ON auth.users;
DROP TRIGGER IF EXISTS trg_lock_profile_for_hold ON public.profile_deletion_holds;
DROP TRIGGER IF EXISTS trg_lock_profile_for_dispute ON public.disputes;
DROP FUNCTION IF EXISTS public.gwa_purge_recheck_before_auth_delete();
DROP FUNCTION IF EXISTS public.gwa_lock_profile_for_hold();
DROP FUNCTION IF EXISTS public.gwa_claim_purge(uuid);
DROP FUNCTION IF EXISTS public.gwa_purge_recheck(uuid, uuid);
ALTER TABLE IF EXISTS public.profile_deletion_requests DROP COLUMN IF EXISTS purge_claimed_at;
DROP FUNCTION IF EXISTS public.gwa_pseudonyms_purge_expired();
DROP FUNCTION IF EXISTS public.gwa_pseudonym_retention_years();
DROP TABLE IF EXISTS public.profile_storage_erasure_queue;
DROP TABLE IF EXISTS public.profile_deletion_markers;
-- Policies storage.objects / realtime.messages : retirées seulement si l'exécutant en a le droit,
-- sinon NOTICE (les retirer alors avec 093b_storage.rollback.sql ou 093b_realtime.rollback.sql,
-- par le propriétaire de la table).
DO $ext$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['storage.objects', 'realtime.messages'] LOOP
    IF to_regclass(t) IS NULL THEN CONTINUE; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass(t) AND polname LIKE 'gwa_block_blocked_member_%') THEN CONTINUE; END IF;
    BEGIN
      EXECUTE format('DROP POLICY IF EXISTS gwa_block_blocked_member_insert ON %s', t);
      EXECUTE format('DROP POLICY IF EXISTS gwa_block_blocked_member_update ON %s', t);
      EXECUTE format('DROP POLICY IF EXISTS gwa_block_blocked_member_delete ON %s', t);
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE NOTICE '093 ROLLBACK AVERTISSEMENT : policies de garde laissées sur % (droit insuffisant) — exécuter % avec le propriétaire de la table', t, CASE WHEN t = 'storage.objects' THEN '093b_storage.rollback.sql' ELSE '093b_realtime.rollback.sql' END;
    END;
  END LOOP;
END
$ext$;
DROP FUNCTION IF EXISTS public.gwa_can_manage_policies(regclass);
DROP TRIGGER IF EXISTS trg_clear_purge_claim ON public.profile_deletion_requests;
DROP FUNCTION IF EXISTS public.gwa_clear_purge_claim();
DROP FUNCTION IF EXISTS public.gwa_release_purge_claim(uuid);
DROP FUNCTION IF EXISTS public.gwa_execute_claimed_purge(uuid);
-- Définitions prod (lecture catalogue du 16/12, identiques à 078) restaurées à l'identique.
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
-- 16/12 (suite) : garde d'écriture générique, approbations, pseudonymisation, repli, FK.
DO $guard$
DECLARE t record;
BEGIN
  FOR t IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS gwa_block_blocked_member_insert ON public.%I', t.relname);
    EXECUTE format('DROP POLICY IF EXISTS gwa_block_blocked_member_update ON public.%I', t.relname);
    EXECUTE format('DROP POLICY IF EXISTS gwa_block_blocked_member_delete ON public.%I', t.relname);
  END LOOP;
END
$guard$;
DROP TRIGGER IF EXISTS trg_pseudonymize_audit_before_purge ON auth.users;
DROP TRIGGER IF EXISTS trg_0_subscription_requests_before_purge ON auth.users;
DROP FUNCTION IF EXISTS public.gwa_pseudonymize_audit_before_purge();
DROP FUNCTION IF EXISTS public.gwa_subscription_requests_before_purge();
DROP FUNCTION IF EXISTS public.gwa_anonymize_profile_fallback(uuid, uuid);
DROP FUNCTION IF EXISTS public.gwa_purge_pseudo_for(uuid);
DROP FUNCTION IF EXISTS public.gwa_truncate_ip(text);
DROP TABLE IF EXISTS public.profile_purge_pseudonyms;
-- FK prod recréées à l'identique (ON DELETE SET NULL vers auth.users). Si des auteurs ont été
-- pseudonymisés, ils sont remis à NULL ci-dessous (état qu'aurait produit l'ancienne FK SET NULL).
DO $fk$
BEGIN
  -- Auteurs pseudonymisés (pseudo_id sans compte auth) : remis à NULL, comportement de l'ancienne FK SET NULL.
  UPDATE public.audit_logs SET user_id = NULL WHERE user_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = audit_logs.user_id);
  UPDATE public.order_audit_log SET performed_by = NULL WHERE performed_by IS NOT NULL AND NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = order_audit_log.performed_by);
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'audit_logs_user_id_fkey' AND conrelid = 'public.audit_logs'::regclass) THEN
    ALTER TABLE public.audit_logs ADD CONSTRAINT audit_logs_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE SET NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'order_audit_log_performed_by_fkey' AND conrelid = 'public.order_audit_log'::regclass) THEN
    ALTER TABLE public.order_audit_log ADD CONSTRAINT order_audit_log_performed_by_fkey FOREIGN KEY (performed_by) REFERENCES auth.users(id) ON DELETE SET NULL;
  END IF;
  ALTER TABLE public.subscription_requests DROP CONSTRAINT IF EXISTS subscription_requests_user_id_fkey;
  ALTER TABLE public.subscription_requests ADD CONSTRAINT subscription_requests_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
END
$fk$;
DROP TRIGGER IF EXISTS trg_approval_valid_until ON public.profile_deletion_requests;
DROP FUNCTION IF EXISTS public.gwa_set_approval_valid_until();
DROP FUNCTION IF EXISTS public.gwa_process_approval_expirations();
DROP TABLE IF EXISTS public.profile_deletion_events;
DROP TRIGGER IF EXISTS trg_2_blocklist_on_suspension ON public.profiles;
DROP FUNCTION IF EXISTS public.gwa_blocklist_on_suspension();
DROP FUNCTION IF EXISTS public.gwa_identity_review_decide(uuid, text, uuid);
DROP FUNCTION IF EXISTS public.gwa_current_identity_review_pending();
DROP FUNCTION IF EXISTS public.gwa_blocklist_purge_expired();
DROP TABLE IF EXISTS public.profile_identity_reviews;
-- 16/12 : lectures publiques, anti-réinscription (empreintes), policies.
DROP TRIGGER IF EXISTS trg_3_blocklist_check_profile ON public.profiles;
DROP TRIGGER IF EXISTS trg_2_blocklist_on_profile_delete ON public.profiles;
DROP TRIGGER IF EXISTS trg_2_blocklist_on_soft_delete ON public.profiles;
DROP FUNCTION IF EXISTS public.gwa_blocklist_check_profile();
DROP FUNCTION IF EXISTS public.gwa_blocklist_on_profile_delete();
DROP FUNCTION IF EXISTS public.gwa_blocklist_on_soft_delete();
DROP FUNCTION IF EXISTS public.gwa_blocklist_record_profile(uuid, text);
DROP FUNCTION IF EXISTS public.gwa_identity_fingerprint(text, text);
DROP TABLE IF EXISTS public.profile_identity_blocklist;
DELETE FROM vault.secrets WHERE name = 'gwa_profile_blocklist_pepper';
DROP POLICY IF EXISTS profiles_block_blocked_member_delete ON public.profiles;
DROP POLICY IF EXISTS rfq_requests_hide_deleted_buyer_select ON public.rfq_requests;
DROP POLICY IF EXISTS cooperative_members_hide_deleted_select ON public.cooperative_members;
DROP POLICY IF EXISTS followers_hide_deleted_profiles_select ON public.followers;
DROP POLICY IF EXISTS post_comments_hide_deleted_author_select ON public.post_comments;
DROP POLICY IF EXISTS posts_hide_deleted_author_select ON public.posts;
DROP POLICY IF EXISTS reviews_hide_deleted_profiles_select ON public.reviews;
DROP POLICY IF EXISTS products_hide_deleted_seller_select ON public.products;
DROP POLICY IF EXISTS profiles_hide_deleted_select ON public.profiles;
DROP FUNCTION IF EXISTS public.gwa_deleted_profile_visible_to_reader(uuid);
DROP FUNCTION IF EXISTS public.gwa_profile_is_deleted(uuid);
DELETE FROM public.feature_flags WHERE name = 'profile_deletion';
DROP POLICY IF EXISTS products_block_deleted_member_insert ON public.products;
DROP POLICY IF EXISTS products_block_deleted_member_update ON public.products;
DROP POLICY IF EXISTS products_block_deleted_member_delete ON public.products;
DROP FUNCTION IF EXISTS public.gwa_current_member_blocked();
DROP FUNCTION IF EXISTS public.gwa_restore_profile(uuid);
DROP FUNCTION IF EXISTS public.gwa_revoke_user_sessions(uuid);
DROP FUNCTION IF EXISTS public.gwa_profile_purge_fk_blockers(uuid);
DROP FUNCTION IF EXISTS public.gwa_deletion_approval_valid_days();
DROP FUNCTION IF EXISTS public.gwa_mark_deletion_executed(uuid);
DROP FUNCTION IF EXISTS public.gwa_soft_delete_profile(uuid, uuid, text, text);
DROP FUNCTION IF EXISTS public.gwa_profile_deletion_blockers(uuid);
DROP FUNCTION IF EXISTS public.gwa_profile_accounting_retention_until(uuid);
DROP FUNCTION IF EXISTS public.gwa_profile_has_accounting(uuid);
DROP FUNCTION IF EXISTS public.gwa_accounting_retention_until(integer);
DROP FUNCTION IF EXISTS public.gwa_deletion_grace_days(text);
DROP TABLE IF EXISTS public.profile_deletion_holds;
DROP TABLE IF EXISTS public.profile_deletion_requests;
DROP TABLE IF EXISTS public.profile_deletion_settings;
DROP FUNCTION IF EXISTS public.gwa_blocklist_retention_years();
DROP FUNCTION IF EXISTS public.gwa_blocklist_subject_frozen(uuid);
DROP FUNCTION IF EXISTS public.gwa_blocklist_record_profile(uuid, text, text);
DROP TRIGGER IF EXISTS trg_1_protect_profile_deletion ON public.profiles;
DROP FUNCTION IF EXISTS public.gwa_protect_profile_deletion_fields();
DROP INDEX IF EXISTS public.idx_profiles_deleted_at;
DROP INDEX IF EXISTS public.idx_profiles_moderation_flag;
ALTER TABLE public.profiles DROP CONSTRAINT IF EXISTS profiles_moderation_flag_check;
ALTER TABLE public.profiles
  DROP COLUMN IF EXISTS deleted_at,
  DROP COLUMN IF EXISTS deleted_by,
  DROP COLUMN IF EXISTS deletion_reason,
  DROP COLUMN IF EXISTS moderation_flag;
COMMIT;
