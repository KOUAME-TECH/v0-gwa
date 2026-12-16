-- 098 ROLLBACK — rétablit les droits de public.profiles et public.profiles_self_pii relevés en prod
-- (lecture seule) le 16/12/2026, avant 098 :
--   * profiles : authenticated=awd (INSERT, UPDATE, DELETE de table ; aucun droit de colonne INSERT/UPDATE) ;
--   * profiles_self_pii : anon=arwd et authenticated=arwd (SELECT, INSERT, UPDATE, DELETE de table).
-- Rétablit un état moins sûr (le téléphone reste protégé par le trigger 086) : à n'utiliser qu'en cas de régression.
-- Idempotent.

BEGIN;

DO $rb$
DECLARE
  v_cols text;
BEGIN
  SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY a.attnum)
    INTO v_cols
  FROM pg_attribute a
  WHERE a.attrelid = 'public.profiles'::regclass AND a.attnum > 0 AND NOT a.attisdropped;
  -- retire les droits de colonne posés par 098, puis rend les droits de table
  EXECUTE format('REVOKE INSERT (%s), UPDATE (%s) ON TABLE public.profiles FROM authenticated', v_cols, v_cols);
END
$rb$;

GRANT INSERT, UPDATE ON TABLE public.profiles TO authenticated;

GRANT INSERT, UPDATE, DELETE ON TABLE public.profiles_self_pii TO anon, authenticated;

COMMIT;
