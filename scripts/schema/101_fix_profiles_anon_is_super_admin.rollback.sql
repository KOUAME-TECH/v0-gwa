-- 101 — rollback : restaure la policy profiles_hide_deleted_select exactement comme posée par 093.
-- ATTENTION : après ce rollback, la lecture de public.profiles par anon et authenticated échoue de nouveau
-- avec « permission denied for function is_super_admin » (état prod depuis le 16/12 12:41), et /api/health
-- repasse en 503. À n'utiliser qu'en connaissance de cause.
-- Ne supprime aucune fonction (gwa_deleted_profile_visible_to_reader appartient à 093). Idempotent.

BEGIN;

DROP POLICY IF EXISTS profiles_hide_deleted_select ON public.profiles;
CREATE POLICY profiles_hide_deleted_select ON public.profiles
  AS RESTRICTIVE FOR SELECT TO anon, authenticated
  USING (deleted_at IS NULL OR id = (SELECT auth.uid()) OR COALESCE(public.is_super_admin((SELECT auth.uid())), false));

COMMIT;
