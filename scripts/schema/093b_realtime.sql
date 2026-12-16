-- 093b_realtime — Policies de garde sur realtime.messages uniquement (QA @763432a, condition 1).
-- À EXÉCUTER PAR LE PROPRIÉTAIRE DE realtime.messages (prod, lecture catalogue 16/12 : supabase_realtime_admin) ou par un rôle
-- qui en est membre avec USAGE. Ne touche jamais storage.objects : chaque propriétaire peut donc exécuter
-- sa partie seule. postgres n'est membre d'aucun des deux propriétaires, et l'éditeur SQL du
-- dashboard exécute en tant que postgres : aucune voie supportée connue (voir note §5 ter et body PR).
-- Garde-fou en tête : refuse AVANT toute écriture, avec un message clair, si l'exécutant n'est pas
-- habilité. Prérequis : 093 appliquée (public.gwa_current_member_blocked). Idempotent.
-- Vérification AVANT (lecture seule) :
--   SELECT current_user, pg_get_userbyid(c.relowner) AS owner, pg_has_role(current_user, c.relowner, 'USAGE') AS peut_gerer
--   FROM pg_class c WHERE c.oid = to_regclass('realtime.messages');
BEGIN;
DO $guard$
DECLARE v_owner text;
BEGIN
  IF to_regclass('realtime.messages') IS NULL THEN
    RAISE EXCEPTION '093b_realtime: table realtime.messages absente — rien à poser';
  END IF;
  SELECT pg_get_userbyid(c.relowner) INTO v_owner FROM pg_class c WHERE c.oid = to_regclass('realtime.messages');
  IF NOT (coalesce((SELECT r.rolsuper FROM pg_roles r WHERE r.rolname = current_user), false)
          OR pg_has_role(current_user, (SELECT c.relowner FROM pg_class c WHERE c.oid = to_regclass('realtime.messages')), 'USAGE')) THEN
    RAISE EXCEPTION '093b_realtime: % n''est ni propriétaire de realtime.messages ni membre de % — rien n''est posé. Exécuter ce script en tant que % (ou voir l''alternative dans docs/093-profile-deletion-design.md §5 ter)', current_user, v_owner, v_owner
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF to_regprocedure('public.gwa_current_member_blocked()') IS NULL THEN
    RAISE EXCEPTION '093b_realtime: 093 non appliquée (gwa_current_member_blocked absente)';
  END IF;
EXCEPTION WHEN insufficient_privilege THEN
  -- ex. schéma realtime inaccessible à l'exécutant : même refus clair, rien n'est modifié.
  RAISE EXCEPTION '093b_realtime : % ne peut pas gérer realtime.messages (droit insuffisant : %) — rien n''est modifié. Exécuter ce script en tant que propriétaire de realtime.messages', current_user, SQLERRM
    USING ERRCODE = 'insufficient_privilege';
END
$guard$;
DO $b$
BEGIN
  DROP POLICY IF EXISTS gwa_block_blocked_member_insert ON realtime.messages;
  CREATE POLICY gwa_block_blocked_member_insert ON realtime.messages AS RESTRICTIVE FOR INSERT TO authenticated WITH CHECK (NOT public.gwa_current_member_blocked());
  DROP POLICY IF EXISTS gwa_block_blocked_member_update ON realtime.messages;
  CREATE POLICY gwa_block_blocked_member_update ON realtime.messages AS RESTRICTIVE FOR UPDATE TO authenticated USING (NOT public.gwa_current_member_blocked()) WITH CHECK (NOT public.gwa_current_member_blocked());
  DROP POLICY IF EXISTS gwa_block_blocked_member_delete ON realtime.messages;
  CREATE POLICY gwa_block_blocked_member_delete ON realtime.messages AS RESTRICTIVE FOR DELETE TO authenticated USING (NOT public.gwa_current_member_blocked());
END
$b$;
COMMIT;
