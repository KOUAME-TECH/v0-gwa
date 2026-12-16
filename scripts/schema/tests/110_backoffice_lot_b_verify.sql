-- 110 : vérification LECTURE SEULE (SELECT uniquement). Après application, chaque ligne doit afficher ok = true.
SELECT 'admin_roles.mfa_grace_until existe, timestamptz, nullable' AS check,
       EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_schema = 'public' AND table_name = 'admin_roles' AND column_name = 'mfa_grace_until'
                 AND data_type = 'timestamp with time zone' AND is_nullable = 'YES') AS ok
UNION ALL
SELECT 'les 6 drapeaux du lot B existent',
       (SELECT count(*) FROM public.feature_flags
         WHERE name IN ('admin_mfa_required', 'admin_pii_masking', 'admin_sla', 'admin_nav_v2', 'admin_order_transitions', 'scg_recalc')) = 6
UNION ALL
SELECT 'les 6 drapeaux du lot B sont éteints (public et bêta)',
       NOT EXISTS (SELECT 1 FROM public.feature_flags
                   WHERE name IN ('admin_mfa_required', 'admin_pii_masking', 'admin_sla', 'admin_nav_v2', 'admin_order_transitions', 'scg_recalc')
                     AND (is_active_public OR is_active_beta))
UNION ALL
SELECT 'aucune date de grâce MFA posée tant que admin_mfa_required est éteint',
       NOT EXISTS (SELECT 1 FROM public.admin_roles WHERE mfa_grace_until IS NOT NULL)
       OR EXISTS (SELECT 1 FROM public.feature_flags WHERE name = 'admin_mfa_required' AND is_active_public);
