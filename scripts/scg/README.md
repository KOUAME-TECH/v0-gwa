# Proposition — recalcul 5C en masse (lecture / dry-run par défaut)

Date de cette révision : 2 décembre 2026, 10:36 (heure d’Abidjan, UTC+0).
Moteur : `main` `24d3f3a` (worktree `/workspace/wt-scgfixb`). `lib/scg/engine.ts`, `five-c.ts`, `persist.ts` et `aggregate.ts` sont identiques à `0bd3145` ; `#74` ajoute `lib/scg/cooldown.ts` et bride `POST /api/scg/calculate`.
Rien n’a été exécuté en écriture. Pas d’appel à `POST /api/scg/calculate`. Pas de push, pas de PR.

## 1. Outils existants (à 24d3f3a)

Il n’existe **pas** de RPC SQL de calcul ni de route admin d’écriture en masse. Le total vient du moteur TypeScript.

| Pièce | Rôle | Dry-run ? |
|---|---|---|
| `lib/scg/five-c.ts` + `lib/scg/engine.ts` | Moteur pur (`computeFiveC` / `calculateSCG`) | Oui (aucun I/O) |
| `lib/scg/aggregate.ts` | `aggregateProducerData` → RPC `public.scg_5c_inputs(uuid)` (085, `service_role`, lecture) | Oui (lecture) |
| `lib/scg/cooldown.ts` | `scgNextAllowedAt` : dernier snapshot `5c-v1` de moins de 24 h | n/a |
| `lib/scg/persist.ts` | `persistScgResult` : INSERT `scg_scores` + UPDATE `profiles.scg_*` | Non |
| `app/api/scg/calculate/route.ts` | POST 1 profil ; rate limit + cooldown 24 h (#74) ; écrit si autorisé | Non |
| `app/api/admin/scg/route.ts` | GET seulement | n/a |
| `scripts/scg/dry-run-5c.sql.mjs` | SQL lecture seule des *entrées* 5C, pas du score | Oui, entrées seulement |

## 2. Script proposé — exclusions par défaut

`recalc-5c.mjs` — à lancer depuis un worktree `24d3f3a` (il charge `lib/scg/cooldown.ts`) :

```bash
# Dry-run (défaut) : calcule uniquement les profils non exclus, écrit un JSON local. N’écrit pas en base.
node /workspace/gsac-notes/scg-recalc/recalc-5c.mjs \
  --worktree /workspace/wt-scgfixb \
  --dry-run

# Écriture : REFUSÉ tant que RECALC_APPLY=YES et --apply et --i-understand-prod-write
# ne sont pas tous présents. Encore soumis au go écrit de Yao. Ne pas lancer aujourd’hui.
# persistScgResult n’est appelé que pour les profils non exclus.
```

Les trois règles sont toujours évaluées (un profil peut avoir plusieurs motifs ; tous sont consignés). Le moteur n’est **pas** appelé sur un profil sauté : aucun score inventé, le score actuel est conservé.

1. **Cooldown** — même règle que `#74` / `scgNextAllowedAt` : on saute si et seulement si la **dernière** ligne `scg_scores` a `model_version = '5c-v1'` et `created_at + 24 h > now`. Un `5c-v1` plus ancien, ou un dernier snapshot `v1`, n’est pas bloqué.
2. **Comptes suspendus** — `profiles.is_suspended` : exclus, score actuel conservé.
3. **Acheteurs sans vente** — pas de score vendeur. Définition **schéma**, pas le filtre « ventes livrées » de `scg_5c_inputs` :

```sql
-- Acheteur sans vente = rôle acheteur ET aucune commande en tant que vendeur
-- (public.orders.seller_id, tous les statuts : draft, pending, cancelled, delivered, …).
SELECT p.id
FROM public.profiles p
WHERE p.user_type = 'acheteur'
  AND NOT EXISTS (
    SELECT 1 FROM public.orders o WHERE o.seller_id = p.id
  );
```

`user_type` est contraint à `producteur | artisan | transformateur | acheteur | cooperative | entreprise` (`scripts/schema/001_create_tables.sql`). `orders.seller_id` est obligatoire (`NOT NULL`).

Ce n’est pas équivalent *en théorie* à `orders_completed = 0 AND gmv_12m_fcfa = 0` dans `scg_5c_inputs` (qui ne compte que les commandes `delivered`/`completed`, hors brouillon, hors auto-achat et comptes liés). Au snapshot prod du 02/12/2026, les deux définitions coïncident : aucun `acheteur` n’a la moindre ligne `orders.seller_id`.

`--apply` n’appelle `persistScgResult` que pour les profils non exclus. Sortie : identifiants tronqués, pas d’email ni de téléphone.

Un dry-run v2 **sans** clé service_role (SELECT MCP + moteur local) est dans `dryrun-v2-code.md`.

## 3. Formule

`score_total = round( Σ (c_pilier × poids%) / 10 )`, piliers 0–100, total 0–1000.
Poids : Caractère 25, Capacité 25, Capital 15, Collatéral 20, Conditions 15.
Ce n’est **pas** la somme brute des `c_*`.

## 4. Bridage /scg

Voir `throttle-proposal.md`. En `24d3f3a` (#74), la route calcule déjà un cooldown 24 h et un rate limit ; le script de masse doit les respecter aussi (règle 1 ci-dessus).

## 5. Rollback

Voir `rollback-proposal.sql` (proposition, **ne pas exécuter**). Après un `--apply` limité aux profils non exclus, seules ces lignes nouvelles sont à retirer ; les profils sautés n’ont pas été écrits.

## 6. Badge « debut »

« debut » est le défaut d’INSERT 084/086, pas un palier du moteur 5C. Après un vrai calcul, `getBadge()` pose `insuffisant` (0–199), `debutant` (200–399), etc.
