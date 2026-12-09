# Déploiement production Vercel via GitHub Actions

Workflow : [`.github/workflows/deploy-vercel-prod.yml`](../.github/workflows/deploy-vercel-prod.yml)

## Pourquoi

L'intégration Git de Vercel refuse de déployer ce repo : il appartient à une organisation GitHub
privée et le compte Vercel est sur le plan Hobby. Ce workflow déploie avec la CLI Vercel, en
s'authentifiant par un token Vercel, sans passer par l'intégration Git. Il reste dans les offres
gratuites (minutes GitHub Actions, plan Hobby).

## Garde-fous

- **Déclenchement manuel uniquement** (`workflow_dispatch`), avec une entrée obligatoire `sha`.
- `sha` doit faire exactement 40 caractères hexadécimaux (la casse est normalisée en minuscules).
- Le workflow doit être lancé **depuis la branche `main`** : sinon la définition du workflow
  elle-même pourrait venir d'une branche non revue.
- Le SHA doit être `main` ou un ancêtre de `origin/main` (`git merge-base --is-ancestor`),
  sinon le job échoue avant tout appel à Vercel.
- `permissions: contents: read` uniquement ; `persist-credentials: false` sur le checkout.
- Un seul déploiement à la fois (`concurrency`, sans annulation du déploiement en cours).
- `environment: production` : à protéger par des **reviewers requis** (voir ci-dessous).
- Actions épinglées par SHA complet :
  - `actions/checkout` v7.0.1 → `3d3c42e5aac5ba805825da76410c181273ba90b1`
  - `actions/setup-node` v7.2.0 → `8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce`
- CLI Vercel épinglée : `vercel@59.26.0` (dernier correctif de la branche 59.x déjà utilisée
  par l'ancien workflow).
- Node.js 22 : `package.json` n'a pas de champ `engines` et il n'y a pas de `.nvmrc` ;
  22 est la version de l'ancien workflow et celle de `@types/node` (`^22`).
- Secrets lus uniquement via `env`, jamais affichés : pas d'`echo` de secret, pas de `set -x`,
  pas de dump de `.vercel/`. Les sorties de `vercel pull`, `vercel deploy` et `vercel inspect`
  sont écrites dans `$RUNNER_TEMP` et non affichées dans les logs.

## Secrets attendus (environnement GitHub `production`)

| Secret | Valeur |
|---|---|
| `VERCEL_TOKEN` | Token Vercel scopé à l'équipe `kouametech`, expiration courte |
| `VERCEL_ORG_ID` | `team_KUeqdoY34PvZoLu9pZYo284N` |
| `VERCEL_PROJECT_ID` | `prj_6rxrwGIg7IhfuprNGnecPl2mncoK` |

Le token ne doit transiter par aucun chat ni log : saisie directe dans les secrets GitHub.

## Configuration requise de l'environnement `production`

Settings → Environments → `production` :
- **Required reviewers** : au moins une personne (idéalement différente de celle qui lance) ;
- **Deployment branches** : `main` uniquement.

## Utilisation

1. Onglet Actions → « Deploy Vercel Production (CLI) » → *Run workflow*.
2. *Use workflow from* : `main`.
3. `sha` : le SHA complet validé par QA (ex. la tête de `main`).
4. Un reviewer approuve l'environnement `production`.
5. Le résumé du run affiche le SHA déployé, l'URL et l'ID (`dpl_…`) du déploiement.

Étapes exécutées : `vercel pull --yes --environment=production` → `vercel build --prod`
(respecte `installCommand: npm install --legacy-peer-deps` de `vercel.json`) →
`vercel deploy --prebuilt --prod` → `vercel inspect <url> --json`.

## Ancien workflow

`.github/workflows/vercel-production.yml` existe toujours sur `main`. Il est aussi en
`workflow_dispatch`, mais sans entrée `sha`, sans contrôle d'ancêtre, sans `environment`,
sans `permissions`, avec des actions non épinglées et `cancel-in-progress: true`.
Ne pas l'utiliser pour la production ; sa suppression ou sa mise en conformité est à décider
dans une PR séparée.
