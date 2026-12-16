import { afterEach, describe, expect, it, vi } from "vitest"
import { readFileSync } from "node:fs"
import {
  AT_LIVE_MESSAGING_URL,
  AT_SANDBOX_MESSAGING_URL,
  buildAtRequest,
  buildOtpMessage,
  maskPhoneForLog,
  parseAtResponse,
  selectAtEndpoint,
  toE164,
} from "@/lib/sms/africastalking"
import {
  decodeHookSecret,
  handleSendSmsHook,
  verifyStandardWebhook,
} from "@/lib/sms/send-sms-hook"

// Données entièrement factices : aucun secret ni numéro réel.
const FAKE_SECRET_B64 = Buffer.from("secret-de-test-uniquement-0000").toString("base64")
const HOOK_SECRET = `v1,whsec_${FAKE_SECRET_B64}`
const FAKE_PHONE = "2250700000042"
const FAKE_OTP = "482913"

async function sign(body: string, opts: { id?: string; ts?: number; secretB64?: string } = {}) {
  const id = opts.id ?? "msg_test_1"
  const ts = String(opts.ts ?? Math.floor(Date.now() / 1000))
  const key = Buffer.from(opts.secretB64 ?? FAKE_SECRET_B64, "base64")
  const cryptoKey = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const mac = await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(`${id}.${ts}.${body}`))
  return {
    "webhook-id": id,
    "webhook-timestamp": ts,
    "webhook-signature": `v1,${Buffer.from(mac).toString("base64")}`,
  }
}

function payload(phone = FAKE_PHONE, otp = FAKE_OTP) {
  return JSON.stringify({ user: { id: "u1", phone }, sms: { otp } })
}

async function signedRequest(body: string, extra: Record<string, string> = {}, signOpts = {}) {
  const headers = { "content-type": "application/json", ...(await sign(body, signOpts)), ...extra }
  return new Request("https://example.test/send-sms-at", { method: "POST", headers, body })
}

function atResponse(status: number, recipients: unknown[], message = "Sent to 1/1") {
  return new Response(JSON.stringify({ SMSMessageData: { Message: message, Recipients: recipients } }), {
    status,
    headers: { "content-type": "application/json" },
  })
}

const env = { hookSecret: HOOK_SECRET, atUsername: "gwa_test", atApiKey: "fake-at-key", atSenderId: "" }
const silent = { info: vi.fn(), error: vi.fn() }

afterEach(() => {
  vi.restoreAllMocks()
  silent.info.mockClear()
  silent.error.mockClear()
})

describe("lib/sms/africastalking — logique pure", () => {
  it("choisit l'URL sandbox seulement si AT_USERNAME vaut sandbox", () => {
    expect(selectAtEndpoint("sandbox")).toBe(AT_SANDBOX_MESSAGING_URL)
    expect(selectAtEndpoint(" SandBox ")).toBe(AT_SANDBOX_MESSAGING_URL)
    expect(selectAtEndpoint("gwa_test")).toBe(AT_LIVE_MESSAGING_URL)
  })

  it("construit la requête form-urlencoded sans from si AT_SENDER_ID absent", () => {
    const req = buildAtRequest({ username: "gwa_test", apiKey: "k" }, "+2250700000042", "msg")
    expect(req.url).toBe(AT_LIVE_MESSAGING_URL)
    expect(req.method).toBe("POST")
    expect(req.headers.apiKey).toBe("k")
    expect(req.headers["Content-Type"]).toBe("application/x-www-form-urlencoded")
    const p = new URLSearchParams(req.body)
    expect(p.get("username")).toBe("gwa_test")
    expect(p.get("to")).toBe("+2250700000042")
    expect(p.get("message")).toBe("msg")
    expect(p.has("from")).toBe(false)
  })

  it("ajoute from seulement si AT_SENDER_ID est défini", () => {
    const req = buildAtRequest({ username: "sandbox", apiKey: "k", senderId: " GWA " }, "+2250700000042", "m")
    expect(req.url).toBe(AT_SANDBOX_MESSAGING_URL)
    expect(new URLSearchParams(req.body).get("from")).toBe("GWA")
    const blank = buildAtRequest({ username: "x", apiKey: "k", senderId: "   " }, "+2250700000042", "m")
    expect(new URLSearchParams(blank.body).has("from")).toBe(false)
  })

  it("normalise le numéro Supabase (sans +) en E.164", () => {
    expect(toE164("2250700000042")).toBe("+2250700000042")
    expect(toE164("+225 07 00 00 00 42")).toBe("+2250700000042")
    expect(toE164("002250700000042")).toBe("+2250700000042")
    expect(toE164("")).toBeNull()
    expect(toE164("abc")).toBeNull()
  })

  it("interprète 101 comme succès, et 100/102 comme acceptés", () => {
    for (const code of [100, 101, 102]) {
      const out = parseAtResponse(201, JSON.stringify({ SMSMessageData: { Recipients: [{ statusCode: code, status: "Success", messageId: "ATXid_1" }] } }))
      expect(out.ok).toBe(true)
      expect(out.statusCode).toBe(code)
    }
  })

  it("détecte les échecs AT (numéro invalide, solde, HTTP 401, non JSON, sans destinataire)", () => {
    expect(parseAtResponse(201, JSON.stringify({ SMSMessageData: { Recipients: [{ statusCode: 403, status: "InvalidPhoneNumber" }] } }))).toMatchObject({ ok: false, statusCode: 403 })
    expect(parseAtResponse(201, JSON.stringify({ SMSMessageData: { Recipients: [{ statusCode: 405, status: "InsufficientBalance" }] } })).ok).toBe(false)
    expect(parseAtResponse(401, JSON.stringify({ SMSMessageData: { Message: "bad key", Recipients: [] } }))).toMatchObject({ ok: false, reason: "http_401" })
    expect(parseAtResponse(502, "<html>bad gateway</html>")).toMatchObject({ ok: false, reason: "reponse_non_json_http_502" })
    expect(parseAtResponse(201, JSON.stringify({ SMSMessageData: { Recipients: [] } })).ok).toBe(false)
  })

  it("masque le numéro en ne gardant que les 3 derniers chiffres", () => {
    expect(maskPhoneForLog("+2250700000042")).toBe("***042")
    expect(maskPhoneForLog("2250700000042")).toBe("***042")
    expect(maskPhoneForLog("1234")).toBe("***34")
    expect(maskPhoneForLog("")).toBe("***")
    expect(maskPhoneForLog(null)).toBe("***")
  })

  it("message court en français contenant le code, sur un segment", () => {
    const m = buildOtpMessage("123456")
    expect(m).toContain("123456")
    expect(m.length).toBeLessThanOrEqual(160)
  })
})

describe("signature Standard Webhooks", () => {
  it("décode v1,whsec_ et whsec_", () => {
    expect(decodeHookSecret(HOOK_SECRET)).not.toBeNull()
    expect(decodeHookSecret(`whsec_${FAKE_SECRET_B64}`)).not.toBeNull()
    expect(decodeHookSecret("")).toBeNull()
    expect(decodeHookSecret(undefined)).toBeNull()
  })

  it("accepte une signature valide et refuse une signature falsifiée ou absente", async () => {
    const body = payload()
    const h = new Headers(await sign(body))
    expect(await verifyStandardWebhook(HOOK_SECRET, h, body)).toEqual({ ok: true })
    expect(await verifyStandardWebhook(HOOK_SECRET, h, body + " ")).toMatchObject({ ok: false })
    expect(await verifyStandardWebhook(HOOK_SECRET, new Headers(), body)).toMatchObject({ ok: false, reason: "entetes_signature_absents" })
    const other = Buffer.from("autre-secret-de-test").toString("base64")
    const h2 = new Headers(await sign(body, { secretB64: other }))
    expect(await verifyStandardWebhook(HOOK_SECRET, h2, body)).toMatchObject({ ok: false, reason: "signature_invalide" })
  })

  it("refuse un horodatage trop ancien (rejeu)", async () => {
    const body = payload()
    const old = Math.floor(Date.now() / 1000) - 3600
    const h = new Headers(await sign(body, { ts: old }))
    expect(await verifyStandardWebhook(HOOK_SECRET, h, body)).toMatchObject({ ok: false, reason: "horodatage_hors_tolerance" })
  })
})

describe("handleSendSmsHook", () => {
  it("rejette une requête non signée sans appeler AT", async () => {
    const fetchImpl = vi.fn()
    const req = new Request("https://example.test/", { method: "POST", body: payload() })
    const res = await handleSendSmsHook(req, env, { fetchImpl: fetchImpl as unknown as typeof fetch, logger: silent })
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ error: { http_code: 401, message: expect.any(String) } })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it("rejette une signature invalide", async () => {
    const fetchImpl = vi.fn()
    const body = payload()
    const other = Buffer.from("mauvais-secret").toString("base64")
    const req = await signedRequest(body, {}, { secretB64: other })
    const res = await handleSendSmsHook(req, env, { fetchImpl: fetchImpl as unknown as typeof fetch, logger: silent })
    expect(res.status).toBe(401)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it("répond 500 si le secret du hook n'est pas configuré", async () => {
    const fetchImpl = vi.fn()
    const req = await signedRequest(payload())
    const res = await handleSendSmsHook(req, { ...env, hookSecret: "" }, { fetchImpl: fetchImpl as unknown as typeof fetch, logger: silent })
    expect(res.status).toBe(500)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it("répond 500 si AT_API_KEY ou AT_USERNAME manque", async () => {
    const fetchImpl = vi.fn()
    const res = await handleSendSmsHook(await signedRequest(payload()), { ...env, atApiKey: "" }, { fetchImpl: fetchImpl as unknown as typeof fetch, logger: silent })
    expect(res.status).toBe(500)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it("envoie le SMS via AT et renvoie {} en 200", async () => {
    const fetchImpl = vi.fn(async () => atResponse(201, [{ statusCode: 101, status: "Success", number: "+2250700000042", messageId: "ATXid_42" }]))
    const res = await handleSendSmsHook(await signedRequest(payload()), env, { fetchImpl: fetchImpl as unknown as typeof fetch, logger: silent })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({})
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe(AT_LIVE_MESSAGING_URL)
    expect((init.headers as Record<string, string>).apiKey).toBe("fake-at-key")
    const p = new URLSearchParams(String(init.body))
    expect(p.get("to")).toBe("+2250700000042")
    expect(p.get("message")).toContain(FAKE_OTP)
    expect(p.has("from")).toBe(false)
    expect(init.signal).toBeInstanceOf(AbortSignal)
  })

  it("utilise la sandbox si AT_USERNAME=sandbox et from si AT_SENDER_ID défini", async () => {
    const fetchImpl = vi.fn(async () => atResponse(201, [{ statusCode: 101, status: "Success" }]))
    const res = await handleSendSmsHook(await signedRequest(payload()), { ...env, atUsername: "sandbox", atSenderId: "GWA" }, { fetchImpl: fetchImpl as unknown as typeof fetch, logger: silent })
    expect(res.status).toBe(200)
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe(AT_SANDBOX_MESSAGING_URL)
    expect(new URLSearchParams(String(init.body)).get("from")).toBe("GWA")
  })

  it("renvoie une erreur hook si AT refuse", async () => {
    const fetchImpl = vi.fn(async () => atResponse(201, [{ statusCode: 405, status: "InsufficientBalance" }]))
    const res = await handleSendSmsHook(await signedRequest(payload()), env, { fetchImpl: fetchImpl as unknown as typeof fetch, logger: silent })
    expect(res.status).toBe(502)
    expect(await res.json()).toEqual({ error: { http_code: 502, message: expect.any(String) } })
  })

  it("renvoie une erreur hook si AT dépasse le délai", async () => {
    const fetchImpl = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })))
    }))
    const res = await handleSendSmsHook(await signedRequest(payload()), env, { fetchImpl: fetchImpl as unknown as typeof fetch, logger: silent, timeoutMs: 20 })
    expect(res.status).toBe(502)
    const body = await res.json()
    expect(body.error.message).toMatch(/Délai/)
  })

  it("rejette un payload sans numéro ou sans code", async () => {
    const fetchImpl = vi.fn()
    const res = await handleSendSmsHook(await signedRequest(JSON.stringify({ user: {}, sms: {} })), env, { fetchImpl: fetchImpl as unknown as typeof fetch, logger: silent })
    expect(res.status).toBe(400)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it("refuse les méthodes autres que POST", async () => {
    const res = await handleSendSmsHook(new Request("https://example.test/", { method: "GET" }), env, { logger: silent })
    expect(res.status).toBe(405)
  })

  it("ne journalise ni le code OTP, ni la clé AT, ni le secret, ni le numéro complet", async () => {
    const fetchImpl = vi.fn(async () => atResponse(201, [{ statusCode: 101, status: "Success", number: "+2250700000042" }]))
    await handleSendSmsHook(await signedRequest(payload()), env, { fetchImpl: fetchImpl as unknown as typeof fetch, logger: silent })
    const fail = vi.fn(async () => atResponse(201, [{ statusCode: 403, status: "InvalidPhoneNumber" }]))
    await handleSendSmsHook(await signedRequest(payload()), env, { fetchImpl: fail as unknown as typeof fetch, logger: silent })
    await handleSendSmsHook(new Request("https://example.test/", { method: "POST", body: payload() }), env, { logger: silent })
    const logs = JSON.stringify([...silent.info.mock.calls, ...silent.error.mock.calls])
    expect(logs).not.toContain(FAKE_OTP)
    expect(logs).not.toContain("fake-at-key")
    expect(logs).not.toContain(FAKE_SECRET_B64)
    expect(logs).not.toContain("0700000042")
    expect(logs).toContain("***042")
  })

  it("l'Edge Function lit les 4 secrets par Deno.env et délègue au handler", () => {
    const src = readFileSync("supabase/functions/send-sms-at/index.ts", "utf8")
    for (const k of ["SEND_SMS_HOOK_SECRET", "AT_USERNAME", "AT_API_KEY", "AT_SENDER_ID"]) {
      expect(src).toContain(`Deno.env.get("${k}")`)
    }
    expect(src).toContain("lib/sms/send-sms-hook.ts")
    expect(src).not.toMatch(/atsk_|whsec_[A-Za-z0-9+/=]{8,}/)
  })
})
