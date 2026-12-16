-- 095 — Retrait global de TRUNCATE, REFERENCES et TRIGGER sur le schéma public pour anon et authenticated,
--        et des privilèges par défaut qui les accordent aux futures tables créées par postgres.
-- NON APPLIQUÉE. Application en prod : GO ÉCRIT DE YAO REQUIS. Rien n'a été appliqué.
-- Indépendante de 082, 090, 093, 093b et 094 (ne touche ni données, ni policies, ni fonctions, ni triggers).
--
-- Constat prod (lecture seule, 16/12/2026, projet frorfexbcyfbydkiwxqv, PostgreSQL 17.6, catalogue pg_class.relacl,
-- information_schema.role_table_grants et pg_default_acl) :
--   * 74 relations dans public (72 tables + 2 vues), toutes propriété de postgres.
--   * TRUNCATE accordé à anon et/ou authenticated sur 59 relations : 58 tables + la vue profiles_self_pii.
--       - anon ET authenticated : 57 (56 tables + profiles_self_pii) ;
--       - authenticated seulement : message_hidden, message_reactions.
--   * REFERENCES et TRIGGER accordés à anon et/ou authenticated sur 62 relations : les 59 ci-dessus
--       + admin_roles, audit_logs, factoring_requests (TRUNCATE déjà retiré par 090, REFERENCES/TRIGGER conservés).
--   * Aucun droit accordé à PUBLIC, aucun WITH GRANT OPTION, tous les droits donnés par postgres.
--   * Privilèges par défaut (pg_default_acl, type « r » = tables) dans public :
--       - FOR ROLE postgres       : anon=arwdDxtm, authenticated=arwdDxtm  → toute nouvelle table reçoit TRUNCATE (D),
--                                   REFERENCES (x), TRIGGER (t) ;
--       - FOR ROLE supabase_admin : anon=arwdDxtm, authenticated=arwdDxtm  → idem, mais postgres n'est PAS membre de
--                                   supabase_admin : cette migration ne peut pas les modifier (voir « Limites »).
--   * Aucun trigger TRUNCATE (niveau instruction) dans public ; aucune fonction public ne contient TRUNCATE.
--   * Autres schémas exposés (storage, realtime, graphql_public) : anon et authenticated n'y ont ni TRUNCATE,
--     ni REFERENCES, ni TRIGGER. Rien à faire hors public.
--
-- Pourquoi :
--   * TRUNCATE n'est PAS soumis à la RLS et ne déclenche PAS les triggers ligne par ligne : un TRUNCATE vide la table
--     entière sans trace (ex. platform_settings → la clé zero_loss_guard disparaît, équivalent au drapeau éteint).
--   * PostgREST n'expose pas TRUNCATE, mais une fonction SECURITY INVOKER exécutant du SQL dynamique, ou une injection
--     SQL, suffirait à l'atteindre.
--   * REFERENCES : permettrait à un rôle client de créer une clé étrangère vers la table (impose des verrous et
--     des contrôles sur DELETE/UPDATE de la table référencée). Inutile pour l'app.
--   * TRIGGER : permettrait à un rôle client de poser un trigger sur la table. Inutile pour l'app.
--   * Aucun usage légitime de TRUNCATE, REFERENCES ou TRIGGER par anon/authenticated dans le code (recherche
--     « truncate » dans app/, lib/, components/, hooks/, supabase/ : uniquement la classe CSS « truncate »).
--
-- Ce qui est conservé : SELECT, INSERT, UPDATE, DELETE, MAINTAIN (hors périmètre), tous les droits de service_role
-- et du propriétaire postgres, toutes les policies RLS. MAINTAIN (PostgreSQL 17 : VACUUM/ANALYZE/LOCK) reste accordé
-- à anon/authenticated sur 64 relations : signalé, non traité ici.
--
-- Limites :
--   * Les privilèges par défaut de supabase_admin dans public restent inchangés (rôle non accessible à postgres).
--     Une table créée dans public PAR supabase_admin recevrait encore TRUNCATE/REFERENCES/TRIGGER. En pratique les
--     migrations passent par postgres (SQL editor, MCP) ; à contrôler avec le verify après toute création de table.
--   * Les séquences public (digest_runs_id_seq, pricing_param_audit_id_seq) accordent rwU à anon/authenticated : hors périmètre.
--
-- Rollback exact : 095_revoke_truncate_defaults.rollback.sql (état prod relevé le 16/12/2026).
-- Vérification lecture seule : scripts/schema/tests/095_revoke_truncate_defaults_verify.sql
-- Simulation : scripts/schema/tests/095_revoke_truncate_defaults.pglite.mjs

BEGIN;

-- 1. Tables et vues existantes du schéma public.
REVOKE TRUNCATE, REFERENCES, TRIGGER ON ALL TABLES IN SCHEMA public FROM PUBLIC, anon, authenticated;

-- 2. Futures tables créées dans public par postgres.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE TRUNCATE, REFERENCES, TRIGGER ON TABLES FROM PUBLIC, anon, authenticated;

-- Garde-fou : la transaction échoue (donc rien n'est appliqué) si
--   * anon ou authenticated garde TRUNCATE, REFERENCES ou TRIGGER sur une relation de public ;
--   * service_role a perdu TRUNCATE sur une table où il l'avait ;
--   * les privilèges par défaut de postgres dans public accordent encore l'un de ces droits.
DO $check$
DECLARE
  r record;
  v_bad text;
BEGIN
  SELECT string_agg(format('%s:%s:%s', c.relname, x.rolname, x.priv), ', ')
    INTO v_bad
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  CROSS JOIN (SELECT rolname, priv FROM (VALUES ('anon'), ('authenticated')) a(rolname)
              CROSS JOIN (VALUES ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) b(priv)) x
  WHERE n.nspname = 'public'
    AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
    AND has_table_privilege(x.rolname, c.oid, x.priv);
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION '095: droits restants pour anon/authenticated : %', v_bad;
  END IF;

  SELECT string_agg(c.relname, ', ')
    INTO v_bad
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relkind IN ('r', 'p')
    AND NOT has_table_privilege('service_role', c.oid, 'TRUNCATE');
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION '095: service_role n''a pas TRUNCATE sur : %', v_bad;
  END IF;

  FOR r IN
    SELECT pg_get_userbyid(a.grantee) AS grantee, a.privilege_type
    FROM pg_default_acl d
    JOIN pg_namespace n ON n.oid = d.defaclnamespace
    CROSS JOIN aclexplode(d.defaclacl) a
    WHERE d.defaclrole = 'postgres'::regrole
      AND n.nspname = 'public'
      AND d.defaclobjtype = 'r'
      AND a.privilege_type IN ('TRUNCATE', 'REFERENCES', 'TRIGGER')
      AND (a.grantee = 0 OR pg_get_userbyid(a.grantee) IN ('anon', 'authenticated'))
  LOOP
    RAISE EXCEPTION '095: privilège par défaut restant : % pour %', r.privilege_type, r.grantee;
  END LOOP;
END
$check$;

COMMIT;

-- Post-contrôles (lecture seule) : scripts/schema/tests/095_revoke_truncate_defaults_verify.sql.
