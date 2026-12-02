-- 090 ROLLBACK — restaure exactement les grants prod relevés le 02/12/2026 (avant 090) pour anon et authenticated.
--   admin_roles        : + INSERT, UPDATE, DELETE, TRUNCATE
--   audit_logs         : + TRUNCATE                      (INSERT/UPDATE/DELETE n'étaient pas accordés)
--   factoring_requests : + UPDATE, DELETE, TRUNCATE      (INSERT n'était pas accordé)
-- PUBLIC n'avait aucun droit : rien n'est rendu à PUBLIC. SELECT/REFERENCES/TRIGGER/MAINTAIN n'ont pas été touchés par 090.
-- Idempotent. Rétablit un état moins sûr : à n'utiliser que si une écriture légitime par un client authenticated est découverte.

BEGIN;

GRANT INSERT, UPDATE, DELETE, TRUNCATE ON TABLE public.admin_roles        TO anon, authenticated;
GRANT TRUNCATE                         ON TABLE public.audit_logs         TO anon, authenticated;
GRANT UPDATE, DELETE, TRUNCATE         ON TABLE public.factoring_requests TO anon, authenticated;

COMMIT;
