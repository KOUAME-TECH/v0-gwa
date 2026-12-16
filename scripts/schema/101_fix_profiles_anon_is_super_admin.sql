-- 101 — Correctif incident prod du 16/12/2026 : lecture de public.profiles impossible pour anon et authenticated.
-- NON APPLIQUÉE. À appliquer en prod par le Coordinator après GO QA.
--
-- Symptôme : /api/health répond 503 depuis 12:43 (Abidjan), juste après l'application de 093 (12:41).
-- La lecture anonyme de public.profiles échoue avec « permission denied for function is_super_admin ».
--
-- Cause : 093 a ajouté la policy RESTRICTIVE profiles_hide_deleted_select (FOR SELECT TO anon, authenticated) :
--   USING (deleted_at IS NULL OR id = (SELECT auth.uid()) OR COALESCE(public.is_super_admin((SELECT auth.uid())), false))
-- Or, en prod, EXECUTE sur public.is_super_admin(uuid) n'est accordé qu'à postgres et service_role
-- (035 : REVOKE ... FROM anon, authenticated ; relevé des droits prod : execs = postgres, service_role).
-- PostgreSQL vérifie le droit EXECUTE sur les fonctions d'une policy quand l'expression est initialisée,
-- pour le rôle courant : toute lecture de profiles par anon OU authenticated échoue, quel que soit le
-- résultat des autres branches du OR (pas de court-circuit possible).
-- Les tests PGlite de 093 accordaient EXECUTE à anon et authenticated sur is_super_admin, d'où l'écart.
--
-- Les autres policies « hide_deleted » de 093 (products, reviews, posts, post_comments, followers,
-- cooperative_members, rfq_requests) passent par public.gwa_deleted_profile_visible_to_reader(uuid),
-- SECURITY DEFINER (propriétaire postgres) avec EXECUTE accordé à anon et authenticated : elles ne sont
-- pas touchées et fonctionnent pour anon.
--
-- Correctif : la policy garde son nom, son caractère RESTRICTIVE, sa commande (SELECT) et ses rôles
-- (anon, authenticated), et sa condition devient
--   USING (public.gwa_deleted_profile_visible_to_reader(id))
-- Cette fonction de 093 calcule exactement la condition d'origine :
--   NOT gwa_profile_is_deleted(id)  <=>  deleted_at IS NULL   (id est la clé primaire, NOT NULL ;
--                                                             gwa_profile_is_deleted lit profiles sans RLS,
--                                                             propriétaire postgres, RLS non forcée)
--   OR id = (SELECT auth.uid())
--   OR COALESCE(public.is_super_admin((SELECT auth.uid())), false)
-- Elle s'exécute avec les droits de son propriétaire, qui peut appeler is_super_admin. La sémantique de 093
-- est donc conservée à l'identique : aucune visibilité élargie, pour anon, authenticated ou super_admin.
--
-- Pourquoi pas la séparation en deux policies (une sans fonction pour anon, une TO authenticated avec
-- is_super_admin) : authenticated n'a pas non plus EXECUTE sur is_super_admin en prod, donc la seconde
-- policy casserait la lecture de profiles pour tous les membres connectés. De plus, deux policies
-- RESTRICTIVE se combinent en ET : une policy super_admin séparée ne pourrait pas rouvrir l'accès.
-- Pourquoi pas GRANT EXECUTE ON is_super_admin TO anon : cela rouvrirait l'appel RPC direct de la fonction
-- (énumération des super_admin en passant n'importe quel uuid), fermé volontairement par 035, et il
-- faudrait aussi l'accorder à authenticated.
--
-- Ne touche ni aux droits de fonction, ni aux données, ni au wallet. Idempotente.

BEGIN;

DO $g101$
DECLARE
  v_ok boolean;
BEGIN
  IF to_regclass('public.profiles') IS NULL THEN
    RAISE EXCEPTION '101: public.profiles absente';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'profiles' AND column_name = 'deleted_at') THEN
    RAISE EXCEPTION '101: colonne profiles.deleted_at absente (093 non appliquée ?)';
  END IF;
  -- La fonction de 093 doit exister, être SECURITY DEFINER, avoir un search_path fixé et être exécutable par anon et authenticated.
  SELECT p.prosecdef
         AND EXISTS (SELECT 1 FROM unnest(coalesce(p.proconfig, '{}')) c WHERE c LIKE 'search_path=%')
         AND has_function_privilege('anon', p.oid, 'EXECUTE')
         AND has_function_privilege('authenticated', p.oid, 'EXECUTE')
         AND pg_get_userbyid(p.proowner) NOT IN ('anon', 'authenticated')
    INTO v_ok
  FROM pg_proc p
  WHERE p.oid = to_regprocedure('public.gwa_deleted_profile_visible_to_reader(uuid)');
  IF NOT coalesce(v_ok, false) THEN
    RAISE EXCEPTION '101: public.gwa_deleted_profile_visible_to_reader(uuid) absente ou non conforme (SECURITY DEFINER, search_path, EXECUTE anon/authenticated)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.profiles'::regclass AND polname = 'profiles_hide_deleted_select') THEN
    RAISE EXCEPTION '101: policy profiles_hide_deleted_select absente (093 non appliquée ?)';
  END IF;
END
$g101$;

DROP POLICY IF EXISTS profiles_hide_deleted_select ON public.profiles;
CREATE POLICY profiles_hide_deleted_select ON public.profiles
  AS RESTRICTIVE FOR SELECT TO anon, authenticated
  USING (public.gwa_deleted_profile_visible_to_reader(id));

COMMIT;
