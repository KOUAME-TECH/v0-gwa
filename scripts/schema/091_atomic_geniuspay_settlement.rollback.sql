-- Roll back 091 only after stopping application code that calls this RPC.
BEGIN;
DROP FUNCTION IF EXISTS public.gwa_settle_geniuspay_payment(uuid, text);
COMMIT;
