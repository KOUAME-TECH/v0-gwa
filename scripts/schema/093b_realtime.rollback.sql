-- 093b_realtime ROLLBACK — retire les policies de garde de realtime.messages uniquement (ne touche pas storage.objects).
-- Même rôle que 093b_realtime : propriétaire de realtime.messages (prod : supabase_realtime_admin) ou membre avec USAGE.
-- À exécuter AVANT le rollback de 093 (qui supprime gwa_current_member_blocked). Idempotent.
BEGIN;
DO $guard$
DECLARE v_owner text;
BEGIN
  IF to_regclass('realtime.messages') IS NULL THEN
    RAISE NOTICE '093b_realtime ROLLBACK : table realtime.messages absente, rien à retirer';
    RETURN;
  END IF;
  SELECT pg_get_userbyid(c.relowner) INTO v_owner FROM pg_class c WHERE c.oid = to_regclass('realtime.messages');
  IF NOT (coalesce((SELECT r.rolsuper FROM pg_roles r WHERE r.rolname = current_user), false)
          OR pg_has_role(current_user, (SELECT c.relowner FROM pg_class c WHERE c.oid = to_regclass('realtime.messages')), 'USAGE')) THEN
    RAISE EXCEPTION '093b_realtime ROLLBACK : % n''est ni propriétaire de realtime.messages ni membre de % — rien n''est retiré. Exécuter ce rollback en tant que %', current_user, v_owner, v_owner
      USING ERRCODE = 'insufficient_privilege';
  END IF;
EXCEPTION WHEN insufficient_privilege THEN
  -- ex. schéma realtime inaccessible à l'exécutant : même refus clair, rien n'est modifié.
  RAISE EXCEPTION '093b_realtime ROLLBACK : % ne peut pas gérer realtime.messages (droit insuffisant : %) — rien n''est modifié. Exécuter ce script en tant que propriétaire de realtime.messages', current_user, SQLERRM
    USING ERRCODE = 'insufficient_privilege';
END
$guard$;
DROP POLICY IF EXISTS gwa_block_blocked_member_insert ON realtime.messages;
DROP POLICY IF EXISTS gwa_block_blocked_member_update ON realtime.messages;
DROP POLICY IF EXISTS gwa_block_blocked_member_delete ON realtime.messages;
COMMIT;
