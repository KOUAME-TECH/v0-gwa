-- Rollback exact de 094 : retire les triggers, les fonctions et la clé de configuration.
-- Restaure aussi les droits TRUNCATE d'origine de PUBLIC, anon et authenticated sur platform_settings (et le
-- commentaire de table d'origine), mémorisés par 094 dans le commentaire de table. Ces droits ne sont rendus que
-- si 095 (#99) n'est pas appliquée (détection sans marqueur, voir plus bas).
-- Retire aussi le trigger et la fonction de trace AFTER TRUNCATE, et rétablit la contrainte action de
-- pricing_param_audit si aucune ligne TRUNCATE n'y a été écrite (sinon elle est conservée pour garder la trace).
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
DROP TRIGGER IF EXISTS trg_zero_loss_guard_settings_truncate_audit ON public.platform_settings;
DROP FUNCTION IF EXISTS public.zero_loss_guard_settings_truncate_audit();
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
  v_095 boolean;
BEGIN
  IF v_comment IS NULL THEN RETURN; END IF;
  v_pos := position(c_mark in v_comment);
  IF v_pos = 0 THEN RETURN; END IF;
  v_state := substr(v_comment, v_pos + length(c_mark), length(v_comment) - (v_pos + length(c_mark)) + 1 - 1)::jsonb;
  -- Compatibilité 095 (#99) : si 095 est appliquée, elle a retiré TRUNCATE à PUBLIC, anon et authenticated et
  -- gouverne ces droits ; le rollback de 094 ne les rend pas. Détection de 095, sans marqueur (095 inchangée) :
  --  (a) privilèges par défaut de postgres sur les tables de public présents, sans TRUNCATE pour PUBLIC, anon ni
  --      authenticated (état prod laissé par 095) ; ou
  --  (b) aucun privilège par défaut de ce type : une autre relation de public accordait TRUNCATE à anon ou
  --      authenticated au moment de 094 (mémorisé : others_truncate), et plus aucune ne l'accorde.
  -- Avant 095, en prod, les défauts accordent TRUNCATE et 59 relations l'accordent à anon/authenticated.
  v_095 := CASE WHEN EXISTS (SELECT 1 FROM pg_default_acl d
                             WHERE d.defaclrole = 'postgres'::regrole AND d.defaclobjtype = 'r'
                               AND d.defaclnamespace = 'public'::regnamespace)
    THEN NOT EXISTS (SELECT 1 FROM pg_default_acl d
                     CROSS JOIN aclexplode(d.defaclacl) a
                     WHERE d.defaclrole = 'postgres'::regrole AND d.defaclobjtype = 'r'
                       AND d.defaclnamespace = 'public'::regnamespace
                       AND a.privilege_type = 'TRUNCATE'
                       AND (a.grantee = 0 OR pg_get_userbyid(a.grantee) IN ('anon', 'authenticated')))
    ELSE COALESCE((v_state ->> 'others_truncate')::boolean, false)
         AND NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                         WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
                           AND c.oid <> 'public.platform_settings'::regclass
                           AND (has_table_privilege('anon', c.oid, 'TRUNCATE')
                                OR has_table_privilege('authenticated', c.oid, 'TRUNCATE')))
  END;
  FOR v_grantee IN SELECT jsonb_array_elements_text(v_state -> 'grantees') LOOP
    IF NOT v_095 AND v_grantee IN ('PUBLIC', 'anon', 'authenticated') THEN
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
DO $do$
DECLARE
  r record;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.pricing_param_audit WHERE action = 'TRUNCATE') THEN
    FOR r IN
      SELECT c.conname
      FROM pg_constraint c
      WHERE c.conrelid = 'public.pricing_param_audit'::regclass AND c.contype = 'c'
        AND pg_get_constraintdef(c.oid) LIKE '%action%'
        AND pg_get_constraintdef(c.oid) LIKE '%TRUNCATE%'
    LOOP
      EXECUTE format('ALTER TABLE public.pricing_param_audit DROP CONSTRAINT %I', r.conname);
      EXECUTE format('ALTER TABLE public.pricing_param_audit ADD CONSTRAINT %I CHECK (action IN (''INSERT'', ''UPDATE'', ''DELETE''))', r.conname);
    END LOOP;
  END IF;
END
$do$;
COMMIT;
