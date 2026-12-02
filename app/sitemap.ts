import type { MetadataRoute } from "next"
import { createClient } from "@supabase/supabase-js"
import { PUBLIC_SITEMAP_PATHS, absoluteUrl } from "@/lib/seo/site"

/** Régénéré au plus une fois par heure (ISR). */
export const revalidate = 3600

const MAX_PRODUCTS = 1000

/** Fiches produit actives, lues avec la clé publique (aucune donnée de profil). */
async function productEntries(): Promise<MetadataRoute.Sitemap> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  if (!url || !key) return []
  try {
    const supabase = createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } })
    const { data, error } = await supabase
      .from("products")
      .select("id, updated_at, created_at")
      .eq("status", "active")
      .order("created_at", { ascending: false })
      .limit(MAX_PRODUCTS)
    if (error || !data) return []
    return data
      .filter((row) => row && row.id)
      .map((row) => ({
        url: absoluteUrl(`/produit/${encodeURIComponent(String(row.id))}`),
        lastModified: (row.updated_at as string | null) || (row.created_at as string | null) || undefined,
        changeFrequency: "daily" as const,
        priority: 0.6,
      }))
  } catch (err) {
    console.error("[sitemap] produits", err)
    return []
  }
}

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const now = new Date()
  const pages: MetadataRoute.Sitemap = PUBLIC_SITEMAP_PATHS.map((p) => ({
    url: absoluteUrl(p.path),
    lastModified: now,
    changeFrequency: p.changeFrequency,
    priority: p.priority,
  }))
  return [...pages, ...(await productEntries())]
}
