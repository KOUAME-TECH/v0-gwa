import type { Metadata } from "next"
import { pageMetadata } from "@/lib/seo/metadata"

export const metadata: Metadata = pageMetadata({
  title: "Contact",
  description: "Écris à l’équipe GWA : une question, un problème, une idée.",
  path: "/contact",
})

export default function Layout({ children }: { children: React.ReactNode }) {
  return children
}
