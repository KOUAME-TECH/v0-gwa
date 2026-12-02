import type { Metadata } from "next"
import { pageMetadata } from "@/lib/seo/metadata"

export const metadata: Metadata = pageMetadata({
  title: "Produits agricoles",
  description: "Parcours les produits agricoles des producteurs et coopératives de Côte d’Ivoire.",
  path: "/agriculture",
})

export default function Layout({ children }: { children: React.ReactNode }) {
  return children
}
