# OTP e-mail — prérequis de configuration Supabase Auth (hors code)

Statut : **à appliquer par un humain dans le tableau de bord Supabase (projet prod), après go**. Cette PR ne modifie
aucune configuration ni aucune donnée de production.

## Pourquoi ce document
Le parcours GWA (`POST /api/auth/email-otp` puis `POST /api/auth/email-otp/verify`) impose ses propres limites :
délai de 60 s, 5 envois par heure, plafond par IP, 5 essais par 600 s puis blocage, expiration à 600 s, réponses
identiques que le compte existe ou non. **La clé anon est publique** : n'importe qui peut appeler directement
`supabase.auth.signInWithOtp` (`POST /auth/v1/otp`) et `supabase.auth.verifyOtp` (`POST /auth/v1/verify`) sans passer
par ces routes. Le code GWA ne peut pas l'empêcher tant que les codes sont émis par Supabase. Ce qui protège alors
le service, ce sont les **réglages du service Auth**.

Cette exposition n'est pas créée par la PR : le fournisseur e-mail est déjà activé (connexion par mot de passe,
mot de passe oublié), donc `/otp` et `/verify` répondent déjà aujourd'hui avec la clé anon.

## Réglages requis (Authentication > Rate limits / Providers > Email)
| Réglage (nom API de gestion) | Valeur demandée | Rôle |
|---|---|---|
| Email OTP Expiration (`mailer_otp_exp`) | **≤ 600 s** | même durée de vie que la limite applicative |
| Email OTP Length (`mailer_otp_length`) | **6** | doit être égal à `EMAIL_OTP_LENGTH` |
| Minimum interval between emails per user (`smtp_max_frequency`) | **60 s** | délai par e-mail, aussi sur l'appel direct |
| Rate limit for sending emails (`rate_limit_email_sent`) | valeur basse adaptée au SMTP (SMTP personnalisé conseillé) | plafond global d'envois |
| Rate limit for sign-ups and sign-ins / OTP (`rate_limit_otp`) | abaisser (ex. 10 par 5 min et par IP) | plafond direct de `/otp` |
| Rate limit for token verifications (`rate_limit_verify`) | abaisser (ex. 10 par 5 min et par IP) | limite la force brute directe de `/verify` |
| Allow new users to sign up | vérifier : un appel direct avec `shouldCreateUser: true` crée un compte si l'inscription est ouverte | à arbitrer avec le parcours d'inscription |

Les valeurs exactes en prod n'ont pas été lues (aucun outil de lecture de la config Auth disponible). Elles sont à
vérifier dans le tableau de bord avant la mise en production de la PR.

## Pourquoi les codes ne sont pas encore émis par le serveur dans cette PR
- **Le contournement reste ouvert même avec des codes applicatifs.** `POST /auth/v1/otp` est servi par le fournisseur
  e-mail de Supabase, qui doit rester activé pour la connexion par mot de passe et « mot de passe oublié ». Supabase n'a
  pas de réglage qui coupe le seul OTP / magic link e-mail. Émettre nos propres codes ne ferme donc pas l'appel direct :
  il faut en plus un changement de config Supabase (Send Email Hook ou CAPTCHA, voir plus bas).
- **Aucun canal e-mail d'authentification dans le dépôt.** Le seul envoi d'e-mails est `lib/email/agentmail.ts`
  (boîte de contact), sans gabarit transactionnel, sans SPF/DKIM vérifiés pour l'auth et sans test d'envoi réel autorisé.
  Envoyer des codes de connexion par ce canal sans validation de délivrabilité risque de bloquer les connexions.

Conclusion : correction impossible côté code seul. Les réglages ci-dessus sont des **prérequis de mise en production**
pour Yao, et le contournement est un **risque résiduel, accepté tant que l'option 2 (Send Email Hook, recommandée par la
QA) ou l'option 3 n'est pas en place**. L'option 1 seule ne ferme rien.

## Limites des limites GoTrue par IP
- `rate_limit_otp` et `rate_limit_verify` fonctionnent par seau à jetons : des rafales jusqu'à la valeur du réglage
  (30 par défaut) sont possibles, et ces limites se contournent en faisant tourner les IP.
- Le serveur Next appelle GoTrue depuis sa propre IP de sortie. Les vérifications qui passent par
  `POST /api/auth/email-otp/verify` partagent donc ce quota par IP avec tous les utilisateurs, et avec un éventuel
  appel direct venant de la même IP. Un réglage trop bas peut bloquer des vérifications légitimes.

## Risque résiduel (acceptation écrite de Yao requise avant mise en prod)
| Risque | Ce qui le borne aujourd'hui | Fermé par |
|---|---|---|
| Envoi de codes en masse via `/auth/v1/otp` direct | `smtp_max_frequency` 60 s, `rate_limit_otp`, `rate_limit_email_sent` (réglages Supabase) | option 2 (ou 3) ; l'option 1 seule ne ferme rien |
| Force brute directe de `/auth/v1/verify` (hors 5 essais applicatifs) | `rate_limit_verify` par IP, code à 6 chiffres, expiration ≤ 600 s | option 2 ou 4 ; l'option 1 seule ne ferme rien |
| Code valable plus de 600 s par l'appel direct | `mailer_otp_exp` ≤ 600 s | réglage seul |
| Création de compte via `shouldCreateUser: true` direct | « Allow new users to sign up » (déjà le cas pour l'inscription par mot de passe) | hors périmètre |

## Autres prérequis de déploiement (relevés par la QA, à faire par Yao)
- SMTP personnalisé configuré (le SMTP intégré de Supabase est limité à 2 e-mails par heure).
- Gabarit « Magic Link » contenant `{{ .Token }}` (sinon l'e-mail ne contient pas le code).
- Code e-mail à 6 chiffres et expiration OTP ≤ 600 s (tableau ci-dessus).
- Upstash configuré en prod (`UPSTASH_REDIS_REST_URL` / `_TOKEN`) : sans lui, les routes répondent 503 avant tout envoi.
- `NEXT_PUBLIC_SITE_URL` défini en prod (sinon repli sur la constante `https://mygwa.org`).
- Redirect URLs Supabase sans joker (`https://mygwa.org/auth/callback` exact).
- Aucun test avec envoi réel sans go écrit de Yao.

## Pour fermer complètement le contournement (options, chacune demande un go)
1. **Codes applicatifs (seule, cette option ne ferme rien : voir plus haut)** : le serveur émet et vérifie lui-même le code (haché dans Redis, comme l'OTP SMS de
   `lib/auth/otp-store.ts`), l'envoie par un service d'e-mail transactionnel, puis crée la session côté serveur
   (`auth.admin.generateLink({ type: "magiclink" })` puis `verifyOtp({ token_hash })`, comme `app/api/auth/verify-otp`).
   Prérequis : un fournisseur d'e-mail transactionnel (le module AgentMail actuel sert au contact, pas à l'auth).
2. **Send Email Hook (recommandé par la QA)** : un hook qui reçoit tous les e-mails d'auth, y compris ceux déclenchés par un appel direct, et peut n'envoyer les magic links / OTP que s'ils viennent du serveur (secret partagé) ; les autres e-mails (inscription, récupération) doivent être relayés. Détail : qui refuse les e-mails `magiclink` / OTP non demandés par le serveur. Attention : avec
   ce hook, Supabase n'envoie plus aucun e-mail lui-même (inscription, récupération) ; le hook doit tous les envoyer.
3. **CAPTCHA Auth** (Turnstile ou hCaptcha), utile en complément : freine l'automatisation de `/otp` mais peut être résolu ou relayé, ne protège pas `/verify`, et touche la connexion par mot de passe, l'inscription et Google. Impose un jeton CAPTCHA sur `/otp`, et aussi sur les connexions par mot de
   passe et l'inscription ; tous les parcours doivent alors transmettre le jeton.
4. **Custom Access Token Hook** : refuser l'émission d'une session OTP sans autorisation préalable posée par la route
   serveur. Demande une migration et une modification du parcours SMS (qui crée aussi des sessions par `verifyOtp`).

Recommandation : appliquer le tableau ci-dessus avant la mise en production, puis l'option 2 (Send Email Hook,
recommandée par la QA). L'acceptation écrite du risque résiduel par Yao reste requise.
