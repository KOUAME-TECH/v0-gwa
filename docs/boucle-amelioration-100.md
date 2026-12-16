# Boucle d'amélioration continue GWA — 100 actions profondes

Cadre opérationnel récurrent pour les parcours utilisateurs, la sécurité, le backoffice, la scalabilité et la performance, calibré pour les réalités africaines : réseaux 2G/3G instables, appareils Android d'entrée de gamme, coût des données, Mobile Money, coupures d'électricité, multilinguisme (français + langues locales), faible littératie numérique d'une partie des producteurs.

## La boucle (cycle hebdomadaire, répétée sans fin)

```
1. MESURER   → Sentry, Vercel Analytics, logs Supabase, métriques métier (commandes, paiements, litiges)
2. DÉTECTER  → seuils d'alerte + revue hebdo (Tech Lead) ; toute anomalie devient une fiche datée
3. PRIORISER → impact utilisateur × risque × effort ; sécurité et argent d'abord
4. CORRIGER  → petite PR + test qui échouerait sans le correctif
5. VÉRIFIER  → typecheck + lint + tests + preuve terrain (test sur réseau 3G réel / appareil bas de gamme)
6. MESURER À NOUVEAU → l'amélioration est confirmée par la métrique, pas par le code fusionné
```

Règles de gouvernance :
- **Jamais de démo ni de donnée fictive en production** ; toute métrique provient de données réelles.
- Toute action touchant l'argent (paiement, escrow, versement) exige un test automatisé et une revue.
- Les migrations SQL restent manuelles, avec rollback testé, après go écrit.
- Chaque semaine : 1 action sécurité + 1 action parcours minimum, quoi qu'il arrive.
- Le registre `IMPROVEMENT_LEDGER.md` trace l'état (✅ / ⏳ / 🔧 / ⚠️) de chaque action activée.

---

## Axe 1 — Parcours utilisateurs (U1–U20)

| # | Action | Signal de succès |
|---|---|---|
| U1 | Instrumenter le tunnel acheteur complet (visite → fiche → panier → paiement → livraison → réachat) avec événements anonymisés | Taux de conversion par étape visible chaque semaine |
| U2 | Instrumenter le tunnel vendeur (inscription → KYC → première annonce → première vente → versement) | Délai médian inscription → première vente mesuré |
| U3 | Reprendre le panier et la commande après coupure réseau (persistance locale, reprise idempotente) | Perte de panier après déconnexion ≈ 0 dans les tests e2e hors-ligne |
| U4 | Mode dégradé explicite quand le réseau tombe pendant le paiement : « ne rafraîchis pas, on vérifie » + re-vérification automatique | Zéro double paiement ; statut affiché = statut réel |
| U5 | Formulaires tolérants aux numéros CI (espaces, préfixes 01/05/07, +225) avec normalisation visible | Taux d'échec de saisie téléphone mesuré et en baisse |
| U6 | Parcours entièrement utilisable en français simple (niveau A2) ; glossaire des termes techniques | Test utilisateur avec 5 producteurs réels réussi sans aide |
| U7 | Messages vocaux et icônes explicites pour les actions clés (payer, confirmer réception, litige) | Taux de complétion des actions clés par les nouveaux vendeurs |
| U8 | OTP : message d'attente clair, renvoi sans piège, pas de révélation d'existence de compte | Taux de validation OTP au 1er essai en hausse |
| U9 | Confirmation de réception acheteur avec preuve photo optionnelle et rappel automatique à J+3 | Délai médian de libération du séquestre mesuré |
| U10 | Litige en 3 écrans maximum avec états lisibles (« en cours d'examen », « tranché ») | Délai médian de résolution des litiges mesuré |
| U11 | Onboarding vendeur en étapes sauvegardées (reprise après interruption) | Taux d'abandon d'onboarding en baisse |
| U12 | Page produit lisible en basse résolution, prix et disponibilité sans zoom | Tests Lighthouse « lisibilité mobile » OK |
| U13 | Recherche tolérante aux fautes et aux noms locaux des produits | Taux de recherche sans résultat en baisse |
| U14 | Notifications push sobres en données (titre + texte courts, pas d'images lourdes) | Taille moyenne des payloads push < 1 Ko |
| U15 | Messages d'erreur qui disent quoi faire (« Réessaie dans 1 min » / « Contacte le support ») | Tickets support « je ne comprends pas » en baisse |
| U16 | Parcours invité : consulter le catalogue sans compte, compte exigé seulement à l'achat | Part de visiteurs atteignant une fiche produit |
| U17 | Accessibilité : contrastes, cibles tactiles ≥ 48 px, navigation clavier, lecteurs d'écran | Audit axe WCAG 2.2 sans erreur bloquante |
| U18 | Afficher la devise et les frais avant tout engagement (frais acheteur, total TTC) | Réclamations « frais surprise » = 0 |
| U19 | Historique de commandes consultable hors-ligne (cache PWA privé, jamais de fuite) | Test e2e offline sur /commandes passant |
| U20 | Enquête post-livraison à 1 question (satisfait ?) alimentant le score vendeur | Taux de réponse > 20 % des livraisons |

## Axe 2 — Sécurité (S1–S20)

| # | Action | Signal de succès |
|---|---|---|
| S1 | Règlement paiement atomique commande + escrow + grand livre (RPC unique, fail-closed) | Migration 091 appliquée ; tests de rejeu/réparation verts |
| S2 | Vérifier chaque paiement côté serveur (statut, montant, devise, référence, métadonnées) avant tout état « payé » | Aucun `paid` sans concordance fournisseur dans les tests |
| S3 | Webhooks : HMAC sur corps brut, fenêtre anti-rejeu, rejet sandbox en live, 503 rediffusable en cas d'échec interne | Suite webhook complète verte |
| S4 | Inventaire trimestriel du schéma réel vs `scripts/schema` + registre d'application signé | Écart connu = 0 ; chaque migration a une date et un rollback testé |
| S5 | Revue RLS semestrielle : tables sensibles (profils, KYC, commandes, ledger, admin) listées avec politique attendue | Aucune politique d'écriture directe client sur données financières |
| S6 | Secrets : rotation planifiée (Gemini, GeniusPay, OTP_PEPPER, webhook) avec procédure et détenteur nommé | Registre de rotation tenu ; aucune clé > 12 mois |
| S7 | `npm audit` en CI avec seuil bloquant (critique/haute) et overrides documentés | Build refusé sur vulnérabilité critique |
| S8 | Durcissement CSP progressif : retirer `unsafe-inline` des scripts dès que les nonce/hash sont en place | Rapport CSP sans violation en prod pendant 30 jours |
| S9 | Rate-limiting par numéro, par utilisateur et par IP sur OTP, paiement, retraits | Tests de limites verts ; pas de contournement par rotation d'IP documentée |
| S10 | Journal d'audit inviolable pour toute action admin financière (versement, remboursement, rôle) | Chaque action admin a acteur, avant/après, horodatage |
| S11 | KYC : bucket privé uniquement, URLs signées courtes, purge des anciennes URLs publiques | Zéro document KYC accessible publiquement (scan périodique) |
| S12 | Masquage PII systématique dans logs, Sentry et appels IA | Test sentry-scrub + yelly-pii verts ; revue de logs trimestrielle |
| S13 | Sauvegardes Supabase restaurables + test de restauration trimestriel documenté | Dernier test de restauration < 90 jours |
| S14 | Dépendances : Dependabot trié chaque semaine, lockfile unique, review des postinstall | 0 PR Dependabot > 14 jours sans décision |
| S15 | Sessions : révocation à la déconnexion, durées courtes côté admin, détection de changement de téléphone | Test de révocation de session automatisé |
| S16 | Protection anti-énumération sur login, OTP, réinitialisation, recherche de profils | Réponses identiques compte existant/inexistant (tests) |
| S17 | Validation stricte des entrées (zod) sur toutes les routes API publiques | 100 % des routes POST/PATCH avec schéma zod |
| S18 | En-têtes et cache : `private, no-store` sur toutes les pages/API liées à une session | Test security-headers vert ; audit manuel semestriel |
| S19 | Plan de réponse à incident : contacts, seuils, gel des paiements, communication utilisateurs | Exercice de simulation annuel réalisé |
| S20 | Bug bounty léger ou canal de signalement responsable publié | Page /securite avec contact et engagement de réponse |

## Axe 3 — Backoffice (B1–B20)

| # | Action | Signal de succès |
|---|---|---|
| B1 | File de versements avec délai cible affiché, escalade automatique au-delà | Âge médian des demandes « pending » visible |
| B2 | Double validation obligatoire pour marquer un versement « payé » (déjà dans 079 : processing ≠ payeur) | Aucun versement payé par une seule personne |
| B3 | Écran de réconciliation : paiements fournisseur vs commandes vs ledger, écarts surlignés | Écart non expliqué = 0 en fin de semaine |
| B4 | Tableau des commandes bloquées (paid sans escrow, escrow sans ledger, livrées non libérées) | File « à réparer » vide ou chaque ligne assignée |
| B5 | KYC admin : file triée par ancienneté, délai cible, décision motivée obligatoire | Délai médian de revue KYC mesuré |
| B6 | Gestion des litiges avec chronologie complète (commande, messages, preuves, décision) | Chaque litige tranché a une justification enregistrée |
| B7 | Rôles admin à privilège minimal ; revue trimestrielle des accès et retrait des comptes inactifs | Registre des rôles daté de < 90 jours |
| B8 | Toute action destructive admin avec confirmation + motif + audit | Tests admin CSRF/audit verts |
| B9 | Export comptable mensuel (ledger + versements) signé et archivé | Export du mois M disponible avant le 5 de M+1 |
| B10 | Alertes marge/plafond configurables par plan tarifaire | Alerte déclenchée et tracée sur données réelles |
| B11 | Modération catalogue : file des annonces signalées, règles de retrait documentées | Délai médian de traitement des signalements |
| B12 | Support : vue unifiée utilisateur (commandes, litiges, KYC, notifications) en lecture seule | Temps médian de diagnostic support mesuré |
| B13 | Feature flags visibles dans l'admin avec état et date de changement | Chaque flag a un responsable et une date de revue |
| B14 | Page santé ops interne (auth) : OTP, SMS, push, paiement, cron digest, dernier incident | /api/health détaillé réservé aux ops autorisés |
| B15 | Journal des migrations appliquées consultable dans l'admin | Table/registre aligné avec la prod réelle |
| B16 | Gestion des remboursements : workflow, motif, double contrôle, écriture miroir au ledger | Test de remboursement de bout en bout vert |
| B17 | Anti-fraude simple : alertes sur auto-achat, montants atypiques, multi-comptes même téléphone | Alertes listées et traitées chaque semaine |
| B18 | Qualité des données : rapport hebdo des commandes sans escrow, produits sans prix, profils incomplets | Rapport automatique consultable |
| B19 | Communication : gabarits validés pour annonces aux vendeurs (retards, incidents, changements de frais) | Gabarits relus ; aucune annonce improvisée sur l'argent |
| B20 | Formation ops : runbook illustré pour chaque procédure critique (versement, litige, incident paiement) | Un nouvel ops exécute un versement test sans aide |

## Axe 4 — Scalabilité (X1–X20)

| # | Action | Signal de succès |
|---|---|---|
| X1 | Budget de requêtes par page : catalogue et accueil sous N requêtes Supabase | Nombre de requêtes par page mesuré et plafonné en CI |
| X2 | Cache catalogue public (données non privées) avec invalidation à la publication | Temps de réponse catalogue p95 mesuré |
| X3 | Pagination partout (commandes, messages, notifications, admin) — jamais de liste illimitée | Audit : 0 requête sans limite |
| X4 | Index vérifiés sur les FK et colonnes de filtre chaudes (EXPLAIN sur requêtes lentes) | Rapport trimestriel des requêtes > 200 ms |
| X5 | Files/outbox pour effets secondaires (push, SMS, e-mail, ledger de masse) avec rejeu | Aucune notification perdue silencieusement |
| X6 | Tâches cron idempotentes et surveillées (digest, rappels, réconciliation) | Dernier run de chaque cron visible dans la santé ops |
| X7 | Rate-limiting distribué (Upstash) cohérent sur toutes les routes sensibles | Test de charge basique sans erreur 5xx |
| X8 | Requêtes N+1 traquées dans les listes (commandes, produits, conversations) | Revue de code checklist N+1 |
| X9 | Stockage : images redimensionnées à l'upload, quotas par utilisateur, purge des orphelins | Croissance du stockage mesurée mensuellement |
| X10 | Realtime (Supabase) limité aux conversations actives ; polling sobre ailleurs | Connexions realtime simultanées mesurées |
| X11 | Séparation lecture publique / écriture privée : pages publiques statiques ou ISR | TTFB pages publiques p95 mesuré |
| X12 | Timeouts et aborts sur tous les appels externes (GeniusPay, SMS, météo, IA) | Aucun appel externe sans timeout (revue de code) |
| X13 | Dégradation gracieuse : météo, IA et suggestions facultatives jamais bloquantes | Tests de fallback verts |
| X14 | Montée en charge paiement : le règlement atomique tient la concurrence (verrous testés) | Test de concurrence sur même commande vert |
| X15 | Archivage des données froides (messages, logs, ledger ancien) avec politique de rétention | Taille des tables chaudes suivie |
| X16 | Coûts : tableau de bord Vercel/Supabase/Upstash/SMS par mois | Coût par commande calculé mensuellement |
| X17 | Environnements : preview par PR, données de test isolées, jamais de prod depuis une preview | Checklist de déploiement respectée |
| X18 | Migrations additives uniquement ; jamais de drop destructif sans double annonce | Revue SQL obligatoire avant application |
| X19 | Capacité SMS/push : files avec backoff et limitation de débit fournisseur | Test de rafale SMS sans rejet fournisseur |
| X20 | Plan de capacité semestriel (utilisateurs, commandes/jour, stockage) avec seuils de déclenchement | Document de capacité daté de < 6 mois |

## Axe 5 — Performance terrain (P1–P20)

| # | Action | Signal de succès |
|---|---|---|
| P1 | Mesurer sur profil réel : Android bas de gamme + 3G (throttling Lighthouse + tests terrain Abidjan/intérieur) | Relevé mensuel LCP/INP/CLS sur appareil de référence |
| P2 | LCP accueil < 2,5 s en 3G : première carte rendue côté serveur | LCP accueil 3G mesuré < 2,5 s |
| P3 | Poids page accueil < 500 Ko tout compris en première visite | Budget de poids vérifié en CI |
| P4 | Images catalogue en AVIF/WebP dimensionnées ; jamais d'image > 100 Ko en liste | Audit d'images mensuel |
| P5 | JS initial minimal : découpage par route, imports dynamiques pour admin/édition | Bundle JS initial mesuré et plafonné |
| P6 | CLS = 0 partout : boîtes réservées pour images, polices, bannières | CLS p75 mesuré ≤ 0,02 |
| P7 | Police auto-hébergée avec `font-display: swap` et sous-ensembles latins | Aucun délai de texte invisible (FOIT) |
| P8 | Mode économie de données respecté (Save-Data) : images différées, préchargements coupés | Test Save-Data automatisé |
| P9 | Service Worker : cache catalogue public uniquement, jamais de donnée privée, purge propre | Test sw-private-cache vert |
| P10 | Requêtes client regroupées : une page = un chargement visible, pas de cascade de spinners | Waterfall réseau sans cascade > 2 niveaux |
| P11 | Skeletons fidèles à la mise en page finale (pas de saut) | Diff visuel skeleton/réel vérifié |
| P12 | Interactions < 200 ms : like, favori, ajout panier optimistes avec retour arrière propre | INP p75 mesuré |
| P13 | Messages : ouverture d'une conversation < 1 s en 3G, envoi optimiste avec reprise | Mesure terrain documentée |
| P14 | Paiement : page d'attente légère sans polling agressif (re-vérification espacée) | Test de la page de confirmation en 3G |
| P15 | Admin utilisable sur connexion moyenne : tables paginées, exports asynchrones | Temps de chargement admin mesuré |
| P16 | Préchargement raisonné : uniquement la fiche produit probable, jamais le catalogue entier | Analyse des prefetch réellement utilisés |
| P17 | Compression et minification vérifiées à chaque build (brotli, CSS critique) | Artefacts de build inspectés en CI |
| P18 | Suppression du code mort et des dépendances lourdes inutilisées (revue semestrielle) | Rapport bundle-analyzer joint à la revue |
| P19 | Lighthouse CI sur accueil + fiche produit + panier, budgets bloquants en PR | Budgets Lighthouse en échec = PR refusée |
| P20 | Témoignages terrain : session mensuelle avec 3–5 utilisateurs réels sur leurs appareils | Compte rendu mensuel avec 3 irritants corrigés |

---

## Activation

- Ce document est la cible ; l'état d'avancement vit dans `IMPROVEMENT_LEDGER.md` (une action y entre dès qu'elle est activée, avec preuve).
- Priorité permanente : **S1–S4 (argent et données) avant tout le reste.**
- Chaque action livrée doit citer son signal de succès mesuré ; une action non mesurée n'est pas terminée.
