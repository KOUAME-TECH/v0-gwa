-- Rollback 100 — D4 (#105). À appliquer AVANT le rollback 099.
-- Si des demandes de grille ou de versement existent, la contrainte élargie est conservée (NOTICE) :
-- les demandes restent lisibles dans change_requests et change_request_events (journal chaîné).
-- Rejouable.

BEGIN;

DROP TRIGGER IF EXISTS trg_change_requests_payout_guard ON public.change_requests;
DROP TRIGGER IF EXISTS trg_change_requests_pricing_guard ON public.change_requests;
DROP FUNCTION IF EXISTS public.gwa_change_requests_payout_guard();
DROP FUNCTION IF EXISTS public.gwa_change_requests_pricing_guard();

DO $$
BEGIN
  IF to_regclass('public.change_requests') IS NULL THEN
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM public.change_requests WHERE kind IN ('pricing_plan_update', 'pricing_settings_update', 'payout_mark_paid')) THEN
    RAISE NOTICE 'rollback 100 : demandes D4 présentes, contrainte change_requests_kind_check élargie conservée';
  ELSE
    ALTER TABLE public.change_requests DROP CONSTRAINT IF EXISTS change_requests_kind_check;
    ALTER TABLE public.change_requests ADD CONSTRAINT change_requests_kind_check
      CHECK (kind IN ('config_parameter_value', 'feature_flag_rule'));
  END IF;
END $$;

DELETE FROM public.feature_flags WHERE name IN ('four_eyes_pricing', 'four_eyes_payouts');

COMMIT;
