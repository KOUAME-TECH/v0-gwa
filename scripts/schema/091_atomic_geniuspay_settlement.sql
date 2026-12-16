-- 091 — Atomic, idempotent GeniusPay settlement and repair of partial legacy state.
-- Manual migration only. Verify the production schema and take a restorable backup first.

BEGIN;

DO $gwa091_guard$
BEGIN
  IF to_regclass('public.orders') IS NULL
     OR to_regclass('public.escrow_transactions') IS NULL
     OR to_regclass('public.financial_ledger') IS NULL
     OR to_regclass('public.order_audit_log') IS NULL THEN
    RAISE EXCEPTION '091: required order, escrow, ledger, or audit table is missing';
  END IF;
  IF to_regprocedure('public.gwa_record_ledger_entry(uuid,text,text,integer,text)') IS NULL THEN
    RAISE EXCEPTION '091: migration 077 is required (gwa_record_ledger_entry)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'orders' AND column_name = 'payment_reference'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'orders' AND column_name = 'payment_method'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'orders' AND column_name = 'currency'
  ) THEN
    RAISE EXCEPTION '091: required GeniusPay order columns are missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'escrow_transactions' AND column_name = 'tranche_numero'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'financial_ledger' AND column_name = 'account_debit'
  ) THEN
    RAISE EXCEPTION '091: required escrow or ledger columns are missing';
  END IF;
END
$gwa091_guard$;

CREATE OR REPLACE FUNCTION public.gwa_settle_geniuspay_payment(
  p_order_id uuid,
  p_reference text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_escrow public.escrow_transactions%ROWTYPE;
  v_amount bigint;
  v_ledger_count bigint;
  v_ledger_amount numeric;
  v_ledger_currency text;
  v_ledger_inserted boolean := false;
  v_escrow_repaired boolean := false;
  v_rows integer;
  v_paid_status text;
  v_paid_escrow text;
BEGIN
  IF p_order_id IS NULL OR NULLIF(BTRIM(p_reference), '') IS NULL THEN
    RAISE EXCEPTION 'invalid settlement request';
  END IF;
  -- Garde QA (09/12) : claim legacy vide ignoré, absence de JWT → '' → refus. Un trigger prod (COALESCE sans NULLIF)
  -- qui neutraliserait l'écriture est rattrapé par la garde de persistance plus bas (transaction annulée).
  IF COALESCE(NULLIF(current_setting('request.jwt.claim.role', true), ''), auth.role(), '') <> 'service_role' THEN
    RAISE EXCEPTION 'service role required';
  END IF;

  SELECT * INTO v_order
  FROM public.orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'order not found';
  END IF;
  IF v_order.payment_method IS DISTINCT FROM 'geniuspay'
     OR v_order.payment_reference IS DISTINCT FROM BTRIM(p_reference) THEN
    RAISE EXCEPTION 'payment reference mismatch';
  END IF;
  IF v_order.payment_status NOT IN ('pending', 'processing', 'failed', 'paid') THEN
    RAISE EXCEPTION 'invalid payment state';
  END IF;
  IF v_order.currency IS DISTINCT FROM 'XOF' THEN
    RAISE EXCEPTION 'unsupported payment currency';
  END IF;

  v_amount := ROUND(v_order.total_amount)::bigint;
  IF v_amount <= 0 OR v_amount > 2147483647 THEN
    RAISE EXCEPTION 'invalid order amount';
  END IF;

  SELECT * INTO v_escrow
  FROM public.escrow_transactions
  WHERE order_id = p_order_id
    AND tranche_numero = 1
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'escrow transaction missing';
  END IF;
  IF v_escrow.status NOT IN ('pending', 'held', 'released') THEN
    RAISE EXCEPTION 'escrow state requires manual review';
  END IF;
  IF v_order.payment_status <> 'paid' AND v_escrow.status = 'released' THEN
    RAISE EXCEPTION 'unpaid order cannot have released escrow';
  END IF;

  SELECT COUNT(*), COALESCE(SUM(amount), 0), MIN(currency)
  INTO v_ledger_count, v_ledger_amount, v_ledger_currency
  FROM public.financial_ledger
  WHERE transaction_id = p_order_id
    AND account_debit = 'GATEWAY_GENIUSPAY'
    AND account_credit = 'ESCROW_GWA';

  IF v_ledger_count = 0 THEN
    PERFORM public.gwa_record_ledger_entry(
      p_order_id, 'GATEWAY_GENIUSPAY', 'ESCROW_GWA', v_amount::integer, 'XOF'
    );
    v_ledger_inserted := true;
  ELSIF v_ledger_count <> 1
     OR v_ledger_amount <> v_amount
     OR v_ledger_currency IS DISTINCT FROM 'XOF' THEN
    RAISE EXCEPTION 'existing pay-in ledger entry does not match';
  END IF;

  IF v_escrow.status = 'pending' THEN
    UPDATE public.escrow_transactions
    SET status = 'held',
        paid_at = COALESCE(paid_at, NOW()),
        payment_reference = COALESCE(payment_reference, BTRIM(p_reference))
    WHERE id = v_escrow.id
      AND status = 'pending';
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 1 THEN
      RAISE EXCEPTION 'escrow state changed during settlement';
    END IF;
    v_escrow_repaired := true;
  END IF;

  IF v_order.payment_status <> 'paid' THEN
    UPDATE public.orders
    SET payment_status = 'paid',
        escrow_status = 'held',
        status = CASE
          WHEN fulfillment_mode = 'preorder' THEN 'paid_preorder'
          ELSE 'confirmed'
        END,
        updated_at = NOW()
    WHERE id = p_order_id
    RETURNING payment_status, escrow_status INTO v_paid_status, v_paid_escrow;
    -- Défense en profondeur : un trigger qui neutraliserait l'écriture annule toute la transaction.
    IF v_paid_status IS DISTINCT FROM 'paid' OR v_paid_escrow IS DISTINCT FROM 'held' THEN
      RAISE EXCEPTION 'order payment state was not persisted';
    END IF;
  ELSIF v_order.escrow_status = 'pending' THEN
    UPDATE public.orders
    SET escrow_status = 'held',
        updated_at = NOW()
    WHERE id = p_order_id;
  END IF;

  IF v_order.payment_status <> 'paid' OR v_ledger_inserted OR v_escrow_repaired THEN
    INSERT INTO public.order_audit_log (
      order_id, performed_by, action, new_value, notes
    )
    VALUES (
      p_order_id,
      NULL,
      CASE WHEN v_order.payment_status = 'paid'
        THEN 'geniuspay_payment_reconciled'
        ELSE 'geniuspay_payment_settled'
      END,
      CASE WHEN v_escrow.status = 'pending' THEN 'held' ELSE v_escrow.status END,
      'GeniusPay reference=' || BTRIM(p_reference)
    );
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'already_paid', v_order.payment_status = 'paid',
    'repaired', v_ledger_inserted OR v_escrow_repaired
  );
END;
$$;

REVOKE ALL ON FUNCTION public.gwa_settle_geniuspay_payment(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.gwa_settle_geniuspay_payment(uuid, text) TO service_role;

COMMENT ON FUNCTION public.gwa_settle_geniuspay_payment(uuid, text) IS
  '091: atomically persist verified GeniusPay payment, escrow and pay-in ledger; safely repairs missing secondary state on replay.';

COMMIT;
