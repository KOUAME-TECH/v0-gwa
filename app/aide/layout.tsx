import type { Metadata } from "next"
import { pageMetadata } from "@/lib/seo/metadata"

export const metadata: Metadata = pageMetadata({
  title: "Aide",
  description: "Réponses courtes : argent protégé, vendre, score de confiance, coopératives.",
  path: "/aide",
})

export default function Layout({ children }: { children: React.ReactNode }) {
  return children
}
