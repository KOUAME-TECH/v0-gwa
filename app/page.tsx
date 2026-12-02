import type { Metadata } from "next"
import HomeFeed from "./home-feed"
import { HomeFirstCardView } from "@/components/feed/home-first-card"
import { getHomeFirstCard } from "@/lib/catalog/home-first-card"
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

// Page rendue côté serveur et revalidée chaque minute (1re carte du fil dans le HTML).
export const revalidate = 60

export default async function HomePage() {
  const firstCard = await getHomeFirstCard()
  return (
    <>
      <script
        type="application/ld+json"
        // JSON statique construit côté serveur : aucune donnée utilisateur.
        dangerouslySetInnerHTML={{ __html: JSON.stringify(organizationJsonLd) }}
      />
      <HomeFeed serverFirstCard={firstCard ? <HomeFirstCardView card={firstCard} /> : null} />
    </>
  )
}
