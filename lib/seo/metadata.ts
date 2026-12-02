import type { Metadata } from "next"
import { OG_IMAGE, SITE_NAME } from "@/lib/seo/site"

type PageMetadataInput = {
  /** Titre court de la page ; le gabarit racine ajoute « · GWA ». */
  title: string
  description?: string
  /** Chemin canonique (ex. "/aide"). Absent pour les pages privées. */
  path?: string
  /** Pages d’authentification et pages privées : jamais indexées. */
  noindex?: boolean
}

/** Métadonnées d’une page : titre, description, canonical, Open Graph, Twitter, robots. */
export function pageMetadata({ title, description, path, noindex }: PageMetadataInput): Metadata {
  const meta: Metadata = { title }
  if (description) meta.description = description
  if (path) {
    meta.alternates = { canonical: path }
    meta.openGraph = {
      type: "website",
      siteName: SITE_NAME,
      locale: "fr_CI",
      url: path,
      title: `${title} · ${SITE_NAME}`,
      ...(description ? { description } : {}),
      images: [OG_IMAGE],
    }
    meta.twitter = {
      card: "summary_large_image",
      title: `${title} · ${SITE_NAME}`,
      ...(description ? { description } : {}),
      images: [OG_IMAGE.url],
    }
  }
  if (noindex) {
    meta.robots = { index: false, follow: false, googleBot: { index: false, follow: false } }
  }
  return meta
}
