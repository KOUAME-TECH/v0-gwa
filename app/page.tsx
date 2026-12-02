import type { Metadata } from "next"
import HomeFeed from "./home-feed"
import { pageMetadata } from "@/lib/seo/metadata"
import { SITE_DESCRIPTION, SITE_NAME, SITE_URL } from "@/lib/seo/site"

export const metadata: Metadata = pageMetadata({
  title: "Marketplace agricole — producteurs, coopératives, acheteurs",
  description: SITE_DESCRIPTION,
  path: "/",
})

const organizationJsonLd = {
  "@context": "https://schema.org",
  "@type": "Organization",
  name: SITE_NAME,
  url: SITE_URL,
  logo: `${SITE_URL}/icon-512.png`,
  description: SITE_DESCRIPTION,
  areaServed: ["CI", "GH", "NG", "CM"],
}

export default function HomePage() {
  return (
    <>
      <script
        type="application/ld+json"
        // JSON statique construit côté serveur : aucune donnée utilisateur.
        dangerouslySetInnerHTML={{ __html: JSON.stringify(organizationJsonLd) }}
      />
      <HomeFeed />
    </>
  )
}
