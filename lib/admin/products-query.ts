/** Paramètres de la liste back-office des produits (GET /api/admin/products). */
export const ADMIN_PRODUCTS_PAGE_SIZE = 20
export const ADMIN_PRODUCTS_SEARCH_LIMIT = 50

/** Valeur de filtre acceptée : identifiant simple (pas d'opérateur PostgREST). */
const IDENT = /^[a-z_]{1,32}$/

export interface AdminProductsQuery {
  status: string | null
  type: string | null
  page: number
  q: string | null
}

/** Nettoie un terme de recherche pour un ilike PostgREST (jokers et séparateurs retirés). */
export function sanitizeSearch(raw: string | null | undefined): string | null {
  const s = (raw ?? "").replace(/[%_,()*\\]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80)
  return s.length ? s : null
}

export function parseAdminProductsQuery(params: URLSearchParams): AdminProductsQuery {
  const status = params.get("status")
  const type = params.get("type")
  const page = Math.max(0, Math.min(10_000, Math.floor(Number(params.get("page")) || 0)))
  return {
    status: status && status !== "all" && IDENT.test(status) ? status : null,
    type: type && type !== "all" && IDENT.test(type) ? type : null,
    page,
    q: sanitizeSearch(params.get("q")),
  }
}
