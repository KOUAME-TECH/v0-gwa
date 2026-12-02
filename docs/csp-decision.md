# CSP : pourquoi `'unsafe-inline'` est conservé (2 décembre 2026)

Décision validée par Yao. Ce qui change dans la PR : `connect-src` est restreint à ce que le **navigateur** appelle vraiment
(`'self'`, Supabase https/wss, OneSignal, Sentry). Retirés : `api.openai.com`, `api.groq.com`, `*.vercel.app`, `*.upstash.io`,
`api.open-meteo.com`, `nominatim.openstreetmap.org`, `*.geniuspay.ci`.

## Pourquoi pas de nonce

- Un nonce exige un **rendu dynamique de chaque page** (Next injecte le nonce au rendu serveur). On perd le cache 60 s
  (`revalidate`) de `/marketplace` et `/produit/[id]` et l'ISR du sitemap, et on ajoute une exécution serveur par visite :
  contraire à l'objectif de performance de la PR 2 (LCP 3G).
- Le SRI expérimental de Next ne couvre pas les scripts inline de flight data ni `experimental.inlineCss: true`.
- Le SDK OneSignal injecte du style en ligne.
- `'unsafe-eval'` reste interdit (test `security-headers`).

Piste suivante, hors de cette PR : nonce uniquement sur les routes dynamiques déjà `no-store`, après mesure.

## GeniusPay

Aucun appel navigateur : `lib/payment/checkout-navigation.ts` ne fait qu'extraire l'URL puis le navigateur est **redirigé**
(`window.location`). Pas de `fetch`, d'iframe ni de SDK vers `geniuspay.ci` / `pay.genius.ci` dans `app/`, `components/`, `hooks/`, `lib/`
(hors routes `app/api`, côté serveur). Une navigation de page n'est pas filtrée par `connect-src`.
