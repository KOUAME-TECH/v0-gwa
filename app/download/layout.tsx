import type { Metadata } from "next"
import { pageMetadata } from "@/lib/seo/metadata"

export const metadata: Metadata = pageMetadata({
  title: "Installer GWA",
  description: "Installe GWA sur ton téléphone, sans passer par un magasin d’applications.",
  path: "/download",
})

export default function Layout({ children }: { children: React.ReactNode }) {
  return children
}
