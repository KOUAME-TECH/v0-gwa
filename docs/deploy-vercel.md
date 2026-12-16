# Déploiement production Vercel via GitHub Actions

Workflow : [`.github/workflows/deploy-vercel-prod.yml`](../.github/workflows/deploy-vercel-prod.yml)

## Pourquoi

L'intégration Git de Vercel refuse de déployer ce repo : il appartient à une organisation GitHub
privée et le compte Vercel est sur le plan Hobby. Ce workflow déploie avec la CLI Vercel, en
s'authentifiant par un token Vercel, sans passer par l'intégration Git.

## Protections en place

Le repo est **public** : les **reviewers requis** (required reviewers) des environments GitHub
sont donc disponibles.
**Recommandation : configurer au moins un required reviewer sur l'environment `production`.**
Le job attendrait alors l'approbation de ce reviewer avant de lire les secrets d'environment et
de déployer, ce qui ajoute une seconde validation par une autre personne.
Tant que ce reviewer n'est pas configuré, les protections en place sont :

1. **Lancement manuel** (`workflow_dispatch`) par une personne qui a le droit `write` sur le repo.
2. **Liste blanche codée en dur** : `github.actor == 'MYSTERE-arch'` **et**
   `github.triggering_actor == 'MYSTERE-arch'`, au niveau du job (`if:`) et dans une étape qui
   échoue explicitement. `triggering_actor` est la personne qui a déclenché la tentative en cours,
   relance d'un run comprise : relancer un run ne permet donc pas de contourner la liste.
   **Modifier cette liste passe par une PR revue.** Elle complète les reviewers requis, sans les remplacer.
3. **Branche `main` seule** : `if: github.ref == 'refs/heads/main'` au niveau du job, plus le même
   contrôle en étape. La définition du workflow exécutée vient donc de `main`.
4. **Contrôle d'ancêtre** : le SHA doit être `main` ou un ancêtre de `origin/main`
   (`git merge-base --is-ancestor`), sinon le job échoue avant tout appel à Vercel.
5. **Case de confirmation des migrations** : `migrations_requises_appliquees` doit être cochée.

Limite connue : tant qu'aucun required reviewer n'est configuré sur l'environment `production`,
il n'y a pas de seconde validation par une autre personne. La liste blanche limite seulement qui
peut lancer.

## Prérequis (avant le premier lancement)

1. **Secrets de l'environment GitHub `production`** (pas des secrets de repo) :

   | Secret | Valeur |
   |---|---|
   | `VERCEL_TOKEN` | voir section « Token » |
   | `VERCEL_ORG_ID` | `team_KUeqdoY34PvZoLu9pZYo284N` |
   | `VERCEL_PROJECT_ID` | `prj_6rxrwGIg7IhfuprNGnecPl2mncoK` |

   Le job déclare `environment: production` et lit `secrets.VERCEL_*`. Les noms d'environment sont
   insensibles à la casse (`Production` existe déjà dans le repo).
   Si un des trois secrets est vide, l'étape « Récupérer la configuration » échoue explicitement.

   Disponibilité selon la doc GitHub : le repo est **public**, donc les environments, les secrets
   d'environment et les **reviewers requis** sont disponibles.
   Si le repo redevenait **privé**, pour une organisation :
   - **Free** : environments et secrets d'environment non disponibles (réservés aux repos publics).
     Les secrets d'environment seraient alors ignorés.
   - **Team** : environments et secrets d'environment disponibles ; reviewers requis non disponibles.
   Le plan de l'organisation est à confirmer par le Coordinator. Si les secrets d'environment ne
   sont pas disponibles, c'est bloquant : ne pas basculer vers des secrets de repo sans décision.
2. **Migrations** : vérifier que les migrations requises par le SHA à déployer sont appliquées en
   prod (comparer la liste `scripts/schema/` du résumé avec le registre des migrations).

## Token

- Token Vercel **limité à l'équipe `kouametech`** (pas de portée compte personnel ni autres équipes).
- Stocké **uniquement** comme secret de l'environment `production` (`VERCEL_TOKEN`).
- Saisie directe dans les secrets GitHub : le token ne transite par aucun chat ni log.
- Portée **à confirmer par le Coordinator** (non vérifiable depuis le code).

### Rotation à J+30

| Élément | Valeur |
|---|---|
| Nom | gh-actions-v0-gwa-prod |
| Portée | équipe Vercel KOUAME TECH (kouametech) |
| Stockage | secret de l'environment GitHub « Production », pas au niveau du repo (le repo n'a aucun secret) |
| Date de création | 16/12/2026 vers 14:31 (heure d'Abidjan, UTC+0) |
| Date d'expiration | 15/01/2027 |
| Prochaine rotation | au plus tard le 15/01/2027 |
| Responsable | GWA Super App Coordinator |

Ne noter ici que des dates et un nom de responsable, jamais la valeur du token.

Procédure :
1. Créer un nouveau token Vercel limité à l'équipe `kouametech`, expiration ≤ 30 jours.
2. Remplacer la valeur du secret `VERCEL_TOKEN` de l'environment `production`.
3. Révoquer l'ancien token dans Vercel.
4. Mettre à jour ce tableau (via PR) : date de création, date d'expiration, prochaine rotation et responsable.
5. Au prochain déploiement prévu, vérifier que le run passe l'étape `vercel pull`.

## Garde-fous

- **Déclenchement manuel uniquement** (`workflow_dispatch`), entrées obligatoires :
  - `sha` : 40 caractères hexadécimaux (casse normalisée en minuscules) ;
  - `migrations_requises_appliquees` (booléen, défaut `false`) : le job refuse si la case n'est pas cochée.
- `permissions: contents: read` uniquement ; `persist-credentials: false` sur le checkout.
- Un seul déploiement à la fois (`concurrency: deploy-vercel-prod`, `cancel-in-progress: false`).
- `environment: production` pour lire les secrets d'environment (reviewers requis recommandés, voir « Protections en place »).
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

1. Se connecter en tant que `MYSTERE-arch`.
2. Onglet Actions → « Deploy Vercel Production (CLI) » → *Run workflow*.
3. *Use workflow from* : `main`.
4. `sha` : le SHA complet validé par QA (ex. la tête de `main`).
5. Cocher « migrations requises appliquées » après vérification.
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

1. Actions → « Deploy Vercel Production (CLI) » → *Run workflow*, depuis `main`, en tant que `MYSTERE-arch`.
2. `sha` = SHA précédent complet.
3. Cocher « migrations requises appliquées » : un ancien code reste compatible avec une base
   plus récente seulement si les migrations appliquées sont additives (ex. ac9a091 n'appelle pas
   la RPC de la 091).

L'ancien `.github/workflows/vercel-production.yml` est supprimé par cette PR (récupérable dans
l'historique git) : il n'existe plus d'autre chemin de déploiement production par Actions.

## Couper le redéploiement automatique de la production par l'intégration Git (proposition, non activée)

**Constat (Coordinator, 16/12/2026)** : contrairement à ce que supposait la PR #91 (section « Pourquoi »),
l'intégration Git de Vercel redéploie la production à chaque merge sur `main`. Le 16/12, `main` 4d350e6 a été
déployé en prod à 14:20 (Abidjan) par `vercel[bot]`, sans passer par le workflow manuel. Le workflow
`deploy-vercel-prod.yml` ne suffit donc pas à maîtriser ce qui part en prod.

**Rien n'est activé par cette PR** : `vercel.json` n'est pas modifié et aucun réglage Vercel n'est changé.
Les options ci-dessous sont à décider par le Coordinator (et Yao si un réglage projet doit changer).

### Option A — `vercel.json` : désactiver les déploiements Git de `main`

Ajouter dans `vercel.json` (en gardant les clés existantes : `framework`, `installCommand`, `regions`, `headers`) :

```json
{
  "git": {
    "deploymentEnabled": {
      "main": false
    }
  }
}
```

- `main` : plus aucun déploiement créé par l'intégration Git lors d'un push/merge sur `main`.
- Les autres branches (PR) ne sont pas citées, donc leurs previews continuent (valeur par défaut : activé).
- Effet dès le merge du commit qui ajoute la clé, puisque Vercel lit le `vercel.json` du commit poussé.
  La production ne serait alors déployée que par le workflow manuel (CLI) ou par « Promote »/« Redeploy » dans Vercel.
- Variante liste blanche : `"deploymentEnabled": { "*": false, "preview-*": true }` n'autorise que les branches
  nommées `preview-*` ; inutile ici si seules les previews de PR doivent rester.

### Option B — `vercel.json` : `ignoreCommand` qui ignore `main`

```json
{
  "ignoreCommand": "if [ \"$VERCEL_ENV\" = \"production\" ]; then exit 0; else exit 1; fi"
}
```

- Convention Vercel : code de sortie `0` = build ignoré (déploiement annulé), `1` = build effectué.
- En production (`VERCEL_ENV=production`, donc `main`), le build est ignoré ; en preview (`VERCEL_ENV=preview`),
  il continue. Équivalent par branche : `[ \"$VERCEL_GIT_COMMIT_REF\" = \"main\" ]`.
- Le déploiement apparaît alors comme « Ignored » / « Canceled » dans Vercel.
- Même remarque : prend effet dès le merge.

### Option C — réglage projet « Ignored Build Step » (sans fichier)

Dans Vercel : Project → Settings → Git → **Ignored Build Step**. On y choisit un comportement prédéfini ou une
commande personnalisée, par exemple `if [ "$VERCEL_ENV" = "production" ]; then exit 0; else exit 1; fi`
(même convention : `0` ignore, `1` construit). Avantage : rien dans le repo, réversible dans le dashboard.
Inconvénient : réglage invisible dans le code, à tracer dans ce document s'il est activé.

Autre réglage projet possible : Settings → Git → branche de production, ou déconnecter l'intégration Git ;
plus radical, déconseillé sans décision explicite.

### Points à vérifier avant activation

1. Le déploiement CLI du workflow (`vercel pull --environment=production` puis `vercel build --prod` sur le runner)
   ne doit pas être bloqué par l'option retenue. `git.deploymentEnabled` ne concerne que l'intégration Git ;
   `ignoreCommand` est exécuté par Vercel au moment du build, y compris potentiellement pour un build CLI :
   à tester sur un déploiement de preview avant de compter dessus pour un retour arrière.
2. Vérifier après activation qu'un merge sur `main` ne crée plus de déploiement Production, et qu'une PR crée
   toujours sa preview.
3. Si `main` n'est plus déployé automatiquement, chaque mise en prod passe par le workflow manuel et ses garde-fous.
