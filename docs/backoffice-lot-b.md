# Back-office lot B + D2 (#106 à #110)

Tous les comportements sont derrière des drapeaux **éteints par défaut** (migration 110). Drapeau éteint = comportement actuel inchangé. Rien n'est appliqué en prod sans go écrit de Yao.

## Ordre d'activation
1. Appliquer `scripts/schema/110_backoffice_lot_b.sql` (puis `tests/110_backoffice_lot_b_verify.sql` : 4 lignes ok = true). **110 doit être appliquée AVANT d'allumer `admin_mfa_required`** : sans la colonne `admin_roles.mfa_grace_until`, le contrôle MFA bloque l'accès (tous les admins seraient bloqués).
2. Allumer les drapeaux un par un depuis /admin/features : `admin_nav_v2`, `admin_sla`, `admin_pii_masking`, `admin_order_transitions`, puis `admin_mfa_required` (super_admin). `scg_recalc` : seulement après le go de Yao pour D2 (dry-run compris).

## B1 — MFA admin : secours
- Drapeau allumé : un admin sans facteur dispose de 30 jours (date posée au premier passage) pour s'enrôler sur /admin/mfa ; ensuite l'accès est bloqué. Un admin qui a un facteur doit valider son code à chaque session (aal2).
- **Facteur perdu ou blocage général : éteindre le drapeau `admin_mfa_required`** (depuis /admin/features par un super_admin encore en aal2, sinon en SQL par le propriétaire de la base : `UPDATE public.feature_flags SET is_active_public = false WHERE name = 'admin_mfa_required';`, avec un délai de prise en compte de 30 s, la durée du cache). Le facteur perdu est ensuite supprimé par un super_admin depuis le tableau de bord Supabase Auth, puis l'admin se réenrôle. Il n'existe aucun contournement automatique.
- Aucun secret TOTP n'est envoyé à nos API ni journalisé.

## B2 — Données personnelles
Masquage dans /admin/users, /admin/cooperatives et la file affacturage. La révélation (super_admin, admin, support) écrit `PII_VIEWED` dans audit_logs avant d'afficher la valeur. Non couvert : `/api/admin/export`.

## B3 — SLA
Seuils par défaut dans `lib/admin/sla.ts` : KYC 24 h, support 48 h, litige 72 h, commande payée non confirmée 48 h (D9 non tranchée, à brancher sur le registre du lot A). Sondes : `GET /api/admin/health` (base de données, Auth), sans appel de paiement ni de SMS ; l'historique est gardé en mémoire et repart de zéro à chaque redémarrage d'instance.

## B4 — Transitions de commande
Matrice dans `lib/orders/admin-transitions.ts`. Avec le drapeau allumé, aucun remboursement n'est possible depuis le back-office (409 `REFUND_REQUIRES_LEDGER`) : la contre-passation au grand livre toucherait le wallet.

## D2 — Recalcul SCG en masse
`POST /api/admin/scg/recalculate` (super_admin, drapeau `scg_recalc`). Dry-run par défaut (aucune écriture). L'application exige `confirm: "RECALCULER"` et un motif de 10 caractères minimum, et elle est refusée en bloc (409) si un producteur actif serait écarté, c'est-à-dire s'il passe de bancable à non bancable ou tombe au palier « insuffisant » depuis un palier supérieur. Une ligne audit_logs est écrite avant toute écriture. Exclusions : cooldown 24 h, comptes suspendus, acheteurs sans vente.

## Déploiement avant 110
L'intégration Git de Vercel redéploie la prod à chaque merge sur main : ce code peut être en prod alors que 110 n'est pas appliquée (colonne `admin_roles.mfa_grace_until` et lignes des 6 drapeaux absentes).
- Lignes de drapeaux absentes = drapeaux éteints (lecture fail-closed de `feature_flags`).
- Tant que `admin_mfa_required` est éteint, `resolveAdminMfa` renvoie « non requis » avant toute lecture : aucune requête ne sélectionne `mfa_grace_until`, et `requireAdmin`, le layout admin et `/api/auth/admin-status` gardent le comportement actuel.
- Test : `tests/backoffice-no-110.test.ts` (colonne et drapeaux absents simulés).
- Ne jamais allumer `admin_mfa_required` avant d'avoir appliqué 110.
