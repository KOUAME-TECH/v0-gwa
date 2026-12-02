import type { Metadata } from "next"
import { pageMetadata } from "@/lib/seo/metadata"
import { RfqVolumePlayground } from "@/components/agritech/rfq-volume-gate"

export const metadata: Metadata = pageMetadata({
  title: "Offres groupées",
  description: "Regroupe tes achats pour obtenir de meilleurs prix auprès des producteurs.",
  path: "/offres-groupees",
})

export default function OffresGroupeesPage() {
  return (
    <main className="mx-auto min-h-dvh max-w-lg bg-[#FFF6E5] px-4 py-6">
      <RfqVolumePlayground />
    </main>
  )
}
