import type { Metadata } from "next"
import { createClient } from "@supabase/supabase-js"
import { pageMetadata } from "@/lib/seo/metadata"
import { absoluteUrl } from "@/lib/seo/site"

export const revalidate = 60

type ProductSeo = { id: string; name: string; description: string | null; price: number | null; image: string | null }

/** Lecture publique (clé anon, colonnes de la table products seulement). */
async function loadProduct(id: string): Promise<ProductSeo | null> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  if (!url || !key || !/^[0-9a-fA-F-]{8,40}$/.test(id)) return null
  try {
    const supabase = createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } })
    const { data, error } = await supabase
      .from("products")
      .select("id, name, description, price, images")
      .eq("id", id)
      .eq("status", "active")
      .maybeSingle()
    if (error || !data) return null
    const images = Array.isArray(data.images) ? data.images : []
    const image = images.find((v: unknown) => typeof v === "string" && v.startsWith("https://")) ?? null
    return {
      id: String(data.id),
      name: String(data.name),
      description: data.description ? String(data.description) : null,
      price: typeof data.price === "number" ? data.price : null,
      image: typeof image === "string" ? image : null,
    }
  } catch (err) {
    console.error("[produit/metadata]", err)
    return null
  }
}

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const { id } = await params
  const product = await loadProduct(id)
  if (!product) return pageMetadata({ title: "Produit", noindex: true })
  const description = (product.description || `${product.name} sur GWA : paiement protégé, vendeur évalué.`).slice(0, 200)
  const meta = pageMetadata({ title: product.name, description, path: `/produit/${product.id}` })
  if (product.image) {
    const images = [{ url: product.image, alt: product.name }]
    meta.openGraph = { ...meta.openGraph, images }
    meta.twitter = { ...meta.twitter, images: [product.image] }
  }
  return meta
}

export default async function ProductLayout({
  children,
  params,
}: {
  children: React.ReactNode
  params: Promise<{ id: string }>
}) {
  const { id } = await params
  const product = await loadProduct(id)
  const jsonLd = product
    ? {
        "@context": "https://schema.org",
        "@type": "Product",
        name: product.name,
        ...(product.description ? { description: product.description } : {}),
        ...(product.image ? { image: [product.image] } : {}),
        url: absoluteUrl(`/produit/${product.id}`),
        ...(product.price != null
          ? { offers: { "@type": "Offer", price: product.price, priceCurrency: "XOF", availability: "https://schema.org/InStock" } }
          : {}),
      }
    : null
  return (
    <>
      {jsonLd ? (
        <script
          type="application/ld+json"
          // Valeurs échappées par JSON.stringify ; "<" neutralisé.
          dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd).replace(/</g, "\\u003c") }}
        />
      ) : null}
      {children}
    </>
  )
}
