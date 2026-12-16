import { createServerClient } from "@supabase/ssr"
import { NextResponse, type NextRequest } from "next/server"
import { updateSession } from "@/lib/supabase/middleware"
import { assertSameOrigin } from "@/lib/security/csrf"
import {
  MAINTENANCE_FLAG,
  MAINTENANCE_PAGE,
  WALLET_DISABLED_REDIRECT,
  WALLET_FLAG,
  fetchFeatureFlag,
  maintenancePathScope,
  walletPathScope,
} from "@/lib/feature-flags/core"
import {
  canAccessSection,
  canPerformAdminAction,
  isAdminRole,
  proxyEnforcedSection,
  requiredActionForPath,
} from "@/lib/auth/admin-permissions"

const PRIVATE_NO_STORE = "private, no-store"

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"])

/** Routes that intentionally allow cross-origin or non-browser callers. */
const CSRF_EXEMPT_PREFIXES = [
  "/api/webhooks/",
  "/api/cron/",
  "/api/auth/callback",
]

function isCsrfExempt(pathname: string): boolean {
  return CSRF_EXEMPT_PREFIXES.some((p) => pathname.startsWith(p))
}

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl
  const method = request.method.toUpperCase()

  // CSRF / Same-Origin for API mutations (defense in depth with cookie auth)
  if (pathname.startsWith("/api/") && MUTATING_METHODS.has(method) && !isCsrfExempt(pathname)) {
    const csrf = assertSameOrigin(request)
    if (csrf) return csrf
  }

  // Coupe-circuit global (099, D5) : drapeau « maintenance_mode », éteint par défaut, fail-closed
  // (toute erreur = site normal). Back-office, auth, webhooks, cron et santé restent accessibles.
  const maintenanceScope = maintenancePathScope(pathname)
  if (maintenanceScope && (await fetchFeatureFlag(MAINTENANCE_FLAG))) {
    if (maintenanceScope === "api") {
      return NextResponse.json(
        { error: "Service en maintenance", code: "MAINTENANCE" },
        { status: 503, headers: { "Cache-Control": PRIVATE_NO_STORE, "Retry-After": "300" } },
      )
    }
    const url = request.nextUrl.clone()
    url.pathname = MAINTENANCE_PAGE
    url.search = ""
    const res = NextResponse.redirect(url)
    res.headers.set("Cache-Control", PRIVATE_NO_STORE)
    return res
  }

  // Wallet / versements masqués tant que le drapeau `wallet` est off (GSAC-2,
  // directive CEO 25/11 : invisible jusqu'à l'agrément BCEAO). Fail-closed.
  const walletScope = walletPathScope(pathname)
  if (walletScope && !(await fetchFeatureFlag(WALLET_FLAG))) {
    if (walletScope === "api") {
      return NextResponse.json(
        { error: "Fonctionnalité indisponible", code: "FEATURE_DISABLED" },
        { status: 404, headers: { "Cache-Control": PRIVATE_NO_STORE } },
      )
    }
    const url = request.nextUrl.clone()
    url.pathname = WALLET_DISABLED_REDIRECT
    url.search = ""
    // Jamais « public » : la réponse dépend d'un drapeau et d'une route privée.
    const res = NextResponse.redirect(url)
    res.headers.set("Cache-Control", PRIVATE_NO_STORE)
    return res
  }

  // Protect admin routes
  if (pathname.startsWith("/admin") || pathname.startsWith("/api/admin")) {
    const response = NextResponse.next({
      request: { headers: request.headers },
    })
    if (pathname.startsWith("/api/admin")) {
      response.headers.set("Cache-Control", PRIVATE_NO_STORE)
    }

    const supabase = createServerClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
      {
        cookies: {
          getAll() {
            return request.cookies.getAll()
          },
          setAll(cookiesToSet) {
            cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value))
            cookiesToSet.forEach(({ name, value, options }) =>
              response.cookies.set(name, value, options),
            )
          },
        },
      },
    )

    const {
      data: { user },
    } = await supabase.auth.getUser()

    if (!user) {
      if (pathname.startsWith("/api/")) {
        return NextResponse.json(
          { error: "Non authentifié" },
          { status: 401, headers: { "Cache-Control": PRIVATE_NO_STORE } },
        )
      }
      const url = request.nextUrl.clone()
      url.pathname = "/auth/login"
      url.searchParams.set("redirect", pathname)
      return NextResponse.redirect(url)
    }

    // Own-row SELECT is allowed by RLS (admin_roles_select_own).
    // Do NOT call rpc("is_admin") — that function does not exist in prod DB
    // (only is_active_admin / is_super_admin, EXECUTE revoked from authenticated).
    const { data: adminRole } = await supabase
      .from("admin_roles")
      .select("id, role")
      .eq("user_id", user.id)
      .eq("is_active", true)
      .maybeSingle()

    if (!adminRole) {
      if (pathname.startsWith("/api/")) {
        return NextResponse.json(
          { error: "Forbidden" },
          { status: 403, headers: { "Cache-Control": PRIVATE_NO_STORE } },
        )
      }
      const url = request.nextUrl.clone()
      url.pathname = "/"
      return NextResponse.redirect(url)
    }

    // Matrice de rôles appliquée dès le proxy pour les sections sensibles
    // (users : finance_admin approuve les purges mais n'administre pas les comptes).
    // + chemins réservés à une action (validation des purges : super_admin | finance_admin).
    const enforced = proxyEnforcedSection(pathname)
    const requiredAction = requiredActionForPath(pathname)
    if (enforced || requiredAction) {
      const role = (adminRole as { role?: string | null }).role
      const allowed =
        isAdminRole(role) &&
        (!enforced || canAccessSection(role, enforced)) &&
        (!requiredAction || canPerformAdminAction(role, requiredAction))
      if (!allowed) {
        if (pathname.startsWith("/api/")) {
          return NextResponse.json(
            { error: "Accès section refusé" },
            { status: 403, headers: { "Cache-Control": PRIVATE_NO_STORE } },
          )
        }
        const url = request.nextUrl.clone()
        url.pathname = "/admin"
        url.search = ""
        const res = NextResponse.redirect(url)
        res.headers.set("Cache-Control", PRIVATE_NO_STORE)
        return res
      }
    }

    return response
  }

  return await updateSession(request)
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
}
