-- 096 — Retrait de MAINTAIN (PostgreSQL 17) pour PUBLIC, anon et authenticated sur les relations de public,
--        et de SELECT et UPDATE sur les séquences de public pour anon et authenticated (USAGE conservé),
--        plus les privilèges par défaut correspondants de postgres dans public.
-- NON APPLIQUÉE. Application en prod : GO ÉCRIT DE YAO REQUIS. Rien n'a été appliqué.
-- Indépendante de 095 (#99) : 095 retire TRUNCATE/REFERENCES/TRIGGER, 096 retire MAINTAIN et les droits de séquence.
-- Aucun droit commun ; applicables dans n'importe quel ordre, et chaque rollback ne rend que ses propres droits.
--
-- Constat prod (lecture seule, 16/12/2026, projet frorfexbcyfbydkiwxqv, PostgreSQL 17.6, pg_class.relacl, pg_default_acl) :
--   * MAINTAIN accordé à anon et/ou authenticated sur 65 relations de public (64 tables + la vue profiles_self_pii) :
--       - anon ET authenticated : 60 (59 tables + profiles_self_pii) ;
--       - authenticated seulement : message_hidden, message_reactions, profiles, scg_history, scg_scores.
--     Aucun droit MAINTAIN pour PUBLIC.
--   * Séquences de public : 2, propriété de postgres.
--       - digest_runs_id_seq (serial de digest_runs.id, défaut nextval) ;
--       - pricing_param_audit_id_seq (identité GENERATED ALWAYS de pricing_param_audit.id).
--     anon et authenticated ont rwU (SELECT, UPDATE, USAGE) sur les deux.
--   * Privilèges par défaut de postgres dans public : tables anon/authenticated = arwdDxtm (m = MAINTAIN) ;
--     séquences anon/authenticated = rwU. Ceux de supabase_admin sont identiques mais non modifiables par postgres.
--   * Écritures concernées : digest_runs est alimentée par run_harmattan_digest() et pricing_param_audit par
--     gwa_pricing_param_audit(), toutes deux SECURITY DEFINER propriété de postgres. pricing_param_audit n'est lue
--     que par le client service_role (/api/admin/pricing). Aucun appel nextval, currval, setval ou lastval dans le code.
--
-- Pourquoi :
--   * MAINTAIN (PG 17) autorise VACUUM, ANALYZE, CLUSTER, REINDEX, REFRESH MATERIALIZED VIEW et LOCK TABLE sur la
--     relation. Inutile pour un rôle client ; LOCK TABLE permettrait de bloquer une table.
--   * UPDATE sur une séquence autorise setval() : un rôle client pourrait remettre la séquence en arrière et
--     provoquer des collisions de clé primaire. SELECT autorise la lecture de l'état (last_value).
--   * USAGE suffit à nextval() (valeurs par défaut des INSERT) et currval(). USAGE est donc conservé.
--
-- Garde de version : MAINTAIN n'existe qu'à partir de PostgreSQL 17. Les instructions MAINTAIN sont exécutées
-- dynamiquement, seulement si server_version_num >= 170000.
--
-- Rollback exact : 096_revoke_maintain_sequences.rollback.sql (état prod relevé le 16/12/2026).
-- Vérification lecture seule : scripts/schema/tests/096_revoke_maintain_sequences_verify.sql
-- Simulation : scripts/schema/tests/096_revoke_maintain_sequences.pglite.mjs

BEGIN;

-- 1. MAINTAIN sur les tables et vues existantes de public (PG 17+ seulement).
DO $maintain$
BEGIN
  IF current_setting('server_version_num')::int >= 170000 THEN
    EXECUTE 'REVOKE MAINTAIN ON ALL TABLES IN SCHEMA public FROM PUBLIC, anon, authenticated';
    EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE MAINTAIN ON TABLES FROM PUBLIC, anon, authenticated';
  ELSE
    RAISE NOTICE '096: PostgreSQL < 17, pas de privilège MAINTAIN : étape ignorée';
  END IF;
END
$maintain$;

-- 2. Séquences existantes de public : SELECT et UPDATE retirés, USAGE conservé.
REVOKE SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, anon, authenticated;

-- 3. Futures séquences créées dans public par postgres.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE SELECT, UPDATE ON SEQUENCES FROM PUBLIC, anon, authenticated;

-- Garde-fou : la transaction échoue (donc rien n'est appliqué) si
--   * anon ou authenticated garde MAINTAIN sur une relation de public (PG 17+) ;
--   * anon ou authenticated garde SELECT ou UPDATE sur une séquence de public ;
--   * anon ou authenticated a perdu USAGE sur une séquence de public où il l'avait (nextval des INSERT) ;
--   * service_role a perdu MAINTAIN, ou SELECT/UPDATE/USAGE sur une séquence ;
--   * les privilèges par défaut de postgres dans public accordent encore ces droits.
DO $check$
DECLARE
  v_bad text;
  v_pg17 boolean := current_setting('server_version_num')::int >= 170000;
BEGIN
  IF v_pg17 THEN
    EXECUTE $q$
      SELECT string_agg(format('%s:%s', c.relname, x.rolname), ', ')
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      CROSS JOIN (VALUES ('anon'), ('authenticated')) x(rolname)
      WHERE n.nspname = 'public'
        AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
        AND has_table_privilege(x.rolname, c.oid, 'MAINTAIN')$q$ INTO v_bad;
    IF v_bad IS NOT NULL THEN
      RAISE EXCEPTION '096: MAINTAIN restant pour anon/authenticated : %', v_bad;
    END IF;

    EXECUTE $q$
      SELECT string_agg(c.relname, ', ')
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relkind IN ('r', 'p', 'm')
        AND NOT has_table_privilege('service_role', c.oid, 'MAINTAIN')$q$ INTO v_bad;
    IF v_bad IS NOT NULL THEN
      RAISE EXCEPTION '096: service_role n''a pas MAINTAIN sur : %', v_bad;
    END IF;

    IF EXISTS (
      SELECT 1 FROM pg_default_acl d
      JOIN pg_namespace n ON n.oid = d.defaclnamespace
      CROSS JOIN aclexplode(d.defaclacl) a
      WHERE d.defaclrole = 'postgres'::regrole AND n.nspname = 'public' AND d.defaclobjtype = 'r'
        AND a.privilege_type = 'MAINTAIN'
        AND (a.grantee = 0 OR pg_get_userbyid(a.grantee) IN ('anon', 'authenticated'))
    ) THEN
      RAISE EXCEPTION '096: privilège par défaut MAINTAIN restant pour anon/authenticated/PUBLIC';
    END IF;
  END IF;

  SELECT string_agg(format('%s:%s:%s', c.relname, x.rolname, x.priv), ', ')
    INTO v_bad
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  CROSS JOIN (SELECT rolname, priv FROM (VALUES ('anon'), ('authenticated')) a(rolname)
              CROSS JOIN (VALUES ('SELECT'), ('UPDATE')) b(priv)) x
  WHERE n.nspname = 'public' AND c.relkind = 'S'
    AND CASE WHEN c.relkind = 'S' THEN has_sequence_privilege(x.rolname, c.oid, x.priv) END;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION '096: droits de séquence restants : %', v_bad;
  END IF;

  SELECT string_agg(c.relname, ', ')
    INTO v_bad
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind = 'S'
    AND CASE WHEN c.relkind = 'S' THEN NOT (has_sequence_privilege('service_role', c.oid, 'USAGE')
             AND has_sequence_privilege('service_role', c.oid, 'SELECT')
             AND has_sequence_privilege('service_role', c.oid, 'UPDATE')) END;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION '096: service_role a perdu un droit sur la séquence : %', v_bad;
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_default_acl d
    JOIN pg_namespace n ON n.oid = d.defaclnamespace
    CROSS JOIN aclexplode(d.defaclacl) a
    WHERE d.defaclrole = 'postgres'::regrole AND n.nspname = 'public' AND d.defaclobjtype = 'S'
      AND a.privilege_type IN ('SELECT', 'UPDATE')
      AND (a.grantee = 0 OR pg_get_userbyid(a.grantee) IN ('anon', 'authenticated'))
  ) THEN
    RAISE EXCEPTION '096: privilège par défaut SELECT/UPDATE restant sur les séquences';
  END IF;
END
$check$;

-- Contrôle informatif : USAGE conservé sur les séquences de public (non bloquant : une séquence pouvait ne pas l'avoir).
DO $usage$
DECLARE v_no_usage text;
BEGIN
  SELECT string_agg(format('%s:%s', c.relname, x.rolname), ', ')
    INTO v_no_usage
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  CROSS JOIN (VALUES ('anon'), ('authenticated')) x(rolname)
  WHERE n.nspname = 'public' AND c.relkind = 'S'
    AND CASE WHEN c.relkind = 'S' THEN NOT has_sequence_privilege(x.rolname, c.oid, 'USAGE') END;
  IF v_no_usage IS NOT NULL THEN
    RAISE NOTICE '096: USAGE absent (déjà avant 096 ?) : %', v_no_usage;
  END IF;
END
$usage$;

COMMIT;

-- Post-contrôles (lecture seule) : scripts/schema/tests/096_revoke_maintain_sequences_verify.sql.
