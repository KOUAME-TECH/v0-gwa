import Image from "next/image"
import Link from "next/link"
import { MapPin } from "lucide-react"
import type { HomeFirstCard } from "@/lib/catalog/home-first-card"
import { OptimizedAvatar } from "@/components/feed/optimized-avatar"

/**
 * 1re carte du fil, rendue côté serveur : le LCP (photo du produit) est dans le HTML initial
 * et préchargé (priority), sans attendre l'hydratation ni les requêtes Supabase du client.
 * Mêmes proportions que la carte du fil (aspect 4/5) : pas de décalage quand le fil prend la relève.
 */
export function HomeFirstCardView({ card }: { card: HomeFirstCard }) {
  return (
    <article
      className="overflow-hidden rounded-2xl bg-white shadow-sm ring-1 ring-black/[0.04]"
      data-ssr-first-card
    >
      <div className="flex items-center gap-2.5 px-3.5 py-3">
        <OptimizedAvatar src={card.seller?.avatar} name={card.seller?.name || "Utilisateur"} size={40} />
        <div className="min-w-0">
          <p className="truncate text-sm font-semibold text-[#111827]">{card.seller?.name || "Utilisateur"}</p>
          {card.seller?.city ? (
            <p className="flex items-center gap-1 truncate text-[11px] text-[#4B5563]">
              <MapPin className="h-3 w-3 shrink-0" aria-hidden />
              {card.seller.city}
            </p>
          ) : null}
        </div>
      </div>
      <Link href={`/produit/${card.id}`} className="relative block aspect-[4/5] w-full" aria-label={card.name}>
        <Image
          src={card.src}
          alt={card.name}
          fill
          priority
          fetchPriority="high"
          quality={60}
          sizes="(max-width: 768px) 100vw, 480px"
          className="object-cover"
        />
      </Link>
      <div className="flex items-center justify-between gap-3 px-3.5 py-3">
        <div className="min-w-0">
          <p className="truncate text-sm font-semibold text-[#111827]">{card.name}</p>
          <p className="text-sm text-[#1F5C2E]">
            {new Intl.NumberFormat("fr-FR").format(card.price)} F{card.unit ? ` / ${card.unit}` : ""}
          </p>
        </div>
        <Link
          href={`/produit/${card.id}`}
          aria-label={card.name}
          className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-full bg-[#2F7D32] px-5 text-sm font-semibold text-white shadow-sm"
        >
          Acheter
        </Link>
      </div>
    </article>
  )
}
