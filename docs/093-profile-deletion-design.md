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

## 5 bis. QA @f0ffae8 (16/12)
- Course purge / restauration / gel / litige : `gwa_claim_purge` (verrous FOR UPDATE sur la demande puis le profil, revérification
  complète) juste avant `deleteUser`, puis `trg_00_purge_recheck` (BEFORE DELETE sur `auth.users`) refait la même vérification
  dans la transaction de suppression. La restauration (demande `cancelled`) ou un gel / litige / expiration intercalés font
  échouer la suppression sans rien supprimer (`PURGE_STATE_CHANGED`, journalisé). Gels et litiges verrouillent la ligne `profiles`.
  Seule la dernière purge réclamée d'un compte est contrôlée ; les autres suppressions de compte ne sont pas touchées.
- Fonctions SECURITY DEFINER exécutables par `authenticated` qui écrivent (catalogue prod du 16/12 + migrations du dépôt) :
  `mark_messages_read`, `respond_to_price_offer` (contrôle `gwa_current_member_blocked()` ajouté au début, rollback = définition
  prod). `request_manual_payout` (065) : EXECUTE révoqué en prod, non modifiée. Les autres DEFINER écrivantes du dépôt sont
  service_role seulement. Le verify liste toute fonction DEFINER écrivante exécutable par authenticated sans ce contrôle (attendu : aucune).
- `storage.objects` et `realtime.messages` : voir §5 ter (propriétaires distincts en prod).
- Repli : messages, KYC (`verification_requests.documents` et notes), fichiers (file `profile_storage_erasure_queue`, suppression
  par l'API avec le client Storage service_role ; buckets `orders` et `documents` conservés si le profil a des écritures),
  identité auth anonymisée (voir §6).
- Marqueur de grâce `profile_deletion_markers` (id de profil, date, code motif ; aucune donnée personnelle) pour **tous** les motifs,
  `user_request` compris, distinct des empreintes : une ligne `profiles` recréée pendant la grâce reprend `deleted_at` et le
  blocage. Supprimé à la restauration et à la purge (cascade depuis `auth.users`). Toujours aucune empreinte pour une demande du titulaire.
- Fenêtre résiduelle documentée : un litige ouvert sur une commande dont l'acheteur ou le vendeur n'est pas `opened_by` verrouille
  aussi les deux profils de la commande (trigger) ; un blocage créé par un autre chemin que gels / litiges / commandes n'est vu
  qu'à la revérification (dans la transaction de suppression).

## 5 ter. QA @2102a9b (16/12)
- **Réclamation de purge (P1-1)** : `purge_claimed_at` est effacé dès que la demande n'est plus une purge approuvée active
  (trigger `trg_clear_purge_claim` : restauration → cancelled, annulation / rejet, expiration → pending, clôture → executed),
  et par l'API après un échec (`gwa_release_purge_claim`). `trg_00_purge_recheck` ne contrôle qu'une demande réclamée encore
  `approved` : une suppression auth admin ultérieure d'un compte restauré n'est plus refusée.
- **Course d'origine** : comme la restauration efface la réclamation, le trigger seul ne peut plus distinguer la suppression de
  la purge en course d'une suppression admin ultérieure (GoTrue `deleteUser` est un appel HTTP séparé, sans état de session).
  L'API exécute donc la suppression par `gwa_execute_claimed_purge(request)` : verrous sur la demande puis le profil,
  revérification (demande toujours `approved` et réclamée, profil supprimé et suspendu, aucun gel ni litige) et suppression du
  compte auth dans la même transaction. Retour `DELETED`, `ALREADY_DELETED` ou le code de refus. Effet de bord : la suppression
  du compte ne passe plus par l'API GoTrue ; elle reste un `DELETE` sur `auth.users` avec les mêmes cascades et triggers
  (pseudonymisation, subscription_requests). À confirmer par QA.
  QA @763432a : la purge SQL met aussi les fichiers Storage du compte en file d'effacement
  (`profile_storage_erasure_queue`, même liste de buckets que le repli) et l'API les supprime ensuite avec `eraseQueuedStorage` ;
  elle journalise `AUTH_USER_DELETED_SQL` dans `profile_deletion_events` (request_id + pseudo_id, sans user_id ni PII), car le
  `DELETE` SQL n'écrit pas l'entrée d'audit GoTrue « user deleted ».
- **Propriétaires storage / realtime (P1-2, P2)** — catalogue prod, lecture seule, 16/12 : `storage.objects` appartient à
  `supabase_storage_admin`, `realtime.messages` à `supabase_realtime_admin` ; `postgres` (super=false) est membre de anon,
  authenticated, service_role, authenticator, pg_monitor, pg_read_all_data, pg_signal_backend, pg_create_subscription et
  supabase_privileged_role, mais ni de `supabase_storage_admin` ni de `supabase_realtime_admin` (ni ADMIN ni SET) ; CREATE sur
  les schémas storage et realtime = false.
- 093 ne pose les policies RESTRICTIVE (INSERT / UPDATE / DELETE, authenticated) sur ces deux tables que si l'exécutant est
  propriétaire, membre du rôle propriétaire (`pg_has_role … 'USAGE'`) ou superutilisateur ; sinon `RAISE NOTICE`
  « AVERTISSEMENT : policies de garde NON posées … » et la migration continue. Le rollback suit la même règle.
- **093b scindé (QA @763432a, condition 1)** : l'ancien `093b_storage_policies.sql` traitait les deux tables dans une seule
  transaction ; exécuté par l'un des propriétaires, il échouait sur « must be owner » de l'autre table et ne posait rien. Il est
  remplacé par deux scripts indépendants, chacun avec son rollback :
  - `scripts/schema/093b_storage.sql` / `093b_storage.rollback.sql` : policies RESTRICTIVE sur `storage.objects` uniquement ;
    à exécuter par `supabase_storage_admin` (ou un membre avec USAGE, ou un superutilisateur) ;
  - `scripts/schema/093b_realtime.sql` / `093b_realtime.rollback.sql` : policies RESTRICTIVE sur `realtime.messages` uniquement ;
    à exécuter par `supabase_realtime_admin` (idem).
  Chaque script commence par un garde-fou : si l'exécutant n'est pas habilité (ou ne peut pas accéder au schéma), `RAISE EXCEPTION`
  avec un message clair, avant toute écriture, et rien n'est posé. Idempotents. Les notices de 093 et de son rollback, et le
  verify, nomment le script correspondant à chaque table. À exécuter après 093 ; rollbacks 093b avant le rollback de 093.
  Vérification avant (lecture seule) :
  `SELECT current_user, c.oid::regclass, pg_get_userbyid(c.relowner) AS owner, pg_has_role(current_user, c.relowner, 'USAGE') FROM pg_class c WHERE c.oid IN (to_regclass('storage.objects'), to_regclass('realtime.messages'));`
  Vérification après : les deux lignes `AVERTISSEMENT_…` du verify doivent indiquer « posées (3/3) ».
- **Aucune voie supportée connue (QA @763432a, condition 2)** : l'éditeur SQL du dashboard exécute en tant que `postgres`, et
  `postgres` n'est membre ni de `supabase_storage_admin` ni de `supabase_realtime_admin`. Les scripts scindés ne changent pas ce
  point : ils rendent seulement chaque partie exécutable par son propriétaire, si une voie d'exécution comme ce rôle existe.
  **Alternative étudiée** :
  - *Garde dans les policies existantes* : modifier les policies d'écriture existantes de `storage.objects` / `realtime.messages`
    (ALTER POLICY) exige d'être propriétaire de la table, comme CREATE POLICY. Même blocage pour `postgres`.
  - *Trigger* sur ces tables : CREATE TRIGGER exige aussi d'être propriétaire. Même blocage.
  - *Contrôle côté API* : les téléversements Storage partent du navigateur avec le client Supabase et le JWT de l'utilisateur
    (`createBrowserClient`, ex. `app/publier/page.tsx`, `app/dashboard/products/[id]/edit/page.tsx`,
    `app/cooperatives/create/page.tsx`, `lib/chat/upload.ts`), directement vers l'API Storage, sans passer par une route Next.js.
    Idem pour Realtime (canaux ouverts depuis le navigateur, ex. `components/chat/chat-conversation.tsx`). Un garde dans nos
    routes ne couvre donc pas ces écritures. Faire passer tous les téléversements par une route serveur (service_role après
    contrôle du membre) serait une refonte de plusieurs écrans, hors périmètre de #90, et laisserait Realtime non couvert.
  - Conclusion : aucune alternative applicable par `postgres` ne couvre proprement le risque. Tant qu'aucune voie d'exécution
    comme les propriétaires n'est trouvée (question au support Supabase à trancher par Yao), storage et realtime restent sans
    garde pendant la durée de vie de l'access token (≤ 1 h) d'un membre bloqué ; le ban et la révocation des sessions empêchent
    d'en obtenir un nouveau. Condition de mise en prod avant d'activer `profile_deletion`.
- Tant que 093b n'est pas appliquée, un membre bloqué peut encore écrire dans storage et realtime pendant la fenêtre de
  l'access token : le verify l'affiche en **AVERTISSEMENT** séparé (sans faire échouer le verify).
- Le verify détecte aussi les fonctions DEFINER qui font un `TRUNCATE`.

## 6. À confirmer par Juridique et l'avocat
- Durée de conservation des empreintes : 5 ans après la purge au maximum, paramétrable. **À valider par Juridique.**
- Contradiction : le principe de conception « pseudonymiser, jamais anonymiser » s'oppose au repli par **anonymisation
  irréversible** prévu par l'avis Juridique (§3) quand une FK empêche la purge, repli lui-même « à faire confirmer par l'avocat ».
  Choix validé : suivre le texte de Juridique. À confirmer par l'avocat (la loi parle d'effacement sans définir l'anonymisation).
- Le repli ne peut pas supprimer le compte d'authentification tant que les FK bloquantes existent. Choix (QA 16/12) : identité auth **anonymisée de façon non réversible** (e-mail = `pseudo_id aléatoire@deleted.invalid`, téléphone effacé, mot de passe invalidé, métadonnées vidées, identités OAuth supprimées, ban ≈ 100 ans, sessions révoquées). La ligne technique subsiste sans donnée identifiante (avis §3 : « la ligne technique peut subsister »). Réactivation alors refusée. **À confirmer par l'avocat.**
- Rotation du sel : incompatible avec des empreintes déjà calculées sans les identifiants d'origine ; procédure à définir.
- Correspondance `profile_purge_pseudonyms` : durée paramétrable `profile_deletion_settings.pseudonym_retention_years` (défaut 5 ans = journal d'audit, bornes 1 à 10), conservée tant qu'un gel est actif, détruite par `gwa_pseudonyms_purge_expired()`. **À valider par Juridique** (5 ans d'audit ou 10 ans comptables pour les auteurs d'écritures).
- Messages au repli : contenu remplacé par « [message supprimé] », média retiré, auteur gardé sous son identifiant (profil anonymisé = pseudonyme). Lecture de l'avis §2 (« effacement … messages ») ; suppression complète impossible sans casser les conversations de l'autre partie. À confirmer.

## 7. Suites non-code (mise en service)
1. Clause expresse dans les CGU (base : exécution du contrat, art. 14) couvrant les empreintes anti-réinscription.
2. Mention dans la politique de confidentialité (art. 28), après validation de l'avocat.
3. Voie de contestation par le support, avec réponse motivée (art. 29, 31, 35).
4. Dossier ARTCI / CERTINUM : décrire le processus, les durées, le journal, les empreintes (téléphone : autorisation art. 7) et les sous-traitants.
5. Registre et DPA des sous-traitants ; sauvegardes ≤ 35 jours avec rejeu d'un registre d'effacements ; table de correspondance sous 90 jours.
