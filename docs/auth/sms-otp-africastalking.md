# OTP par SMS via Africa's Talking — Send SMS Hook Supabase Auth

Statut : **préparé, non déployé, non activé.** Cette PR n'envoie aucun SMS, ne déploie aucune fonction et ne modifie
aucune configuration ni aucun secret de production. Toutes les étapes d'activation ci-dessous sont **à faire seulement
après le go écrit de Yao**.

## 1. Ce qui existe déjà dans l'application

La connexion par téléphone de GWA **n'utilise pas** l'OTP téléphone de Supabase Auth :

- les écrans de connexion, d'inscription et de liaison (`app/auth/login`, `app/auth/signup`, `app/profil/lier`)
  appellent `POST /api/auth/send-otp` puis `POST /api/auth/verify-otp` ;
- le serveur génère lui-même le code, le stocke haché dans Upstash (`lib/auth/otp-store.ts`, expiration 5 min,
  5 envois/h et 5 vérifications/h par numéro, délai de 55 s) et l'envoie par **Africa's Talking**
  (`lib/auth/sms.ts`, avec repli Twilio / Termii), en utilisant `AT_USERNAME`, `AT_API_KEY` et `AT_SENDER_ID`
  (variables Vercel ou `platform_secrets`) ;
- si le SMS échoue, l'écran propose le repli par code e-mail (PR #89).

Conséquence : **le Send SMS Hook ajouté ici n'est appelé par aucun parcours actuel.** Il ne sert que si un client
appelle l'OTP téléphone de Supabase Auth (`supabase.auth.signInWithOtp({ phone })`, `POST /auth/v1/otp` avec un
numéro, `auth.updateUser({ phone })`).

## 2. Option retenue

**Send SMS Hook Supabase Auth sous forme d'Edge Function** `supabase/functions/send-sms-at`, comme demandé par défaut.

Pourquoi ne pas « brancher » le flux existant : il est déjà branché sur Africa's Talking. Le rendre prêt pour la
production relève de la configuration (username live, clé AT, Sender ID, crédits), pas du code. Le hook prépare en
revanche le canal SMS de Supabase Auth lui-même, que personne ne contrôle aujourd'hui : sans hook, Supabase n'envoie
les SMS qu'avec un fournisseur configuré dans le tableau de bord (Twilio, MessageBird, Vonage, TextLocal), et
Africa's Talking n'en fait pas partie.

| Fichier | Rôle |
|---|---|
| `supabase/functions/send-sms-at/index.ts` | Edge Function Deno : lit les secrets par `Deno.env` et délègue au handler. |
| `lib/sms/send-sms-hook.ts` | Vérification de signature Standard Webhooks, validation du payload, appel AT avec délai de 10 s, réponses au format des hooks, logs masqués. |
| `lib/sms/africastalking.ts` | Logique pure : choix de l'URL (live / sandbox), construction de la requête, lecture de la réponse, normalisation E.164, masquage, message. |
| `tests/sms-africastalking-hook.test.ts` | Tests vitest, `fetch` simulé, aucun appel réseau. |

### Comportement du hook

1. Refuse toute méthode autre que `POST` (405).
2. Vérifie la signature Standard Webhooks (`webhook-id`, `webhook-timestamp`, `webhook-signature`) avec
   `SEND_SMS_HOOK_SECRET` (format `v1,whsec_…`), tolérance de 5 minutes contre le rejeu. Requête non signée ou mal
   signée : 401, sans appel à AT. Secret absent côté serveur : 500.
3. Lit `user.phone` et `sms.otp`. Le numéro transmis par Supabase est en général sans « + » ; il est normalisé en
   E.164 (`+225…`).
4. Appelle `POST https://api.africastalking.com/version1/messaging` (ou `https://api.sandbox.africastalking.com/version1/messaging`
   si `AT_USERNAME` vaut `sandbox`), en-tête `apiKey`, corps `application/x-www-form-urlencoded` :
   `username`, `to`, `message`, et `from` seulement si `AT_SENDER_ID` est défini.
5. Réponse AT : `SMSMessageData.Recipients[0].statusCode` 101 (Sent) = succès ; 100 (Processed) et 102 (Queued)
   sont aussi acceptés, comme dans `lib/auth/sms.ts`. Succès : `{}` en 200. Sinon :
   `{ "error": { "http_code": 502, "message": "…" } }`.
6. Délai réseau de 10 s (abandon de la requête).
7. Message : « GWA: votre code de connexion est XXXXXX. Valable quelques minutes. Ne le partagez avec personne. »
   (un seul segment GSM-7).
8. Logs : numéro masqué (3 derniers chiffres seulement), statut AT, identifiant du message. Jamais le code OTP,
   jamais un secret, jamais le numéro complet.

Secrets de la fonction (à poser plus tard, jamais dans le code) :

| Secret | Obligatoire | Rôle |
|---|---|---|
| `SEND_SMS_HOOK_SECRET` | oui | secret du hook, généré par Supabase (`v1,whsec_…`) |
| `AT_USERNAME` | oui | username AT live ; `sandbox` pour les tests |
| `AT_API_KEY` | oui | clé API AT |
| `AT_SENDER_ID` | non | expéditeur (`GWA` une fois approuvé) ; absent = expéditeur par défaut d'AT |

Les secrets d'Edge Function sont distincts des variables Vercel : poser `AT_*` sur Vercel ne les rend pas visibles
par la fonction, et inversement.

## 3. Étapes d'activation — SEULEMENT après le go écrit de Yao

Aucune de ces étapes n'est faite par cette PR. Chacune modifie la production ou envoie un SMS.

1. **Prérequis** : la PR est fusionnée ; `supabase` CLI disponible et connecté au projet `frorfexbcyfbydkiwxqv` ;
   décision prise sur l'usage du hook (voir section 5).
2. **Secrets de la fonction** (valeurs saisies depuis le gestionnaire de mots de passe, jamais dans un message) :
   ```bash
   supabase secrets set --project-ref frorfexbcyfbydkiwxqv AT_USERNAME=... AT_API_KEY=...
   # optionnel, seulement quand le Sender ID est approuvé :
   supabase secrets set --project-ref frorfexbcyfbydkiwxqv AT_SENDER_ID=...
   ```
   `SEND_SMS_HOOK_SECRET` est posé à l'étape 4, une fois généré.
3. **Déploiement de la fonction**, sans vérification JWT (Supabase Auth signe la requête lui-même) :
   ```bash
   supabase functions deploy send-sms-at --no-verify-jwt --project-ref frorfexbcyfbydkiwxqv
   ```
   La fonction déployée ne fait rien tant que le hook n'est pas activé.
4. **Activer le Send SMS Hook** : tableau de bord Supabase > Authentication > Hooks > *Send SMS hook* > type
   *HTTPS / Edge Function* > choisir `send-sms-at`. Générer le secret du hook, puis le poser :
   ```bash
   supabase secrets set --project-ref frorfexbcyfbydkiwxqv SEND_SMS_HOOK_SECRET='v1,whsec_...'
   ```
   Ne pas recopier ce secret ailleurs.
5. **Fournisseur SMS et phone provider** : Authentication > Providers > Phone.
   - Activer le fournisseur téléphone (« Enable phone provider »).
   - Supabase exige en général un fournisseur SMS sélectionné même avec un hook. Choisir alors le hook comme canal
     d'envoi ; si le tableau de bord impose un fournisseur, en choisir un et laisser ses identifiants vides ou
     factices, puisque le hook remplace l'envoi. À vérifier dans le tableau de bord au moment de l'activation.
   - Attention : activer le phone provider ouvre `POST /auth/v1/otp` aux numéros de téléphone avec la clé anon
     publique (voir section 6).
6. **Réglages OTP** : Authentication > Providers > Phone et Authentication > Rate limits.
   - Expiration OTP SMS (`sms_otp_exp`) : ≤ 300 s, comme les 5 min du parcours actuel.
   - Longueur OTP SMS (`sms_otp_length`) : 6.
   - Intervalle minimal entre deux SMS pour un même utilisateur (`sms_max_frequency`) : ≥ 55 s.
   - Plafond d'envoi de SMS (`rate_limit_sms_sent`) : valeur basse, adaptée au budget AT.
   - `rate_limit_otp` et `rate_limit_verify` : abaissés (voir `docs/auth/email-otp-prerequis-supabase.md`).
7. **Test en sandbox AT** : poser temporairement `AT_USERNAME=sandbox` et la clé sandbox sur la fonction, déclencher
   un OTP téléphone vers un numéro de test enregistré dans le simulateur sandbox AT, vérifier dans les journaux de la
   fonction un « SMS accepté » avec numéro masqué, et qu'une requête non signée reçoit 401. Puis remettre le username
   live.
8. **Premier SMS réel en prod** : avec un numéro de test de l'équipe, sur chaque opérateur visé (Orange, MTN, Moov),
   vérifier la réception et l'expéditeur affiché. Surveiller le solde AT.
9. **Rollback** : désactiver le *Send SMS hook* dans Authentication > Hooks (Supabase revient à son fournisseur SMS
   configuré). Si le phone provider n'était pas activé avant, le désactiver aussi. La fonction peut rester déployée,
   inactive. Les secrets peuvent être retirés avec `supabase secrets unset`. Le parcours actuel
   (`/api/auth/send-otp`) n'est pas touché par le hook ni par son rollback.

## 4. Sender ID ATPR-0007370

- La demande de Sender ID « GWA » pour la Côte d'Ivoire est en revue chez AT.
- Tant qu'il n'est pas approuvé, **ne pas** poser `AT_SENDER_ID` : la fonction n'envoie pas `from` et AT utilise son
  expéditeur par défaut. Un `from` non approuvé peut faire rejeter le SMS (`InvalidSenderId`).
- Une fois approuvé : poser `AT_SENDER_ID` dans les secrets de la fonction (et côté Vercel pour le parcours actuel,
  si ce n'est pas déjà fait), puis refaire le test réel de l'étape 8.
- L'approbation peut être par opérateur : vérifier la réception chez Orange, MTN et Moov.

## 5. Changement côté front

**Aucun changement dans cette PR.** Les écrans utilisent déjà `/api/auth/send-otp` et `/api/auth/verify-otp`, qui
envoient le SMS par Africa's Talking côté serveur.

Passer le front à `supabase.auth.signInWithOtp({ phone })` puis `supabase.auth.verifyOtp({ phone, token, type: "sms" })`
**n'est pas un petit changement** :

- le parcours actuel crée ou retrouve le compte, gère l'inscription, la liaison d'un numéro à un compte existant, la
  fusion e-mail / téléphone, la destination après connexion et le calcul SCG dans `verify-otp` ;
- il applique ses propres limites Upstash et le repli e-mail de la PR #89 ;
- un appel direct depuis le navigateur à Supabase contournerait ces limites.

Il n'est donc pas fait, même derrière un drapeau. Si Yao veut un jour utiliser l'OTP téléphone Supabase, il faudra une
spec dédiée : routes serveur qui appellent GoTrue, conservation des limites et du repli e-mail, et décision sur la
création de comptes.

## 6. Points de vigilance

- **Appels directs** : si le phone provider est activé, n'importe qui peut demander un SMS avec la clé anon publique.
  Chaque SMS coûte de l'argent (SMS pumping). Les limites de l'étape 6 et un plafond de dépense AT sont
  indispensables avant toute activation.
- **Comptes en double** : un utilisateur créé par l'OTP téléphone Supabase est distinct d'un compte créé par le
  parcours actuel (e-mail synthétique lié au numéro). Tant que le front n'utilise pas Supabase pour le téléphone,
  laisser le phone provider désactivé évite ce risque.
- **Sandbox** : avec `AT_USERNAME=sandbox`, aucun SMS n'arrive sur un vrai téléphone.

## 7. Coûts et format des numéros

- **Coûts** : AT facture au SMS envoyé, par pays et par opérateur, depuis un solde prépayé. Le tarif exact pour la
  Côte d'Ivoire est celui du compte AT (non lu ici). Un message de plus de 160 caractères GSM-7 (70 avec caractères
  spéciaux) compte pour plusieurs SMS ; le message du hook tient dans un segment. L'enregistrement d'un Sender ID peut
  être facturé selon le pays : à confirmer auprès d'AT. Les Edge Functions et les hooks Supabase dépendent du plan
  Supabase.
- **Format +225** : depuis 2021, un numéro ivoirien compte 10 chiffres après +225, préfixe opérateur compris
  (ex. `+225 07 XX XX XX XX`). Supabase Auth stocke en général le numéro sans « + » ; le hook ajoute le « + ».
  Le parcours actuel normalise avec `formatPhoneE164` (`lib/auth/phone.ts`).
