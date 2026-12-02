import type { Metadata } from "next"
import { pageMetadata } from "@/lib/seo/metadata"

export const revalidate = 60

export const metadata: Metadata = pageMetadata({
  title: "Boutique",
  description: "Achète des produits agricoles directement auprès des producteurs, avec paiement protégé.",
  path: "/marketplace",
})

export default function MarketplaceLayout({ children }: { children: React.ReactNode }) {
  return children
}
