import { type NextRequest, NextResponse } from "next/server"
import { createClient } from "@/lib/supabase/server"
import { assertMemberCanWrite } from "@/lib/auth/member-guard"
import { assertSameOrigin } from "@/lib/security/csrf"
import { checkRateLimit } from "@/lib/security/rate-limiter"
import { sanitizeForQuery, sanitizePlainText } from "@/lib/security/validation"
import { checkPriceAnomaly } from "@/lib/products/price-guard"
import { isAgriculturalProductType } from "@/lib/catalog/scope"

/**
 * GET /api/products — catalogue public (filtres)
 * POST /api/products — créer une offre (auth)
 */
export async function GET(request: NextRequest) {
  try {
    const rate = await checkRateLimit("API_SEARCH")
    if (!rate.success) {
      return NextResponse.json({ error: "Trop de requêtes" }, { status: 429 })
    }

    const { searchParams } = request.nextUrl
    const q = searchParams.get("q")?.trim()
    const categoryId = searchParams.get("category_id")
    const sellerId = searchParams.get("seller_id")
    const requestedProductType = searchParams.get("product_type") || "agriculture"
    if (requestedProductType !== "all" && !isAgriculturalProductType(requestedProductType)) {
      return NextResponse.json(
        { error: "Seuls les produits agricoles sont disponibles", code: "OUT_OF_SCOPE" },
        { status: 400 },
      )
    }
    const statusParam = searchParams.get("status")
    // Public catalogue: force active unless seller_id=self (handled below)
    const status = statusParam === "all" ? null : statusParam || "active"
    const limit = Math.min(Number(searchParams.get("limit") || 24), 100)
    const offset = Math.max(Number(searchParams.get("offset") || 0), 0)
    const createdSince = searchParams.get("created_since")?.trim()
    const regionFilter = searchParams.get("region")?.trim()
    const villeFilter = searchParams.get("ville")?.trim()

    const supabase = await createClient()
    const {
      data: { user },
    } = await supabase.auth.getUser()

    let query = supabase
      .from("products")
      .select(
        "id, seller_id, category_id, name, description, price, unit, stock_quantity, images, audio_url, origin_country, origin_region, is_organic, product_type, status, views_count, created_at, region, ville, offer_status, audio_lang",
        { count: "exact" },
      )
      .order("created_at", { ascending: false })
      .range(offset, offset + limit - 1)

    // Seul le vendeur peut lister ses propres non-actifs
    if (sellerId && user?.id === sellerId) {
      if (status) query = query.eq("status", status)
    } else {
      query = query.eq("status", "active")
    }

    query = query.eq("product_type", "agriculture")
    if (categoryId) query = query.eq("category_id", categoryId)
    if (sellerId) query = query.eq("seller_id", sellerId)
    if (q) {
      const safe = sanitizeForQuery(q)
      if (safe) query = query.or(`name.ilike.%${safe}%,description.ilike.%${safe}%`)
    }
    if (createdSince) {
      const parsed = new Date(createdSince)
      if (!Number.isNaN(parsed.getTime())) {
        query = query.gte("created_at", parsed.toISOString())
      }
    }
    if (regionFilter) {
      const safe = sanitizeForQuery(regionFilter)
      if (safe) query = query.ilike("origin_region", `%${safe}%`)
    }
    if (villeFilter) {
      const safe = sanitizeForQuery(villeFilter)
      if (safe) query = query.ilike("ville", `%${safe}%`)
    }

    const { data, error, count } = await query
    if (error) {
      console.error("[api/products GET]", error.message)
      return NextResponse.json({ error: error.message }, { status: 500 })
    }

    return NextResponse.json({
      products: data ?? [],
      count: count ?? 0,
      limit,
      offset,
    })
  } catch (err) {
    console.error("[api/products GET]", err)
    return NextResponse.json({ error: "Erreur serveur" }, { status: 500 })
  }
}

export async function POST(request: NextRequest) {
  try {
    const csrf = assertSameOrigin(request)
    if (csrf) return csrf

    const rate = await checkRateLimit("API_CREATE")
    if (!rate.success) {
      return NextResponse.json({ error: "Trop de créations" }, { status: 429 })
    }

    const supabase = await createClient()
    const {
      data: { user },
    } = await supabase.auth.getUser()
    if (!user) {
      return NextResponse.json({ error: "Non authentifié" }, { status: 401 })
    }
    const memberBlock = await assertMemberCanWrite(user.id)
    if (memberBlock) return memberBlock

    const body = await request.json()
    if (
      body?.product_type !== undefined &&
      !isAgriculturalProductType(body.product_type)
    ) {
      return NextResponse.json(
        { error: "Seuls les produits agricoles peuvent être publiés", code: "OUT_OF_SCOPE" },
        { status: 400 },
      )
    }
    const name = sanitizePlainText(String(body?.name || ""), 100)
    const price = Number(body?.price)
    const categoryId = body?.category_id || null
    const ville = body?.ville ? sanitizePlainText(String(body.ville), 80) : ""
    const originCountry = body?.origin_country
      ? sanitizePlainText(String(body.origin_country), 80)
      : ""

    if (!name || name.length < 3 || !Number.isFinite(price) || price < 0) {
      return NextResponse.json(
        { error: "Nom et prix valides requis" },
        { status: 400 },
      )
    }

    if (!ville || !originCountry) {
      return NextResponse.json(
        { error: "Ville et pays sont obligatoires pour apparaître dans le Digest local." },
        { status: 400 },
      )
    }

    // Soft warn prix anormal (ne bloque pas si confirm=1)
    let priceWarning: string | undefined
    if (categoryId && body?.confirm_price !== true) {
      const { data: peers } = await supabase
        .from("products")
        .select("price")
        .eq("category_id", categoryId)
        .eq("status", "active")
        .eq("unit", body?.unit ? String(body.unit) : "kg")
        .limit(40)
      const check = checkPriceAnomaly(
        price,
        (peers || []).map((p) => Number(p.price)),
      )
      if (!check.ok && check.warning) {
        priceWarning = check.warning
        return NextResponse.json(
          {
            error: check.warning,
            code: "PRICE_ANOMALY",
            median: check.median,
            requiresConfirm: true,
          },
          { status: 409 },
        )
      }
    }

    // Entitlements abo : Free = max 5 actives ; Starter+ = illimité
    const { data: sellerProfile } = await supabase
      .from("profiles")
      .select("subscription_tier")
      .eq("id", user.id)
      .maybeSingle()
    const { canPublishAnotherListing } = await import("@/lib/pricing/entitlements")
    const { count } = await supabase
      .from("products")
      .select("id", { count: "exact", head: true })
      .eq("seller_id", user.id)
      .eq("status", "active")
    const listingGate = canPublishAnotherListing(
      (sellerProfile as { subscription_tier?: string } | null)?.subscription_tier,
      count || 0,
    )
    if (!listingGate.ok) {
      return NextResponse.json(
        {
          error: listingGate.message,
          code: listingGate.code,
          upgrade_path: "/abonnement",
        },
        { status: 403 },
      )
    }

    const payload = {
      seller_id: user.id,
      name,
      description: body?.description
        ? sanitizePlainText(String(body.description), 2000)
        : null,
      price: Math.min(Math.max(Math.floor(price), 0), 999_999_999),
      unit: body?.unit ? sanitizePlainText(String(body.unit), 20) : "kg",
      stock_quantity: Math.min(Math.max(Number(body?.stock_quantity) || 0, 0), 999_999),
      category_id: categoryId,
      product_type: "agriculture",
      images: Array.isArray(body?.images) ? body.images : null,
      video_url: body?.video_url ? String(body.video_url).slice(0, 500) : null,
      audio_url: body?.audio_url ? String(body.audio_url).slice(0, 500) : null,
      origin_country: originCountry,
      origin_region: body?.origin_region
        ? sanitizePlainText(String(body.origin_region), 80)
        : null,
      is_organic: !!body?.is_organic,
      is_fair_trade: !!body?.is_fair_trade,
      region: body?.region ? sanitizePlainText(String(body.region), 80) : null,
      ville,
      audio_lang: body?.audio_lang ? String(body.audio_lang).slice(0, 8) : "fr",
      // Statut imposé serveur — ignore body.status (anti-escalade)
      status: "active",
      offer_status: "active",
    }

    const { data, error } = await supabase
      .from("products")
      .insert(payload)
      .select()
      .single()

    if (error) {
      console.error("[api/products POST]", error.message)
      return NextResponse.json({ error: error.message }, { status: 400 })
    }

    return NextResponse.json(
      { product: data, priceWarning: priceWarning || undefined },
      { status: 201 },
    )
  } catch (err) {
    console.error("[api/products POST]", err)
    return NextResponse.json({ error: "Erreur serveur" }, { status: 500 })
  }
}
