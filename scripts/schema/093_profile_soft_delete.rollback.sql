-- Rollback 093 : retour exact au schéma d'avant 093.
-- ATTENTION : l'historique profile_deletion_requests et profile_deletion_holds est supprimé
-- (l'exporter avant si besoin : journal conservé 5 ans après la purge, avis Juridique du 09/12/2026).
-- Les produits mis en pause et les profils suspendus ne sont pas réactivés ; les sessions
-- révoquées ne sont pas restaurées ; les empreintes anti-réinscription sont supprimées ; le ban GoTrue posé par l'API reste (le lever par l'API admin).
BEGIN;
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
