-- 093b — Policies de garde sur storage.objects et realtime.messages, À EXÉCUTER PAR UN RÔLE HABILITÉ
-- (propriétaire de la table ou membre de ce rôle) quand 093 a émis l'avertissement « policies de garde
-- NON posées ». Prod (lecture catalogue 16/12) : storage.objects → supabase_storage_admin,
-- realtime.messages → supabase_realtime_admin ; postgres n'est membre d'aucun des deux.
-- Voies possibles : éditeur SQL du dashboard si la session y agit comme rôle habilité, ou
-- SET ROLE <propriétaire> si c'est permis à la session. À vérifier AVANT (lecture seule) :
--   SELECT current_user, c.oid::regclass, pg_get_userbyid(c.relowner) AS owner,
--          pg_has_role(current_user, c.relowner, 'USAGE') AS peut_gerer
--   FROM pg_class c WHERE c.oid IN (to_regclass('storage.objects'), to_regclass('realtime.messages'));
-- Prérequis : 093 appliquée (public.gwa_current_member_blocked). Idempotent. Échoue explicitement
-- (rien n'est posé) si le rôle n'est pas habilité : aucune policy partielle.
BEGIN;
DO $b$
DECLARE t text;
BEGIN
  IF to_regprocedure('public.gwa_current_member_blocked()') IS NULL THEN
    RAISE EXCEPTION '093b: 093 non appliquée (gwa_current_member_blocked absente)';
  END IF;
  FOREACH t IN ARRAY ARRAY['storage.objects', 'realtime.messages'] LOOP
    IF to_regclass(t) IS NULL THEN
      RAISE NOTICE '093b: % absente, ignorée', t;
      CONTINUE;
    END IF;
    EXECUTE format('DROP POLICY IF EXISTS gwa_block_blocked_member_insert ON %s', t);
    EXECUTE format('CREATE POLICY gwa_block_blocked_member_insert ON %s AS RESTRICTIVE FOR INSERT TO authenticated WITH CHECK (NOT public.gwa_current_member_blocked())', t);
    EXECUTE format('DROP POLICY IF EXISTS gwa_block_blocked_member_update ON %s', t);
    EXECUTE format('CREATE POLICY gwa_block_blocked_member_update ON %s AS RESTRICTIVE FOR UPDATE TO authenticated USING (NOT public.gwa_current_member_blocked()) WITH CHECK (NOT public.gwa_current_member_blocked())', t);
    EXECUTE format('DROP POLICY IF EXISTS gwa_block_blocked_member_delete ON %s', t);
    EXECUTE format('CREATE POLICY gwa_block_blocked_member_delete ON %s AS RESTRICTIVE FOR DELETE TO authenticated USING (NOT public.gwa_current_member_blocked())', t);
  END LOOP;
END
$b$;
COMMIT;
