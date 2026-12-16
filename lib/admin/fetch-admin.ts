/**
 * B3 (#108) — chargement admin avec délai maximal et identifiant de requête (affiché à l'utilisateur
 * en cas d'échec pour le support). Aucun en-tête secret.
 */
export const ADMIN_FETCH_TIMEOUT_MS = 15_000

export type AdminFetchResult<T> =
  | { ok: true; data: T; requestId: string }
  | { ok: false; error: string; status: number | null; requestId: string; timedOut: boolean }

export function newRequestId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

export async function fetchAdmin<T>(
  url: string,
  init: RequestInit = {},
  opts: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<AdminFetchResult<T>> {
  const requestId = newRequestId()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? ADMIN_FETCH_TIMEOUT_MS)
  const headers = new Headers(init.headers)
  headers.set("X-Request-Id", requestId)
  try {
    const res = await (opts.fetchImpl ?? fetch)(url, { ...init, headers, cache: "no-store", signal: controller.signal })
    const body = await res.json().catch(() => ({}))
    if (!res.ok) {
      const error = typeof body?.error === "string" ? body.error : `Erreur HTTP ${res.status}`
      return { ok: false, error, status: res.status, requestId, timedOut: false }
    }
    return { ok: true, data: body as T, requestId }
  } catch {
    const timedOut = controller.signal.aborted
    return {
      ok: false,
      error: timedOut ? "Délai dépassé" : "Réseau indisponible",
      status: null,
      requestId,
      timedOut,
    }
  } finally {
    clearTimeout(timer)
  }
}
