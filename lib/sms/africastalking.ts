/**
 * Africa's Talking — logique pure pour le « Send SMS Hook » Supabase Auth.
 *
 * Ce module ne lit aucun secret, n'écrit aucun log et n'appelle pas le réseau :
 * il construit la requête, interprète la réponse et masque les numéros.
 * Il est réutilisé tel quel par l'Edge Function supabase/functions/send-sms-at
 * (import relatif, sans dépendance Node ni Deno) et testé par vitest.
 */

export const AT_LIVE_MESSAGING_URL = "https://api.africastalking.com/version1/messaging"
export const AT_SANDBOX_MESSAGING_URL = "https://api.sandbox.africastalking.com/version1/messaging"

/** Délai réseau maximal vers Africa's Talking. */
export const AT_TIMEOUT_MS = 10_000

/** Codes destinataire AT considérés comme acceptés : 100 Processed, 101 Sent, 102 Queued. */
export const AT_ACCEPTED_STATUS_CODES: readonly number[] = [100, 101, 102]

export type AtConfig = {
  username: string
  apiKey: string
  /** Optionnel : absent = expéditeur par défaut d'Africa's Talking (pas de paramètre `from`). */
  senderId?: string | null
}

export type AtRequest = {
  url: string
  method: "POST"
  headers: Record<string, string>
  body: string
}

/** URL sandbox si AT_USERNAME vaut « sandbox » (insensible à la casse), sinon URL live. */
export function selectAtEndpoint(username: string): string {
  return username.trim().toLowerCase() === "sandbox"
    ? AT_SANDBOX_MESSAGING_URL
    : AT_LIVE_MESSAGING_URL
}

/**
 * Numéro au format E.164 avec « + ». Supabase Auth transmet en général le numéro
 * sans « + » (ex. 2250700000000) ; Africa's Talking attend +225….
 */
export function toE164(phone: string): string | null {
  const digits = (phone || "").replace(/[\s\-.()]/g, "").replace(/^\+/, "").replace(/^00/, "")
  if (!/^\d{8,15}$/.test(digits)) return null
  return `+${digits}`
}

/** Message court en français, un seul segment GSM-7 (pas d'accent). */
export function buildOtpMessage(otp: string): string {
  return `GWA: votre code de connexion est ${otp}. Valable quelques minutes. Ne le partagez avec personne.`
}

export function buildAtRequest(config: AtConfig, to: string, message: string): AtRequest {
  const username = config.username.trim()
  const params = new URLSearchParams({ username, to, message })
  const sender = (config.senderId || "").trim()
  if (sender) params.set("from", sender)
  return {
    url: selectAtEndpoint(username),
    method: "POST",
    headers: {
      apiKey: config.apiKey,
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: params.toString(),
  }
}

export type AtOutcome = {
  ok: boolean
  httpStatus: number
  /** statusCode AT du premier destinataire, si présent */
  statusCode: number | null
  /** statut AT court (ex. Success, InvalidPhoneNumber), jamais le numéro */
  status: string | null
  /** identifiant AT du message, utile pour le suivi ; pas une donnée personnelle */
  messageId: string | null
  reason: string | null
}

type AtResponseShape = {
  SMSMessageData?: {
    Message?: unknown
    Recipients?: Array<{
      statusCode?: unknown
      status?: unknown
      messageId?: unknown
    }>
  }
}

function shortText(value: unknown, max = 60): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null
  const s = String(value).trim()
  if (!s) return null
  // Ne jamais laisser passer une suite de chiffres ressemblant à un numéro.
  return s.replace(/\+?\d{6,}/g, "•••").slice(0, max)
}

/** Interprète la réponse d'Africa's Talking. 101 = succès (100 et 102 acceptés aussi). */
export function parseAtResponse(httpStatus: number, rawBody: string): AtOutcome {
  let data: AtResponseShape = {}
  try {
    data = JSON.parse(rawBody) as AtResponseShape
  } catch {
    return {
      ok: false,
      httpStatus,
      statusCode: null,
      status: null,
      messageId: null,
      reason: `reponse_non_json_http_${httpStatus}`,
    }
  }
  const first = data?.SMSMessageData?.Recipients?.[0]
  const statusCode = typeof first?.statusCode === "number" ? first.statusCode : null
  const status = shortText(first?.status)
  const messageId = shortText(first?.messageId, 80)
  const httpOk = httpStatus >= 200 && httpStatus < 300

  if (!first) {
    return {
      ok: false,
      httpStatus,
      statusCode: null,
      status: null,
      messageId: null,
      reason: httpOk ? "aucun_destinataire" : `http_${httpStatus}`,
    }
  }
  const ok = httpOk && statusCode !== null && AT_ACCEPTED_STATUS_CODES.includes(statusCode)
  return {
    ok,
    httpStatus,
    statusCode,
    status,
    messageId,
    reason: ok ? null : status || (statusCode !== null ? `status_code_${statusCode}` : `http_${httpStatus}`),
  }
}

/** Masque un numéro : seuls les 3 derniers chiffres restent visibles (2 si très court). */
export function maskPhoneForLog(phone: string | null | undefined): string {
  const digits = String(phone || "").replace(/\D/g, "")
  if (!digits) return "***"
  const keep = digits.length >= 6 ? 3 : digits.length >= 4 ? 2 : 0
  return `***${digits.slice(digits.length - keep)}`
}
