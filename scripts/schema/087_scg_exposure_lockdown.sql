-- 087 — Exposition publique du Score de Confiance GWA (SCG) : fermeture (condition QA n°6, 02/12/2026).
-- NON APPLIQUÉE. À appliquer STRICTEMENT APRÈS le déploiement de #71 et #73 (ordre : 083 → 084 → 085 → 086 → #70 → #71 + #73 déployés → 087 EN DERNIER).
-- (PAS AVANT : le code antérieur à #73 lit profiles.scg_* et onesignal_player_id avec la session du membre / anonyme et casserait en 42501.)
--
-- Constat prod (lecture seule, 02/12/2026) :
--   * profiles : policy profiles_select_all USING (true) + GRANT SELECT par colonnes à anon ET authenticated, dont
--     scg_score, scg_badge, scg_bancable, scg_calculated_at, scg_criteria  → tout le monde lit le score de tous les profils via PostgREST ;
--   * vue public.profiles_public (security_invoker = true) : expose scg_score, scg_badge, scg_bancable ;
--   * scg_scores / scg_history : SELECT accordé à anon ; policies SELECT en rôle public (la RLS (auth.uid() = …) bloque aujourd'hui anon par accident).
-- Aucun SELECT au niveau table sur profiles pour anon/authenticated en prod (grants par colonne seulement).
-- Par sécurité : REVOKE SELECT au niveau table (retire aussi les privilèges de colonnes), puis GRANT SELECT d'une liste
-- explicite de colonnes SANS scg_*. Les colonnes futures ne sont PAS lisibles tant qu'elles ne sont pas ajoutées ici (liste blanche).
-- Conséquence : select('*') sur profiles échoue pour anon/authenticated (déjà le cas en prod : 42501). Le propriétaire lit son score par
-- profile_self() (SECURITY DEFINER) ou /api/auth/me ; le serveur par la service role.
-- Rollback : 087_scg_exposure_lockdown.rollback.sql (restaure l'état prod du 02/12/2026).

BEGIN;

-- 1. profiles : liste blanche de colonnes (44 colonnes, scg_* exclues)
REVOKE SELECT ON TABLE public.profiles FROM PUBLIC, anon, authenticated;
GRANT SELECT (
  a_vehicule_transport, annee_debut_activite, avatar_url, bio, capacite_stockage_tonnes,
  certif_bio, certif_fairtrade, city, coop_id, coop_type, country, craft_type, created_at,
  digest_enabled, digest_last_sent_at, experience_years, filieres, full_name, id, interests,
  is_suspended, is_verified, member_count, mode_culture, nb_hectares_total, nb_membres,
  onboarding_completed, onboarding_completed_at, preferred_language, pricing_plan_id,
  production_type, profile_completion_pct, rating, rccm_verified, registration_number,
  sub_type, subscription_expires_at, subscription_tier, surface_area, surface_ha,
  total_reviews, updated_at, user_type, zones_production
) ON public.profiles TO anon, authenticated;

-- 2. profiles_public : plus de scg_*, security_invoker conservé (les droits de colonne de l'appelant s'appliquent)
DROP VIEW IF EXISTS public.profiles_public;
CREATE VIEW public.profiles_public WITH (security_invoker = true) AS
  SELECT id, full_name, avatar_url, bio, user_type, country, city, is_verified, rating, total_reviews, production_type, created_at, sub_type, profile_completion_pct
  FROM public.profiles;
REVOKE ALL ON public.profiles_public FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.profiles_public TO anon, authenticated, service_role;

-- 3. scg_scores / scg_history : illisibles par anon (privilège + policy réservée à authenticated)
REVOKE ALL ON public.scg_scores, public.scg_history FROM PUBLIC, anon;
DROP POLICY IF EXISTS scg_scores_select_own ON public.scg_scores;
CREATE POLICY scg_scores_select_own ON public.scg_scores FOR SELECT TO authenticated USING ((SELECT auth.uid()) = user_id);
DROP POLICY IF EXISTS scg_history_owner ON public.scg_history;
CREATE POLICY scg_history_owner ON public.scg_history FOR SELECT TO authenticated USING ((SELECT auth.uid()) = profile_id);

COMMIT;

-- Post-contrôles (lecture seule) :
-- SELECT grantee, column_name FROM information_schema.column_privileges WHERE table_schema='public' AND table_name='profiles'
--   AND privilege_type='SELECT' AND grantee IN ('anon','authenticated') AND column_name LIKE 'scg\_%';   -- attendu : 0 ligne
-- SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='profiles_public' AND column_name LIKE 'scg%'; -- attendu : 0
-- SELECT reloptions FROM pg_class WHERE oid='public.profiles_public'::regclass;                                                        -- attendu : {security_invoker=true}
-- SELECT policyname, roles FROM pg_policies WHERE tablename IN ('scg_scores','scg_history');                                           -- attendu : {authenticated}
-- SELECT has_table_privilege('anon','public.scg_scores','SELECT'), has_table_privilege('anon','public.scg_history','SELECT');         -- attendu : f, f
