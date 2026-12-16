-- Lot 090 + 091 — vérification unique en LECTURE SEULE (catalogues + un comptage agrégé, aucune donnée applicative lue en clair).
-- Comparer « valeur » à la colonne de la phase : avant / apres / apres_rollback. ok_* = valeur conforme.
WITH t(t) AS (VALUES ('admin_roles'), ('audit_logs'), ('factoring_requests')),
r(r) AS (VALUES ('anon'), ('authenticated')),
fn AS (
  SELECT p.oid, p.prosecdef, array_to_string(p.proconfig, ';') AS cfg, p.proacl
  FROM pg_proc p WHERE p.oid = to_regprocedure('public.gwa_settle_geniuspay_payment(uuid,text)')
),
checks(ordre, check_name, valeur, avant, apres, apres_rollback) AS (
  SELECT 1, '090 écritures ouvertes anon/authenticated (§2)',
    (SELECT count(*) FROM t CROSS JOIN r CROSS JOIN (VALUES ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE')) p(p)
      WHERE CASE WHEN p.p IN ('INSERT','UPDATE') THEN has_any_column_privilege(r.r, ('public.'||t.t)::regclass, p.p)
                 ELSE has_table_privilege(r.r, ('public.'||t.t)::regclass, p.p) END)::text, '16', '0', '16'
  UNION ALL SELECT 2, '090 droits service_role conservés (§3)',
    (SELECT count(*) FROM t CROSS JOIN (VALUES ('SELECT'),('INSERT'),('UPDATE'),('DELETE'),('TRUNCATE')) p(p)
      WHERE has_table_privilege('service_role', ('public.'||t.t)::regclass, p.p))::text, '15', '15', '15'
  UNION ALL SELECT 3, '090 couples (table, rôle) exactement rxtm',
    (SELECT count(*) FROM (
      SELECT c.relname, a.grantee, string_agg(a.privilege_type, ',' ORDER BY a.privilege_type) privs
      FROM pg_class c, LATERAL aclexplode(c.relacl) a
      WHERE c.oid IN (SELECT ('public.'||t)::regclass FROM t) AND a.grantee IN ('anon'::regrole, 'authenticated'::regrole)
      GROUP BY 1, 2) x WHERE privs = 'MAINTAIN,REFERENCES,SELECT,TRIGGER')::text, '0', '6', '0'
  UNION ALL SELECT 4, '090 droits PUBLIC sur les 3 tables',
    (SELECT count(*) FROM pg_class c, LATERAL aclexplode(c.relacl) a
      WHERE c.oid IN (SELECT ('public.'||t)::regclass FROM t) AND a.grantee = 0)::text, '0', '0', '0'
  UNION ALL SELECT 5, '091 RPC gwa_settle_geniuspay_payment existe',
    (SELECT count(*) FROM fn)::text, '0', '1', '0'
  UNION ALL SELECT 6, '091 RPC SECURITY DEFINER / INVOKER',
    COALESCE((SELECT CASE WHEN prosecdef THEN 'definer' ELSE 'invoker' END FROM fn), 'absent'), 'absent', 'definer', 'absent'
  UNION ALL SELECT 7, '091 RPC search_path',
    COALESCE((SELECT cfg FROM fn), 'absent'), 'absent', 'search_path=public, pg_temp', 'absent'
  UNION ALL SELECT 8, '091 RPC EXECUTE accordé à',
    COALESCE((SELECT concat_ws(',',
        CASE WHEN f.proacl IS NULL OR EXISTS (SELECT 1 FROM aclexplode(f.proacl) a WHERE a.grantee = 0) THEN 'PUBLIC' END,
        CASE WHEN has_function_privilege('anon', f.oid, 'EXECUTE') THEN 'anon' END,
        CASE WHEN has_function_privilege('authenticated', f.oid, 'EXECUTE') THEN 'authenticated' END,
        CASE WHEN has_function_privilege('service_role', f.oid, 'EXECUTE') THEN 'service_role' END) FROM fn f), 'absent'),
    'absent', 'service_role', 'absent'
  UNION ALL SELECT 9, '092 (optionnelle, hors fenêtre) index pay-in — 1 si 092 appliquée',
    (SELECT count(*) FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'financial_ledger_payin_order_uidx')::text, '0', '0', '0'
  UNION ALL SELECT 10, '091 commandes avec plusieurs écritures pay-in normales',
    (SELECT count(*) FROM (SELECT transaction_id FROM public.financial_ledger
      WHERE account_debit = 'GATEWAY_GENIUSPAY' AND account_credit = 'ESCROW_GWA' AND entry_type = 'normal'
      GROUP BY 1 HAVING count(*) > 1) d)::text, '0', '0', '0'
  UNION ALL SELECT 11, '091 prérequis gwa_record_ledger_entry (077) présent',
    (SELECT count(*) FROM pg_proc WHERE oid = to_regprocedure('public.gwa_record_ledger_entry(uuid,text,text,integer,text)'))::text, '1', '1', '1'
  UNION ALL SELECT 12, 'trigger protect_escrow_insert présent (séquestre service_role seul)',
    (SELECT count(*) FROM pg_trigger WHERE tgrelid = 'public.escrow_transactions'::regclass AND tgname = 'trg_protect_escrow_insert')::text, '1', '1', '1'
)
SELECT ordre, check_name, valeur, avant, apres, apres_rollback,
       valeur = avant AS ok_avant, valeur = apres AS ok_apres, valeur = apres_rollback AS ok_apres_rollback
FROM checks ORDER BY ordre;
