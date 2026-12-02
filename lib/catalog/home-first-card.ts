import { createClient } from "@supabase/supabase-js"

export type HomeFirstCard = {
  id: string
  name: string
  price: number
  unit: string
  src: string
  seller: { name: string; avatar: string | null; city: string | null } | null
}

/**
 * Première carte produit du fil d'accueil, lue côté serveur avant le JavaScript
 * (même principe que le hero de la boutique). Clé publique, colonnes publiques
 * seulement (liste blanche 087 : id, full_name, avatar_url, city). Cache : revalidate de la page.
 */
export async function getHomeFirstCard(): Promise<HomeFirstCard | null> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  if (!url || !key) return null
  try {
    const supabase = createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } })
    const { data, error } = await supabase
      .from("products")
      .select("id, name, price, unit, images, profiles:seller_id(full_name, avatar_url, city)")
      .eq("status", "active")
      .order("created_at", { ascending: false })
      .limit(12)
    if (error || !data) return null
    for (const row of data as Record<string, unknown>[]) {
      const images = Array.isArray(row.images) ? (row.images as unknown[]) : []
      const src = images.find((v) => typeof v === "string" && v.startsWith("https://"))
      if (typeof src !== "string" || !row.id || !row.name) continue
      const raw = row.profiles as { full_name?: string; avatar_url?: string | null; city?: string | null } | null
      return {
        id: String(row.id),
        name: String(row.name),
        price: Number(row.price) || 0,
        unit: String(row.unit ?? ""),
        src,
        seller: raw ? { name: String(raw.full_name ?? ""), avatar: raw.avatar_url ?? null, city: raw.city ?? null } : null,
      }
    }
  } catch (err) {
    console.error("[home-first-card]", err)
  }
  return null
}
