-- 093b ROLLBACK — retire les policies de garde de storage.objects et realtime.messages.
-- Même rôle habilité que 093b. À exécuter AVANT le rollback de 093 (qui supprime
-- gwa_current_member_blocked). Idempotent.
BEGIN;
DO $b$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['storage.objects', 'realtime.messages'] LOOP
    IF to_regclass(t) IS NULL THEN CONTINUE; END IF;
    EXECUTE format('DROP POLICY IF EXISTS gwa_block_blocked_member_insert ON %s', t);
    EXECUTE format('DROP POLICY IF EXISTS gwa_block_blocked_member_update ON %s', t);
    EXECUTE format('DROP POLICY IF EXISTS gwa_block_blocked_member_delete ON %s', t);
  END LOOP;
END
$b$;
COMMIT;
