# Runbook — fenêtre lot 090 + 091 puis déploiement de main

Prérequis : GO QA sur la PR du lot à la tête indiquée ; sauvegarde restaurable ; aucun merge sur main avant l'étape 3.
Prod au 09/12 : Vercel sert **ac9a091** (merge #83 = code #80 + cross-spawn), qui n'appelle pas la RPC 091. **Repli applicatif = ac9a091.**
Hors fenêtre : `092_payin_unique_index.sql` (optionnelle, index unique pay-in ; rollback + sha256 fournis), à planifier à part.

## 1. Avant (lecture seule)
- `sha256sum -c scripts/schema/lots/090-091/sha256.txt` → OK.
- `verify.sql` → toutes les lignes `ok_avant = true` (ligne 1 = 16, ligne 2 = 15, RPC absente).

## 2. Migrations : 090 seule, vérifier, puis 091 seule
A. `apply-090.psql` (ou contenu de `090_write_lockdown_admin_audit_factoring.sql` en un appel MCP, nom de registre identique).
   verify : ligne 1 = 0, ligne 2 = 15, ligne 3 = 6, RPC encore absente. Non conforme → rollback 090, arrêt.
   Veille 42501 de 10 min possible ici : 090 est compatible avec le code prod actuel (ac9a091).
B. `apply-091.psql` (ou contenu de `091_atomic_geniuspay_settlement.sql` en un appel MCP).
   verify : toutes les lignes `ok_apres = true` (RPC definer, `search_path=public, pg_temp`, EXECUTE `service_role` seul).
   091 est sans effet tant que le code de main n'est pas déployé. Échec → arrêt, pas de déploiement (090 reste, indépendante).

## 3. Déploiement de main
- vercel.json : pas de `git.deploymentEnabled` ni d'`ignoreCommand` → chaque push sur main déclenche un déploiement prod (installCommand `npm install --legacy-peer-deps`).
- Merge de la PR du lot par MYSTERE-arch, « Create a merge commit » (pas de squash, pas de commit direct, pas de co-auteur bot : sur Hobby, les commits avec un bot parmi les auteurs ont été refusés « private org »).
- Repli si Vercel refuse : le propriétaire redéploie main depuis le dashboard, ou `vercel --prod`. Attendre READY.

## 4. Smoke
- Pages publiques 200, aucun 5xx.
- POST /api/orders (compte de test) → la commande a une ligne de séquestre (tranche 1, pending).
- POST /api/orders/[id]/pay (sans paiement réel) → pas de 500 ; la commande reste `pending` (jamais `processing`).
- POST /api/webhooks/geniuspay non signé → 401 ; POST /api/factoring → 403/503, jamais 200.

## 5. Veille 30 min (avec Support & Ops)
- Postgres : 42501 sur admin_roles, audit_logs, factoring_requests, escrow_transactions.
- Vercel : `SETTLEMENT_PENDING`, `GENIUSPAY_SETTLEMENT_PENDING`, `order payment state was not persisted`, `escrow transaction missing`, `service role required`.

## 6. Rollback
- 42501 sur un flux légitime → rollback 090 seul, immédiat (`090_…rollback.sql`).
- Règlements refusés en série / 5xx sur pay, verify-payment ou webhook → **d'abord repli applicatif sur ac9a091** (promotion du déploiement ac9a091 par le propriétaire), READY, **puis seulement** rollback 091. Jamais 091 avant le repli : le code de main répondrait 503 à chaque règlement.
- Complet : repli ac9a091 → `rollback.psql` (091 puis 090) → verify : toutes les lignes `ok_apres_rollback = true`.

## 7. Webhooks GeniusPay et fenêtre anti-rejeu de 300 s
- Code : `REPLAY_WINDOW_SECONDS = 300` (lib/payment/geniuspay-webhook-handler.ts) ; HMAC sur `timestamp.corps_brut` ; hors fenêtre → 401.
- Doc publique GeniusPay (geniuspay.ci/docs/api, geniuspay.tech/developpeurs/webhooks, lue le 09/12) : `X-Webhook-Timestamp` = « timestamp Unix de l'envoi », la doc elle-même recommande la fenêtre de 5 min, « Relances automatiques » si le serveur ne répond pas, `X-Webhook-Delivery` optionnel. **Calendrier et nombre de relances non publiés**, ni confirmation explicite que chaque relance est re-signée avec un nouveau timestamp.
- Conséquence : si une relance réutilisait le timestamp d'origine au-delà de 300 s, elle serait refusée en 401 (pas de double règlement, mais règlement non enregistré). Filets existants : retour acheteur via verify-payment et reprise via /pay (GET GeniusPay puis RPC). Pendant la veille, compter les 401 « Webhook invalide » ; à confirmer auprès de GeniusPay (support marchand).
