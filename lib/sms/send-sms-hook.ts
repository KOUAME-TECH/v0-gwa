/**
 * Send SMS Hook Supabase Auth → Africa's Talking.
 *
 * Logique du handler, indépendante de Deno : l'Edge Function
 * supabase/functions/send-sms-at/index.ts lui passe les secrets lus par Deno.env.
 * Aucun secret, code OTP ni numéro complet n'est journalisé.
 */

import {
  AT_TIMEOUT_MS,
  buildAtRequest,
  buildOtpMessage,
  maskPhoneForLog,
  parseAtResponse,
  toE164,
} from "./africastalking"

export type SendSmsHookEnv = {
  /** Format attendu : v1,whsec_<base64> (ou whsec_<base64>). */
  hookSecret?: string | null
  atUsername?: string | null
  atApiKey?: string | null
  atSenderId?: string | null
}

export type Logger = {
  info: (message: string, meta?: Record<string, unknown>) => void
  error: (message: string, meta?: Record<string, unknown>) => void
}

export type SendSmsHookDeps = {
  fetchImpl?: typeof fetch
  logger?: Logger
  now?: () => number
  timeoutMs?: number
}

/** Tolérance d'horodatage Standard Webhooks (secondes). */
export const WEBHOOK_TOLERANCE_SECONDS = 5 * 60

const JSON_HEADERS = { "Content-Type": "application/json" }

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS })
}

/** Erreur au format attendu par les hooks Supabase Auth. */
export function hookError(httpCode: number, message: string): Response {
  return jsonResponse(httpCode, { error: { http_code: httpCode, message } })
}

function decodeBase64(b64: string): Uint8Array | null {
  try {
    const bin = atob(b64)
    const out = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
    return out
  } catch {
    return null
  }
}

function encodeBase64(bytes: ArrayBuffer): string {
  const arr = new Uint8Array(bytes)
  let bin = ""
  for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i])
  return btoa(bin)
}

/** Extrait la clé brute d'un secret « v1,whsec_… ». Renvoie null si vide ou illisible. */
export function decodeHookSecret(secret: string | null | undefined): Uint8Array | null {
  let s = (secret || "").trim()
  if (!s) return null
  // Plusieurs secrets séparés par « | » lors d'une rotation : on prend le premier.
  s = s.split("|")[0].trim()
  if (s.startsWith("v1,")) s = s.slice(3)
  if (s.startsWith("whsec_")) s = s.slice(6)
  const key = decodeBase64(s)
  return key && key.length > 0 ? key : null
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

export type VerifyResult = { ok: true } | { ok: false; reason: string }

/** Vérifie la signature Standard Webhooks (HMAC-SHA256 sur « id.timestamp.body »). */
export async function verifyStandardWebhook(
  secret: string | null | undefined,
  headers: Headers,
  body: string,
  nowMs: number = Date.now(),
): Promise<VerifyResult> {
  const key = decodeHookSecret(secret)
  if (!key) return { ok: false, reason: "secret_absent_ou_invalide" }

  const id = headers.get("webhook-id")
  const ts = headers.get("webhook-timestamp")
  const sigHeader = headers.get("webhook-signature")
  if (!id || !ts || !sigHeader) return { ok: false, reason: "entetes_signature_absents" }

  if (!/^\d+$/.test(ts)) return { ok: false, reason: "horodatage_invalide" }
  const tsNum = Number(ts)
  if (Math.abs(Math.floor(nowMs / 1000) - tsNum) > WEBHOOK_TOLERANCE_SECONDS) {
    return { ok: false, reason: "horodatage_hors_tolerance" }
  }

  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    key as unknown as ArrayBuffer,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  const mac = await crypto.subtle.sign(
    "HMAC",
    cryptoKey,
    new TextEncoder().encode(`${id}.${ts}.${body}`),
  )
  const expected = encodeBase64(mac)

  for (const part of sigHeader.split(" ")) {
    const [version, sig] = part.split(",")
    if (version === "v1" && sig && timingSafeEqual(sig, expected)) return { ok: true }
  }
  return { ok: false, reason: "signature_invalide" }
}

type HookPayload = { user?: { phone?: unknown }; sms?: { otp?: unknown } }

export async function handleSendSmsHook(
  req: Request,
  env: SendSmsHookEnv,
  deps: SendSmsHookDeps = {},
): Promise<Response> {
  const fetchImpl = deps.fetchImpl ?? fetch
  const logger = deps.logger ?? console
  const now = deps.now ?? Date.now
  const timeoutMs = deps.timeoutMs ?? AT_TIMEOUT_MS

  if (req.method !== "POST") return hookError(405, "Méthode non autorisée")

  const rawBody = await req.text()

  const verified = await verifyStandardWebhook(env.hookSecret, req.headers, rawBody, now())
  if (!verified.ok) {
    logger.error("[send-sms-at] requête rejetée", { reason: verified.reason })
    // Secret serveur absent : erreur de configuration, pas une faute de l'appelant.
    if (verified.reason === "secret_absent_ou_invalide") {
      return hookError(500, "Hook SMS mal configuré")
    }
    return hookError(401, "Signature du webhook invalide")
  }

  const username = (env.atUsername || "").trim()
  const apiKey = (env.atApiKey || "").trim()
  if (!username || !apiKey) {
    logger.error("[send-sms-at] configuration AT incomplète", {
      username_present: !!username,
      api_key_present: !!apiKey,
    })
    return hookError(500, "Fournisseur SMS non configuré")
  }

  let payload: HookPayload
  try {
    payload = JSON.parse(rawBody) as HookPayload
  } catch {
    return hookError(400, "Payload invalide")
  }

  const phoneRaw = typeof payload?.user?.phone === "string" ? payload.user.phone : ""
  const otp = typeof payload?.sms?.otp === "string" ? payload.sms.otp.trim() : ""
  const to = toE164(phoneRaw)
  const masked = maskPhoneForLog(phoneRaw)

  if (!to || !/^\d{4,10}$/.test(otp)) {
    logger.error("[send-sms-at] payload incomplet", { to: masked, phone_ok: !!to, otp_ok: !!otp })
    return hookError(400, "Numéro ou code OTP manquant")
  }

  const atReq = buildAtRequest(
    { username, apiKey, senderId: env.atSenderId },
    to,
    buildOtpMessage(otp),
  )
  const sandbox = atReq.url.includes("sandbox")

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let httpStatus = 0
  let text = ""
  try {
    const res = await fetchImpl(atReq.url, {
      method: atReq.method,
      headers: atReq.headers,
      body: atReq.body,
      signal: controller.signal,
    })
    httpStatus = res.status
    text = await res.text()
  } catch (err) {
    const aborted = err instanceof Error && err.name === "AbortError"
    logger.error("[send-sms-at] appel AT en échec", {
      to: masked,
      sandbox,
      reason: aborted ? "timeout" : "reseau",
    })
    return hookError(502, aborted ? "Délai dépassé vers le fournisseur SMS" : "Fournisseur SMS injoignable")
  } finally {
    clearTimeout(timer)
  }

  const outcome = parseAtResponse(httpStatus, text)
  if (!outcome.ok) {
    logger.error("[send-sms-at] AT a refusé le SMS", {
      to: masked,
      sandbox,
      http_status: outcome.httpStatus,
      status_code: outcome.statusCode,
      status: outcome.status,
      reason: outcome.reason,
    })
    return hookError(502, "Échec de l'envoi du SMS")
  }

  logger.info("[send-sms-at] SMS accepté par AT", {
    to: masked,
    sandbox,
    sender: (env.atSenderId || "").trim() ? "custom" : "default",
    status_code: outcome.statusCode,
    message_id: outcome.messageId,
  })
  return jsonResponse(200, {})
}
