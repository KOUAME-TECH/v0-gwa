-- 092 — OPTIONNELLE, HORS fenêtre 090/091 : au plus une écriture pay-in normale (GATEWAY_GENIUSPAY → ESCROW_GWA) par commande.
-- Défense en profondeur contre le double règlement, en plus du verrou FOR UPDATE de la RPC 091.
-- Prod (lecture seule, 09/12/2026) : 0 écriture pay-in, 0 doublon. Échoue (rien n'est appliqué) si un doublon existe.
-- Numéro : 092 libre sur main (086f1d3). Collisions locales non publiées : wt-jalon 092_stories, wt-directive-0312 092_profile_soft_delete.
BEGIN;
DO $gwa092_dups$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.financial_ledger
    WHERE account_debit = 'GATEWAY_GENIUSPAY' AND account_credit = 'ESCROW_GWA' AND entry_type = 'normal'
      AND transaction_id IS NOT NULL
    GROUP BY transaction_id HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION '092: duplicate pay-in ledger entries exist; manual review required';
  END IF;
END
$gwa092_dups$;
CREATE UNIQUE INDEX IF NOT EXISTS financial_ledger_payin_order_uidx
  ON public.financial_ledger (transaction_id)
  WHERE account_debit = 'GATEWAY_GENIUSPAY' AND account_credit = 'ESCROW_GWA' AND entry_type = 'normal';
COMMIT;
