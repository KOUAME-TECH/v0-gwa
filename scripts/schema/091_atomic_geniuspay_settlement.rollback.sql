-- 091 ROLLBACK — idempotent. Uniquement APRÈS repli applicatif sur ac9a091 (code qui n'appelle pas la RPC) :
-- sinon le code de main répond 503 SETTLEMENT_PENDING à chaque règlement. Si 092 est appliquée, la retirer avant ou après : indépendante.
BEGIN;
DROP FUNCTION IF EXISTS public.gwa_settle_geniuspay_payment(uuid, text);
COMMIT;
