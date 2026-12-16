-- 110 ROLLBACK — retire les 6 drapeaux créés par 110 et la colonne admin_roles.mfa_grace_until.
-- Les dates de grâce MFA éventuellement posées sont perdues (aucune autre donnée). Idempotent.
BEGIN;

DELETE FROM public.feature_flags
WHERE name IN ('admin_mfa_required', 'admin_pii_masking', 'admin_sla', 'admin_nav_v2', 'admin_order_transitions', 'scg_recalc');

ALTER TABLE public.admin_roles DROP COLUMN IF EXISTS mfa_grace_until;

COMMIT;
