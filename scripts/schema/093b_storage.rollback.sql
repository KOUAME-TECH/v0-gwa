-- 093b_storage ROLLBACK — retire les policies de garde de storage.objects uniquement (ne touche pas realtime.messages).
-- Même rôle que 093b_storage : propriétaire de storage.objects (prod : supabase_storage_admin) ou membre avec USAGE.
-- À exécuter AVANT le rollback de 093 (qui supprime gwa_current_member_blocked). Idempotent.
BEGIN;
DO $guard$
DECLARE v_owner text;
BEGIN
  IF to_regclass('storage.objects') IS NULL THEN
    RAISE NOTICE '093b_storage ROLLBACK : table storage.objects absente, rien à retirer';
    RETURN;
  END IF;
  SELECT pg_get_userbyid(c.relowner) INTO v_owner FROM pg_class c WHERE c.oid = to_regclass('storage.objects');
  IF NOT (coalesce((SELECT r.rolsuper FROM pg_roles r WHERE r.rolname = current_user), false)
          OR pg_has_role(current_user, (SELECT c.relowner FROM pg_class c WHERE c.oid = to_regclass('storage.objects')), 'USAGE')) THEN
    RAISE EXCEPTION '093b_storage ROLLBACK : % n''est ni propriétaire de storage.objects ni membre de % — rien n''est retiré. Exécuter ce rollback en tant que %', current_user, v_owner, v_owner
      USING ERRCODE = 'insufficient_privilege';
  END IF;
EXCEPTION WHEN insufficient_privilege THEN
  -- ex. schéma storage inaccessible à l'exécutant : même refus clair, rien n'est modifié.
  RAISE EXCEPTION '093b_storage ROLLBACK : % ne peut pas gérer storage.objects (droit insuffisant : %) — rien n''est modifié. Exécuter ce script en tant que propriétaire de storage.objects', current_user, SQLERRM
    USING ERRCODE = 'insufficient_privilege';
END
$guard$;
DROP POLICY IF EXISTS gwa_block_blocked_member_insert ON storage.objects;
DROP POLICY IF EXISTS gwa_block_blocked_member_update ON storage.objects;
DROP POLICY IF EXISTS gwa_block_blocked_member_delete ON storage.objects;
COMMIT;
