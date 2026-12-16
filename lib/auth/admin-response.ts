import { NextResponse } from "next/server"

/**
 * En-tête commun des réponses /api/admin : jamais de cache partagé (CDN / navigateur).
 * Sans cet en-tête, Next pose `Cache-Control: public, max-age=0` sur les 401/403.
 */
export const ADMIN_NO_STORE_VALUE = "private, no-store"
export const ADMIN_NO_STORE = { "Cache-Control": ADMIN_NO_STORE_VALUE } as const

/** Réponse JSON d'une route admin, toujours en private, no-store. */
export function adminJson(body: unknown, status = 200, extraHeaders?: Record<string, string>) {
  return NextResponse.json(body, {
    status,
    headers: { ...ADMIN_NO_STORE, ...extraHeaders },
  })
}

type AdminGateLike = {
  user?: unknown
  error?: string | null
}

/** 401 (anonyme) ou 403 (session sans droit) — même en-tête no-store. */
export function denyAdminAccess(gate: AdminGateLike, fallback = "Accès refusé") {
  return adminJson({ error: gate.error || fallback }, gate.user ? 403 : 401)
}
