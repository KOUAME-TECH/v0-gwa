-- 100 — D4 (#105) : double validation (quatre yeux) des modifications de grille tarifaire et des versements.
-- Prérequis : 099 (change_requests). ADDITIVE, derrière deux drapeaux ÉTEINTS par défaut :
--   four_eyes_pricing : PATCH /api/admin/pricing crée une demande au lieu d'appliquer ;
--   four_eyes_payouts : le passage à « payé » d'un versement exige l'approbation d'une 2e personne.
-- Drapeaux éteints = comportement actuel inchangé (la grille s'applique directement, le contrôle
-- processing_by ≠ acteur du « payé » de admin_update_manual_payout reste le seul garde-fou).
-- NE MODIFIE PAS le wallet : withdrawal_requests est seulement LU ; les RPC 065/079, lib/wallet et 082
-- ne sont pas touchés. La demande approuvée est exécutée par la route via admin_update_manual_payout
-- (inchangée), avec l'approbateur comme acteur : la RPC continue d'exiger acteur ≠ processing_by.
-- NON APPLIQUÉE EN PROD : go écrit de Yao requis.

BEGIN;

INSERT INTO public.feature_flags (name, is_active_public, is_active_beta, description)
SELECT v.name, false, false, v.description
  FROM (VALUES
    ('four_eyes_pricing', '100 (D4) : double validation des modifications de grille tarifaire et de plans. Éteint = application directe (actuel).'),
    ('four_eyes_payouts', '100 (D4) : double validation du passage à payé des versements. Éteint = flux actuel (processing_by ≠ payé).')
  ) AS v(name, description)
 WHERE NOT EXISTS (SELECT 1 FROM public.feature_flags f WHERE f.name = v.name);

ALTER TABLE public.change_requests DROP CONSTRAINT change_requests_kind_check;
ALTER TABLE public.change_requests ADD CONSTRAINT change_requests_kind_check
  CHECK (kind IN ('config_parameter_value', 'feature_flag_rule', 'pricing_plan_update', 'pricing_settings_update', 'payout_mark_paid'));

-- Garde-fous propres aux versements (lecture seule de withdrawal_requests).
CREATE FUNCTION public.gwa_change_requests_payout_guard()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  v_status text;
  v_processing_by uuid;
BEGIN
  IF NEW.kind <> 'payout_mark_paid' THEN RETURN NEW; END IF;
  SELECT wr.status, wr.processing_by INTO v_status, v_processing_by
    FROM public.withdrawal_requests wr WHERE wr.id::text = NEW.target_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'payout: demande introuvable' USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF v_status <> 'processing' THEN
      RAISE EXCEPTION 'payout: transition (seul un versement en cours peut être proposé au paiement)' USING ERRCODE = 'check_violation';
    END IF;
    IF NOT public.gwa_is_change_approver(NEW.requested_by) THEN
      RAISE EXCEPTION 'four_eyes: rôle finance requis (super_admin ou finance_admin)' USING ERRCODE = 'insufficient_privilege';
    END IF;
  ELSIF OLD.status = 'pending' AND NEW.status = 'approved' THEN
    IF v_status <> 'processing' THEN
      RAISE EXCEPTION 'payout: transition (versement plus en cours)' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.decided_by IS NOT DISTINCT FROM v_processing_by THEN
      RAISE EXCEPTION 'four_eyes: l''approbateur doit être différent de la personne qui a pris en charge le versement' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER trg_change_requests_payout_guard BEFORE INSERT OR UPDATE ON public.change_requests
  FOR EACH ROW EXECUTE FUNCTION public.gwa_change_requests_payout_guard();

-- Grille et plans : initiateur et approbateur doivent être super_admin ou finance_admin.
CREATE FUNCTION public.gwa_change_requests_pricing_guard()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.kind NOT IN ('pricing_plan_update', 'pricing_settings_update') THEN RETURN NEW; END IF;
  IF TG_OP = 'INSERT' AND NOT public.gwa_is_change_approver(NEW.requested_by) THEN
    RAISE EXCEPTION 'four_eyes: rôle finance requis (super_admin ou finance_admin)' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER trg_change_requests_pricing_guard BEFORE INSERT ON public.change_requests
  FOR EACH ROW EXECUTE FUNCTION public.gwa_change_requests_pricing_guard();

REVOKE ALL ON FUNCTION public.gwa_change_requests_payout_guard() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.gwa_change_requests_pricing_guard() FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
