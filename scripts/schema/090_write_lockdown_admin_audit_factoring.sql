-- 090 — Défense en profondeur : retrait des droits d'écriture (INSERT/UPDATE/DELETE) et TRUNCATE
--        sur public.admin_roles, public.audit_logs et public.factoring_requests pour PUBLIC, anon et authenticated.
-- NON APPLIQUÉE. Indépendante de 089 (aucune dépendance d'ordre : 089 ne touche pas ces trois tables) ; applicable avant ou après 089.
-- Prérequis : #79 déployée (plus de route d'auto-promotion ; l'écriture admin_roles passe uniquement par /api/admin/users/[id], client service_role).
--
-- Constat prod (lecture seule, 02/12/2026, projet frorfexbcyfbydkiwxqv, PostgreSQL 17.6) :
--   * admin_roles       : anon et authenticated ont arwdDxtm (SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN) ;
--                         RLS actif non forcé ; seule policy = SELECT own (authenticated) ; aucune policy d'écriture.
--   * audit_logs        : anon et authenticated ont rDxtm (SELECT, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN) ; RLS actif ; seule policy = SELECT admins.
--   * factoring_requests: anon et authenticated ont rwdDxtm (SELECT, UPDATE, DELETE, TRUNCATE, …), pas INSERT ; RLS actif ;
--                         policies SELECT own + INSERT own (morte : INSERT non accordé) ; trigger trg_protect_factoring_insert (service_role seul).
--   * Aucun droit pour PUBLIC ni au niveau colonne. TRUNCATE n'est PAS soumis à la RLS : seul le privilège le protège.
--   * Écritures légitimes : toutes via le client service_role (createAdminClient / gate.admin), qui a BYPASSRLS et garde tous ses droits.
--     Fonctions qui écrivent : promote_to_admin(text,text) (SECURITY DEFINER, propriétaire postgres, EXECUTE service_role seul).
--     Un seul trigger applicatif : trg_protect_factoring_insert (BEFORE INSERT, service_role seul) ; aucun cron, aucune vue sur ces tables.
-- Ce qui est conservé : SELECT (policies RLS own / admins), REFERENCES, TRIGGER et MAINTAIN (hors périmètre ; voir description de la PR).
-- Les propriétaires (postgres) et service_role ne sont pas touchés ; les contraintes FK (actions référentielles) s'exécutent en propriétaire.
-- Rollback : 090_write_lockdown_admin_audit_factoring.rollback.sql (restaure exactement les grants prod du 02/12/2026).

BEGIN;

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE public.admin_roles        FROM PUBLIC, anon, authenticated;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE public.audit_logs         FROM PUBLIC, anon, authenticated;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE public.factoring_requests FROM PUBLIC, anon, authenticated;

-- Garde-fou : la transaction échoue (donc rien n'est appliqué) si un droit d'écriture subsiste (table ou colonne)
-- pour anon/authenticated, ou si service_role a perdu un droit d'écriture, ou si SELECT a disparu pour authenticated.
DO $check$
DECLARE
  t text;
  r text;
  p text;
  has_priv boolean;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.admin_roles','public.audit_logs','public.factoring_requests'] LOOP
    FOREACH r IN ARRAY ARRAY['anon','authenticated'] LOOP
      FOREACH p IN ARRAY ARRAY['INSERT','UPDATE','DELETE','TRUNCATE'] LOOP
        has_priv := CASE WHEN p IN ('INSERT','UPDATE') THEN has_any_column_privilege(r, t::regclass, p) ELSE has_table_privilege(r, t::regclass, p) END;
        IF has_priv THEN
          RAISE EXCEPTION '090: % a encore % sur %', r, p, t;
        END IF;
      END LOOP;
    END LOOP;
    FOREACH p IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE'] LOOP
      IF NOT has_table_privilege('service_role', t::regclass, p) THEN
        RAISE EXCEPTION '090: service_role a perdu % sur %', p, t;
      END IF;
    END LOOP;
    IF NOT has_table_privilege('authenticated', t::regclass, 'SELECT') THEN
      RAISE EXCEPTION '090: authenticated a perdu SELECT sur % (la RLS en dépend)', t;
    END IF;
  END LOOP;
END
$check$;

COMMIT;

-- Post-contrôles (lecture seule) : scripts/schema/tests/090_write_lockdown_verify.sql (attendu AVANT / APRÈS indiqué dans le fichier).
