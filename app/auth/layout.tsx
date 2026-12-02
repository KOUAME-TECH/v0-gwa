import type { Metadata } from "next"
import { pageMetadata } from "@/lib/seo/metadata"

// Page privée ou liée à une session : jamais indexée.
export const metadata: Metadata = pageMetadata({ title: "Connexion et inscription", noindex: true })

export default function Layout({ children }: { children: React.ReactNode }) {
  return children
}
