-- Rollback 093 : retour exact au schéma d'avant 093.
-- ATTENTION : l'historique profile_deletion_requests et profile_deletion_holds est supprimé
-- (l'exporter avant si besoin : journal conservé 5 ans après la purge, avis Juridique du 09/12/2026).
-- Les produits mis en pause et les profils suspendus ne sont pas réactivés ; les sessions
-- révoquées ne sont pas restaurées ; le ban GoTrue posé par l'API reste (le lever par l'API admin).
BEGIN;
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
