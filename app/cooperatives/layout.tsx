import type { Metadata } from "next"
import { pageMetadata } from "@/lib/seo/metadata"

export const metadata: Metadata = pageMetadata({
  title: "Coopératives agricoles",
  description: "Trouve et rejoins une coopérative agricole sur GWA.",
  path: "/cooperatives",
})

export default function Layout({ children }: { children: React.ReactNode }) {
  return children
}
