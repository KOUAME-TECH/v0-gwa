import { type NextRequest, NextResponse } from "next/server"
import { requireAdminSection } from "@/lib/auth/require-admin"
import {
  ADMIN_PRODUCTS_PAGE_SIZE,
  ADMIN_PRODUCTS_SEARCH_LIMIT,
  parseAdminProductsQuery,
} from "@/lib/admin/products-query"

const NO_STORE = { "Cache-Control": "private, no-store" }

/** Vendeur : colonnes publiques uniquement (jamais email ni téléphone). */
const SELECT = `
  *,
  seller:profiles!products_seller_id_fkey(id, full_name, avatar_url, is_verified),
  category:categories!products_category_id_fkey(name)
`

/**
 * GET /api/admin/products?status=&type=&page=&q=
 * File de modération : contrôle de la section « products », puis lecture service role.
 * En session `authenticated`, la RLS products_select_public_or_owner masquait les
 * produits en attente de modération (B0).
 */
export async function GET(request: NextRequest) {
  try {
    const gate = await requireAdminSection("products")
    if (!gate.isAdmin || !gate.admin) {
      return NextResponse.json(
        { error: gate.error || "Accès refusé" },
        { status: gate.user ? 403 : 401, headers: NO_STORE },
      )
    }

    const { status, type, page, q } = parseAdminProductsQuery(request.nextUrl.searchParams)

    let query = gate.admin
      .from("products")
      .select(SELECT, { count: "exact" })
      .order("created_at", { ascending: false })

    if (q) {
      query = query.ilike("name", `%${q}%`).limit(ADMIN_PRODUCTS_SEARCH_LIMIT)
    } else {
      query = query.range(page * ADMIN_PRODUCTS_PAGE_SIZE, (page + 1) * ADMIN_PRODUCTS_PAGE_SIZE - 1)
    }
    if (status) query = query.eq("moderation_status", status)
    if (type) query = query.eq("product_type", type)

    const { data, count, error } = await query
    if (error) {
      console.error("[api/admin/products GET]", error.message)
      return NextResponse.json({ error: "Lecture des produits impossible" }, { status: 500, headers: NO_STORE })
    }
    return NextResponse.json(
      { products: data ?? [], count: count ?? 0, page, page_size: ADMIN_PRODUCTS_PAGE_SIZE },
      { headers: NO_STORE },
    )
  } catch (err) {
    console.error("[api/admin/products GET]", err)
    return NextResponse.json({ error: "Erreur serveur" }, { status: 500, headers: NO_STORE })
  }
}
