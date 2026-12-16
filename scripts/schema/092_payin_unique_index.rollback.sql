-- 092 ROLLBACK — idempotent, sans effet sur les données.
BEGIN;
DROP INDEX IF EXISTS public.financial_ledger_payin_order_uidx;
COMMIT;
