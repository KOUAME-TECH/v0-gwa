# Note de conception — suppression de profils (PR #90, migration 093)

Date : 16/12/2026 (Abidjan). Drapeau `profile_deletion` créé ÉTEINT. 093 n'est jamais appliquée en prod sans GO QA distinct.
Sources : avis Juridique du 09/12/2026 (`durees-conservation-faux-profils-2026-12-09.md`, `avis-pr90-complement-2026-12-09.md`,
dont l'ajout C du 16/12 sur les empreintes), revues QA #90 @63dcfca et @a1e972b, commentaires Copilot.

## 1. Lecture publique (Coordinator P1.1, QA P1.1)
`profiles_select_all` reste `USING (true)` ; des policies RESTRICTIVE (ET) masquent un profil dont `deleted_at` est posé
(suppression logique ou purge en attente) : `profiles`, `products`, `reviews`, `posts`, `post_comments`, `followers`,
`cooperative_members`, `rfq_requests`. Les vues `profiles_public` et `profiles_self_pii` sont `security_invoker` et suivent la RLS.
Restent autorisés : le titulaire (sa propre ligne) et le super_admin. Le back-office lit en service_role (BYPASSRLS).
Tables publiques secondaires non couvertes (likes, courses.instructor_id, cooperatives.admin_id) : n'exposent qu'un identifiant,
à revoir si une page les affiche avec le profil.

## 2. Suppression puis recréation (Coordinator P1.2, QA P1.2)
- Un membre suspendu, supprimé logiquement ou marqué faux profil ne peut plus supprimer sa ligne `profiles`
  (`profiles_block_blocked_member_delete`).
- Si la ligne est supprimée par une autre voie puis recréée avec le même id, `trg_3_blocklist_check_profile` repose
  `deleted_at`, `is_suspended` et `moderation_flag` depuis la blocklist, et place le compte en revue humaine.
- Empreintes (HMAC-SHA256) de l'e-mail, de l'e-mail lié et du téléphone, plus ceux de `auth.users`.
  Normalisation : e-mail en minuscules sans espaces ; téléphone en E.164 (indicatif 225 ajouté à un numéro national à 10 chiffres).
- Sel : généré par la migration (`extensions.gen_random_bytes(32)`), stocké dans Supabase Vault
  (`gwa_profile_blocklist_pepper`), créé seulement s'il manque, jamais lu ni affiché par la migration ; supprimé par le rollback.
  Rotation : non implémentée (nécessiterait de recalculer les empreintes, impossible sans les identifiants d'origine) — voir §6.
- Aucun refus automatique (avis C, art. 25 al. 2) : une correspondance à l'inscription ou au changement d'e-mail / téléphone
  crée le compte et l'ajoute à `profile_identity_reviews` (statut `pending`). Pendant la revue, les écritures du compte sont
  bloquées. Décision humaine : `gwa_identity_review_decide` (`cleared` ou `confirmed`, ce dernier suspend le profil).
  Message neutre côté application : constante `IDENTITY_REVIEW_PENDING_MESSAGE` ; statut lisible par le titulaire via
  `gwa_current_identity_review_pending()`.
- Portée (choix validé) : empreintes seulement pour une suppression par GWA, une suspension ou un faux profil ; aucune pour une
  suppression demandée par le titulaire (`user_request`).
- Simple suspension : empreinte de portée `suspension`, supprimée dès la levée de la suspension. Réactivation
  (`gwa_restore_profile`) : empreintes supprimées. Exception : empreinte gelée tant qu'un litige est ouvert ou qu'un gel manuel
  est actif.
- Durée : `profile_deletion_settings.blocklist_retention_years` (défaut 5, plafond 5 imposé par contrainte), comptée après la purge.
  Purge des empreintes échues : `gwa_blocklist_purge_expired()` (job supervisé).

## 3. Fenêtre de l'access token (QA P1.3)
Garde RESTRICTIVE générique `gwa_block_blocked_member_{insert,update,delete}` pour `authenticated`, posé à l'application sur
toutes les tables de `public` à RLS où `authenticated` a un droit d'écriture (catalogue). `profiles` : UPDATE / DELETE seulement
(l'INSERT de recréation est traité par trg_3). Un membre supprimé, suspendu ou en revue ne peut plus écrire, y compris `messages`.

## 4. Purge : exigences Juridique (QA P1.4 à P1.8, P2.10)
- `audit_logs.user_id` et `order_audit_log.performed_by` : pseudonymisés par le `pseudo_id` de la demande (trigger
  `trg_pseudonymize_audit_before_purge`). Les FK `ON DELETE SET NULL` sont retirées pour accepter le pseudo_id. Un acteur interne
  reste identifié. Correspondance interne : `profile_purge_pseudonyms` (service_role en lecture).
- `contact_messages` : nom, e-mail, sujet, corps et notes admin effacés ; `user_id` passe à NULL (FK, accepté).
- IP : tronquées à la purge (IPv4 /24, IPv6 /48).
- `subscription_requests.user_id` : `ON DELETE RESTRICT`. Les demandes non payées sont retirées avant la suppression du compte ;
  une demande payée bloque la suppression et garde `amount_fcfa`. Seules les demandes payées ou activées comptent comme écriture.
- Repli si la purge échoue (FK NO ACTION) : anonymisation irréversible des champs identifiants
  (`gwa_anonymize_profile_fallback`), profil maintenu supprimé logiquement, donc retiré des pages publiques.
- Profil avec écritures : refus conforme, plus limitation de traitement (effacement de ce qui n'est pas une pièce : téléphone,
  e-mail lié, adresse, photo, bio, token de notification, GPS ; noyau d'identité conservé pour les pièces).

## 5. Approbation (avis Juridique B)
- `approval_valid_until = max(approved_at, grace_until) + 7 jours` (trigger).
- Les gels et blocages sont revérifiés à l'exécution (étape 2 de `executeHardDelete`), même si l'approbation est valide.
- `gwa_process_approval_expirations()` (appelée à la lecture de la file, avant décision, et à l'exécution) : approbation expirée
  journalisée, demande remise `pending` (nouvelle tâche d'approbation immédiate), alerte pour une demande utilisateur ;
  `grace_until` et `initiated_at` inchangés. Au-delà de 30 jours après la demande utilisateur, sans gel documenté : escalade
  super_admin (`escalated_at`). Réapprobation journalisée (`REAPPROVED`). Journal : `profile_deletion_events`.
- QA P2.9 : motif `user_request` seulement avec canal, date de réception et référence de vérification d'identité
  (contrainte SQL, API, champs dans la page admin).

## 6. À confirmer par Juridique et l'avocat
- Durée de conservation des empreintes : 5 ans après la purge au maximum, paramétrable. **À valider par Juridique.**
- Contradiction : le principe de conception « pseudonymiser, jamais anonymiser » s'oppose au repli par **anonymisation
  irréversible** prévu par l'avis Juridique (§3) quand une FK empêche la purge, repli lui-même « à faire confirmer par l'avocat ».
  Choix validé : suivre le texte de Juridique. À confirmer par l'avocat (la loi parle d'effacement sans définir l'anonymisation).
- Le repli ne peut pas supprimer le compte d'authentification tant que les FK bloquantes existent : le compte reste banni.
- Rotation du sel : incompatible avec des empreintes déjà calculées sans les identifiants d'origine ; procédure à définir.
- Correspondance `profile_purge_pseudonyms` : durée de conservation à aligner sur le journal (5 ans) — à confirmer.

## 7. Suites non-code (mise en service)
1. Clause expresse dans les CGU (base : exécution du contrat, art. 14) couvrant les empreintes anti-réinscription.
2. Mention dans la politique de confidentialité (art. 28), après validation de l'avocat.
3. Voie de contestation par le support, avec réponse motivée (art. 29, 31, 35).
4. Dossier ARTCI / CERTINUM : décrire le processus, les durées, le journal, les empreintes (téléphone : autorisation art. 7) et les sous-traitants.
5. Registre et DPA des sous-traitants ; sauvegardes ≤ 35 jours avec rejeu d'un registre d'effacements ; table de correspondance sous 90 jours.
