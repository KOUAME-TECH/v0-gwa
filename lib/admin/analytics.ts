import type { SupabaseClient } from "@supabase/supabase-js"

/**
 * KPI du back-office (/admin/analytics), calculés côté serveur avec la service role
 * APRÈS contrôle du rôle admin (GET /api/admin/analytics). En session `authenticated`,
 * la RLS ne laissait voir à l'admin que ses propres commandes et les produits actifs (B0).
 * Seuls des agrégats sortent : aucune ligne de profil n'est renvoyée.
 */
export type AnalyticsPeriod = "week" | "month" | "year" | "all"

export interface AdminAnalyticsData {
  totalUsers: number
  usersByType: { type: string; count: number }[]
  usersByCountry: { country: string; count: number }[]
  newUsersThisMonth: number
  newUsersLastMonth: number
  totalProducts: number
  productsByType: { type: string; count: number }[]
  productsByCategory: { category: string; count: number }[]
  totalOrders: number
  ordersByStatus: { status: string; count: number }[]
  totalRevenue: number
  revenueThisMonth: number
  revenueLastMonth: number
  averageOrderValue: number
  totalCooperatives: number
  verifiedCooperatives: number
  totalRfqs: number
  openRfqs: number
  escrowHeld: number
  openDisputes: number
}

export function parseAnalyticsPeriod(raw: string | null | undefined): AnalyticsPeriod {
  return raw === "week" || raw === "year" || raw === "all" ? raw : "month"
}

function tally<T>(rows: T[] | null | undefined, key: (r: T) => string) {
  const acc: Record<string, number> = {}
  for (const r of rows ?? []) {
    const k = key(r)
    acc[k] = (acc[k] || 0) + 1
  }
  return Object.entries(acc)
}

const sum = (rows: { total_amount?: number | null }[] | null | undefined) =>
  (rows ?? []).reduce((s, o) => s + (Number(o.total_amount) || 0), 0)

export class AdminAnalyticsError extends Error {}

export async function loadAdminAnalytics(
  db: SupabaseClient,
  period: AnalyticsPeriod,
  now: Date = new Date(),
): Promise<AdminAnalyticsData> {
  const thisMonthStart = new Date(now.getFullYear(), now.getMonth(), 1).toISOString()
  const lastMonthStart = new Date(now.getFullYear(), now.getMonth() - 1, 1).toISOString()
  const lastMonthEnd = new Date(now.getFullYear(), now.getMonth(), 0).toISOString()
  const periodStart = (
    period === "week"
      ? new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000)
      : period === "year"
        ? new Date(now.getFullYear(), 0, 1)
        : new Date(now.getFullYear(), now.getMonth(), 1)
  ).toISOString()
  const inPeriod = <Q extends { gte: (c: string, v: string) => Q }>(q: Q) =>
    period === "all" ? q : q.gte("created_at", periodStart)
  const head = { count: "exact" as const, head: true }

  const results = await Promise.all([
    db.from("profiles").select("id", head),
    db.from("profiles").select("user_type"),
    db.from("profiles").select("country"),
    db.from("profiles").select("id", head).gte("created_at", thisMonthStart),
    db.from("profiles").select("id", head).gte("created_at", lastMonthStart).lt("created_at", lastMonthEnd),
    db.from("products").select("id", head).eq("status", "active"),
    db.from("products").select("product_type").eq("status", "active"),
    db.from("products").select("category_id, categories(name)").eq("status", "active"),
    inPeriod(db.from("orders").select("id", head)),
    inPeriod(db.from("orders").select("status")),
    inPeriod(db.from("orders").select("total_amount").eq("payment_status", "paid")),
    db.from("orders").select("total_amount").eq("payment_status", "paid").gte("created_at", thisMonthStart),
    db
      .from("orders")
      .select("total_amount")
      .eq("payment_status", "paid")
      .gte("created_at", lastMonthStart)
      .lt("created_at", lastMonthEnd),
    db.from("orders").select("id", head).eq("escrow_status", "held"),
    db.from("disputes").select("id", head).in("status", ["open", "under_review"]),
    db.from("cooperatives").select("id", head),
    db.from("cooperatives").select("id", head).eq("is_verified", true),
    db.from("rfq_requests").select("id", head),
    db.from("rfq_requests").select("id", head).eq("status", "open"),
  ])

  const failed = results.find((r) => r.error)
  if (failed?.error) throw new AdminAnalyticsError(failed.error.message)

  const [
    totalUsers, usersByType, usersByCountry, newThis, newLast,
    totalProducts, productsByType, productsByCategory,
    totalOrders, ordersByStatus, revenue, revenueThis, revenueLast,
    escrowHeld, openDisputes, coops, verifiedCoops, rfqs, openRfqs,
  ] = results as unknown as { data: Record<string, unknown>[] | null; count: number | null }[]

  const totalRevenue = sum(revenue.data as { total_amount?: number }[])
  const orderCount = totalOrders.count || 0

  return {
    totalUsers: totalUsers.count || 0,
    usersByType: tally(usersByType.data, (u) => String(u.user_type || "other")).map(([type, count]) => ({ type, count })),
    usersByCountry: tally(usersByCountry.data, (u) => String(u.country || "Unknown"))
      .map(([country, count]) => ({ country, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10),
    newUsersThisMonth: newThis.count || 0,
    newUsersLastMonth: newLast.count || 0,
    totalProducts: totalProducts.count || 0,
    productsByType: tally(productsByType.data, (p) => String(p.product_type || "other")).map(([type, count]) => ({ type, count })),
    productsByCategory: tally(productsByCategory.data, (p) => {
      const c = p.categories as { name?: string } | { name?: string }[] | null
      const name = Array.isArray(c) ? c[0]?.name : c?.name
      return name || "Other"
    })
      .map(([category, count]) => ({ category, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10),
    totalOrders: orderCount,
    ordersByStatus: tally(ordersByStatus.data, (o) => String(o.status || "unknown")).map(([status, count]) => ({ status, count })),
    totalRevenue,
    revenueThisMonth: sum(revenueThis.data as { total_amount?: number }[]),
    revenueLastMonth: sum(revenueLast.data as { total_amount?: number }[]),
    averageOrderValue: orderCount ? totalRevenue / orderCount : 0,
    totalCooperatives: coops.count || 0,
    verifiedCooperatives: verifiedCoops.count || 0,
    totalRfqs: rfqs.count || 0,
    openRfqs: openRfqs.count || 0,
    escrowHeld: escrowHeld.count || 0,
    openDisputes: openDisputes.count || 0,
  }
}
