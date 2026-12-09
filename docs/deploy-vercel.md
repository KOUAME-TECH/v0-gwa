# Déploiement production Vercel via GitHub Actions

Workflow : [`.github/workflows/deploy-vercel-prod.yml`](../.github/workflows/deploy-vercel-prod.yml)

## Pourquoi

L'intégration Git de Vercel refuse de déployer ce repo : il appartient à une organisation GitHub
privée et le compte Vercel est sur le plan Hobby. Ce workflow déploie avec la CLI Vercel, en
s'authentifiant par un token Vercel, sans passer par l'intégration Git. Il reste dans les offres
gratuites (minutes GitHub Actions, plan Hobby).

## Prérequis (avant le premier lancement)

1. **Environnement GitHub `production` protégé** (Settings → Environments → `production`) :
   - **Required reviewers** : au moins une personne, idéalement différente de celle qui lance ;
   - **Deployment branches** : `main` uniquement.
   Au 09/12, l'API GitHub ne montre aucune règle de protection sur cet environnement (constat QA).
2. **Secrets de l'environnement `production`** :

   | Secret | Valeur |
   |---|---|
   | `VERCEL_TOKEN` | voir section « Token » |
   | `VERCEL_ORG_ID` | `team_KUeqdoY34PvZoLu9pZYo284N` |
   | `VERCEL_PROJECT_ID` | `prj_6rxrwGIg7IhfuprNGnecPl2mncoK` |

3. **Migrations** : vérifier que les migrations requises par le SHA à déployer sont appliquées en
   prod (comparer la liste `scripts/schema/` du résumé avec le registre des migrations).

## Token

- Token Vercel **limité à l'équipe `kouametech`** (pas de portée compte personnel ni autres équipes).
- **Expiration courte** ; rotation après usage ou à l'échéance.
- Saisie directe dans les secrets GitHub de l'environnement `production` : le token ne transite
  par aucun chat ni log.
- Portée et expiration **à confirmer par le Coordinator** (non vérifiables depuis le code).

## Garde-fous

- **Déclenchement manuel uniquement** (`workflow_dispatch`), entrées obligatoires :
  - `sha` : 40 caractères hexadécimaux (casse normalisée en minuscules) ;
  - `migrations_requises_appliquees` (booléen, défaut `false`) : le job refuse si la case n'est pas cochée.
- Le workflow doit être lancé **depuis la branche `main`** : sinon la définition du workflow
  elle-même pourrait venir d'une branche non revue.
- Le SHA doit être `main` ou un ancêtre de `origin/main` (`git merge-base --is-ancestor`),
  sinon le job échoue avant tout appel à Vercel. Un ancien commit de main, comme `ac9a091`,
  passe ce contrôle.
- `permissions: contents: read` uniquement ; `persist-credentials: false` sur le checkout.
- Un seul déploiement à la fois (`concurrency`, sans annulation du déploiement en cours).
- `environment: production` (voir « Prérequis »).
- Actions épinglées par SHA complet :
  - `actions/checkout` v7.0.1 → `3d3c42e5aac5ba805825da76410c181273ba90b1`
  - `actions/setup-node` v7.2.0 → `8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce`
- CLI Vercel épinglée : `vercel@59.26.0`.
- Node.js 22 : `package.json` n'a pas de champ `engines` et il n'y a pas de `.nvmrc`.
- **Release Sentry** : `SENTRY_RELEASE` est fixé au SHA validé pour le build et le déploiement.
  Sans cela, le plugin Sentry prend `GITHUB_SHA`, c'est-à-dire la tête de main au moment du
  lancement, qui diffère du SHA déployé lors d'un retour arrière.
- Secrets lus uniquement via `env`, jamais affichés : pas d'`echo` de secret, pas de `set -x`,
  pas de dump de `.vercel/`. Les sorties de `vercel pull`, `vercel deploy --json` et
  `vercel inspect` sont écrites dans `$RUNNER_TEMP` et non affichées dans les logs.

## Utilisation

1. Onglet Actions → « Deploy Vercel Production (CLI) » → *Run workflow*.
2. *Use workflow from* : `main`.
3. `sha` : le SHA complet validé par QA (ex. la tête de `main`).
4. Cocher « migrations requises appliquées » après vérification.
5. Un reviewer approuve l'environnement `production`.
6. Le résumé du run affiche le SHA déployé, l'URL et l'ID (`dpl_…`) du déploiement, et la liste
   des fichiers `scripts/schema/NNN_*.sql` présents au SHA (dont ceux ≥ 090).

Étapes exécutées : `vercel pull --yes --environment=production` → `vercel build --prod`
(respecte `installCommand: npm install --legacy-peer-deps` de `vercel.json`) →
`vercel deploy --prebuilt --prod --json`.

URL et ID sont lus avec `jq` dans la sortie JSON de `vercel deploy`. CLI 59.26.0 :
- sortie plate `{ "id": "dpl_…", "url": "https://…", … }` ;
- en mode non interactif « agent » : `{ "status": "ok", "deployment": { "id": …, "url": … } }`.

Le workflow lit `.deployment.url // .url` et `.deployment.id // .id`, et échoue si l'un des deux
est vide. `vercel inspect <url> --json` ne sert plus qu'à lire l'état (`readyState`).

## Retour arrière (rollback) — un seul chemin

Relancer **ce même workflow** avec le SHA précédent validé, par exemple
`ac9a0913a6753f042676ea061b53f394b950e1ba` (version servie en prod au 09/12).
`ac9a091` est un ancêtre de main (vérifié : merge-base de `ac9a091` et main = `ac9a091`),
donc le contrôle d'ancêtre l'accepte sans modification.

1. Actions → « Deploy Vercel Production (CLI) » → *Run workflow*, depuis `main`.
2. `sha` = SHA précédent complet.
3. Cocher « migrations requises appliquées » : un ancien code reste compatible avec une base
   plus récente seulement si les migrations appliquées sont additives (ex. ac9a091 n'appelle pas
   la RPC de la 091).
4. Approbation par un reviewer.

L'ancien `.github/workflows/vercel-production.yml` est supprimé par cette PR (récupérable dans
l'historique git) : il n'existe plus d'autre chemin de déploiement production par Actions.
