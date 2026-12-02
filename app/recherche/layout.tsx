import type { Metadata } from "next"
import { pageMetadata } from "@/lib/seo/metadata"

export const metadata: Metadata = pageMetadata({
  title: "Recherche",
  description: "Cherche un produit, un producteur ou une coopérative sur GWA.",
  path: "/recherche",
})

export default function Layout({ children }: { children: React.ReactNode }) {
  return children
}
