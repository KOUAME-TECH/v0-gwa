-- 110 — Back-office lot B + D2 (#106 à #110).
--   * admin_roles.mfa_grace_until (timestamptz, NULL) : fin de la grâce MFA de 30 jours d'un admin sans facteur,
--     posée par le serveur (service role) au premier passage quand le drapeau admin_mfa_required est allumé ;
--   * 6 drapeaux créés ÉTEINTS ; une réapplication ne les modifie jamais (ON CONFLICT DO NOTHING).
-- Additive, idempotente. Aucune donnée existante modifiée. Ne touche ni au wallet ni à 082.
-- Ordre d'activation : 110 appliquée AVANT d'allumer admin_mfa_required (sinon échec fermé : admins bloqués).
-- NON APPLIQUÉE : application en prod = go écrit de Yao.
BEGIN;

DO $pre$
BEGIN
  IF to_regclass('public.feature_flags') IS NULL OR to_regclass('public.admin_roles') IS NULL THEN
    RAISE EXCEPTION '110 : public.feature_flags et public.admin_roles doivent exister';
  END IF;
END
$pre$;

ALTER TABLE public.admin_roles ADD COLUMN IF NOT EXISTS mfa_grace_until timestamptz;
COMMENT ON COLUMN public.admin_roles.mfa_grace_until IS
  'B1 (#106) : fin de la grâce MFA (30 jours) d''un admin sans facteur TOTP. Posée par le serveur, NULL tant que le drapeau admin_mfa_required est éteint.';

INSERT INTO public.feature_flags (name, is_active_public, is_active_beta, description)
VALUES
  ('admin_mfa_required', false, false, 'B1 (#106) MFA TOTP admin, 30 jours de grâce. super_admin uniquement. Appliquer 110 avant d''allumer.'),
  ('admin_pii_masking', false, false, 'B2 (#107) masquage e-mail/téléphone dans le back-office + journal PII_VIEWED.'),
  ('admin_sla', false, false, 'B3 (#108) âge et seuils SLA des files + sondes réelles du tableau de bord.'),
  ('admin_nav_v2', false, false, 'B4 (#109) menu admin en 6 groupes + palette Cmd/Ctrl+K.'),
  ('admin_order_transitions', false, false, 'B4 (#109) matrice serveur des transitions de commande admin (409 hors matrice).'),
  ('scg_recalc', false, false, 'D2 (#110) recalcul SCG en masse, super_admin, dry-run par défaut. Aucune exécution prod sans go de Yao.')
ON CONFLICT (name) DO NOTHING;

COMMIT;
