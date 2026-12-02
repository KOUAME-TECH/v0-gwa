-- Rollback 087 — rétablit l'état prod du 02/12/2026 (avant 087) : scores lisibles par tous (EXPOSITION), vue profiles_public avec scg_*,
-- policies SELECT en rôle public, SELECT anon sur scg_scores/scg_history. À n'utiliser que si le code déployé lit encore profiles.scg_* avec la session du membre.
BEGIN;

REVOKE SELECT ON TABLE public.profiles FROM PUBLIC, anon, authenticated;
GRANT SELECT (
  a_vehicule_transport, annee_debut_activite, avatar_url, bio, capacite_stockage_tonnes,
  certif_bio, certif_fairtrade, city, coop_id, coop_type, country, craft_type, created_at,
  digest_enabled, digest_last_sent_at, experience_years, filieres, full_name, id, interests,
  is_suspended, is_verified, member_count, mode_culture, nb_hectares_total, nb_membres,
  onboarding_completed, onboarding_completed_at, preferred_language, pricing_plan_id,
  production_type, profile_completion_pct, rating, rccm_verified, registration_number,
  scg_badge, scg_bancable, scg_calculated_at, scg_criteria, scg_score, sub_type,
  subscription_expires_at, subscription_tier, surface_area, surface_ha, total_reviews,
  updated_at, user_type, zones_production
) ON public.profiles TO anon, authenticated;

DROP VIEW IF EXISTS public.profiles_public;
CREATE VIEW public.profiles_public WITH (security_invoker = true) AS
  SELECT id, full_name, avatar_url, bio, user_type, country, city, is_verified, rating, total_reviews, production_type,
         scg_score, scg_badge, scg_bancable, created_at, sub_type, profile_completion_pct
  FROM public.profiles;
REVOKE ALL ON public.profiles_public FROM PUBLIC;
GRANT INSERT, SELECT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.profiles_public TO anon, authenticated, service_role;  -- identique à la prod avant 087

GRANT SELECT ON public.scg_scores, public.scg_history TO anon;
DROP POLICY IF EXISTS scg_scores_select_own ON public.scg_scores;
CREATE POLICY scg_scores_select_own ON public.scg_scores FOR SELECT TO public USING ((SELECT auth.uid()) = user_id);
DROP POLICY IF EXISTS scg_history_owner ON public.scg_history;
CREATE POLICY scg_history_owner ON public.scg_history FOR SELECT TO public USING ((SELECT auth.uid()) = profile_id);

COMMIT;
