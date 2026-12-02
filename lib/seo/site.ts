/**
 * Référentiel SEO du site public (robots, sitemap, canonical, Open Graph).
 * Une seule base : le domaine canonique de production.
 */
import { PRIVATE_ROUTE_PREFIXES } from "@/lib/routes/private-prefixes.mjs"

export const SITE_URL = "https://mygwa.org"
export const SITE_NAME = "GWA"
export const SITE_TAGLINE = "Marketplace agricole"
export const SITE_DESCRIPTION =
  "GWA relie producteurs, coopératives et acheteurs de produits agricoles en Côte d’Ivoire et en Afrique de l’Ouest. Paiement protégé, score de confiance et aide en audio."
export const OG_IMAGE = { url: "/og-image.png", width: 1200, height: 630, alt: "GWA — Marketplace agricole" }

/** Pages publiques indexables (pas de session, pas de donnée personnelle). */
export const PUBLIC_SITEMAP_PATHS: { path: string; changeFrequency: "hourly" | "daily" | "weekly" | "monthly"; priority: number }[] = [
  { path: "/", changeFrequency: "hourly", priority: 1 },
  { path: "/marketplace", changeFrequency: "hourly", priority: 0.9 },
  { path: "/agriculture", changeFrequency: "daily", priority: 0.7 },
  { path: "/cooperatives", changeFrequency: "weekly", priority: 0.6 },
  { path: "/offres-groupees", changeFrequency: "weekly", priority: 0.5 },
  { path: "/aide", changeFrequency: "monthly", priority: 0.5 },
  { path: "/contact", changeFrequency: "monthly", priority: 0.4 },
  { path: "/download", changeFrequency: "monthly", priority: 0.4 },
  { path: "/conditions", changeFrequency: "monthly", priority: 0.2 },
  { path: "/confidentialite", changeFrequency: "monthly", priority: 0.2 },
]

/**
 * Chemins jamais explorés : pages privées (même liste que Cache-Control no-store), API, outils.
 * /auth est exclu de la liste : ces pages portent `noindex`, que Google ne lit que si elles
 * restent explorables.
 */
const PRIVATE_DISALLOWED = PRIVATE_ROUTE_PREFIXES.filter((p) => p !== "/auth")

export const ROBOTS_DISALLOW: string[] = [
  ...PRIVATE_DISALLOWED.map((p) => `${p}/`),
  ...PRIVATE_DISALLOWED,
  "/api/",
  "/dev/",
  "/post/",
]

export function absoluteUrl(path: string): string {
  return new URL(path, SITE_URL).toString()
}
