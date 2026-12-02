import type { Metadata } from "next"
import { pageMetadata } from "@/lib/seo/metadata"

export const revalidate = 60

// /shop sert le même contenu que /marketplace : le canonical évite le doublon.
export const metadata: Metadata = pageMetadata({
  title: "Boutique",
  description: "Achète des produits agricoles directement auprès des producteurs, avec paiement protégé.",
  path: "/marketplace",
})

export { default } from "../marketplace/page"
