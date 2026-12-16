-- Rollback exact de 094 : retire les triggers, les fonctions et la clé de configuration.
-- Restaure aussi les droits TRUNCATE d'origine de PUBLIC, anon et authenticated sur platform_settings (et le
-- commentaire de table d'origine), mémorisés par 094 dans le commentaire de table.
-- Aucune commande n'est modifiée (094 n'a jamais modifié de données existantes).
-- Les commandes créées pendant que le drapeau était allumé gardent leur commission (valeur facturée).
-- Les lignes pricing_param_audit écrites pour zero_loss_guard sont CONSERVÉES (journal d'audit, écriture seule
-- par trigger) : elles restent la trace des changements, y compris de ce rollback.
BEGIN;
DROP TRIGGER IF EXISTS trg_z_orders_zero_loss_guard ON public.orders;
DROP FUNCTION IF EXISTS public.orders_zero_loss_guard();
DROP TRIGGER IF EXISTS trg_zero_loss_guard_settings_guard ON public.platform_settings;
DROP TRIGGER IF EXISTS trg_zero_loss_guard_settings_audit ON public.platform_settings;
DROP FUNCTION IF EXISTS public.zero_loss_guard_settings_guard();
DROP FUNCTION IF EXISTS public.zero_loss_guard_settings_audit();
DELETE FROM public.platform_settings WHERE key = 'zero_loss_guard';
DROP TRIGGER IF EXISTS trg_zero_loss_guard_settings_no_truncate ON public.platform_settings;
DROP FUNCTION IF EXISTS public.zero_loss_guard_settings_no_truncate();
-- Droits TRUNCATE d'origine : restaurés seulement pour les bénéficiaires mémorisés, puis mémoire effacée.
-- Sans mémoire (rollback rejoué, ou 094 jamais appliquée), les droits ne sont pas touchés.
DO $do$
DECLARE
  c_mark constant text := '[094 truncate_acl ';
  v_comment text := obj_description('public.platform_settings'::regclass, 'pg_class');
  v_pos integer;
  v_state jsonb;
  v_orig text;
  v_grantee text;
BEGIN
  IF v_comment IS NULL THEN RETURN; END IF;
  v_pos := position(c_mark in v_comment);
  IF v_pos = 0 THEN RETURN; END IF;
  v_state := substr(v_comment, v_pos + length(c_mark), length(v_comment) - (v_pos + length(c_mark)) + 1 - 1)::jsonb;
  FOR v_grantee IN SELECT jsonb_array_elements_text(v_state -> 'grantees') LOOP
    IF v_grantee IN ('PUBLIC', 'anon', 'authenticated') THEN
      EXECUTE format('GRANT TRUNCATE ON TABLE public.platform_settings TO %s',
                     CASE WHEN v_grantee = 'PUBLIC' THEN 'PUBLIC' ELSE quote_ident(v_grantee) END);
    END IF;
  END LOOP;
  IF jsonb_typeof(v_state -> 'comment') = 'string' THEN
    v_orig := v_state ->> 'comment';
  ELSIF v_pos > 1 THEN
    v_orig := left(v_comment, v_pos - 2);  -- retire le saut de ligne ajouté par 094
  ELSE
    v_orig := NULL;
  END IF;
  EXECUTE format('COMMENT ON TABLE public.platform_settings IS %L', v_orig);
END
$do$;
COMMIT;
