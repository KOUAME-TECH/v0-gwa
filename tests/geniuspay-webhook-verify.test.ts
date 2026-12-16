import { createHmac } from "crypto"
import { beforeEach, describe, expect, it, vi } from "vitest"

const {
  getPayment,
  resolveGeniusPayWebhookSecret,
  getGeniusPayMode,
  settleRpc,
  createAdminClient,
} = vi.hoisted(() => ({
  getPayment: vi.fn(),
  resolveGeniusPayWebhookSecret: vi.fn(),
  getGeniusPayMode: vi.fn(),
  settleRpc: vi.fn(),
  createAdminClient: vi.fn(),
}))

vi.mock("@/lib/payment/geniuspay", () => ({
  getPayment,
  getGeniusPayPayment: getPayment,
  resolveGeniusPayWebhookSecret,
  getGeniusPayMode,
}))

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient,
}))

import { handleGeniusPayWebhook } from "@/lib/payment/geniuspay-webhook-handler"

const SECRET = "whsec_test_local"
const ORDER_ID = "ord-1"
const REFERENCE = "GP-REF-100"

function sign(raw: string, ts: string, secret = SECRET) {
  return createHmac("sha256", secret).update(`${ts}.${raw}`).digest("hex")
}

function headersFor(raw: string, extra?: Record<string, string>) {
  const ts = String(Math.floor(Date.now() / 1000))
  return new Headers({
    "x-webhook-signature": sign(raw, ts),
    "x-webhook-timestamp": ts,
    ...extra,
  })
}

type OrderRow = {
  id: string
  total_amount: number
  payment_status: string
  escrow_status: string
  fulfillment_mode: string
  currency: string
}

function mockAdmin(opts: {
  order: OrderRow | null
  lookupError?: { message: string } | null
}) {
  createAdminClient.mockReturnValue({
    from(table: string) {
      if (table === "orders") {
        return {
          select() {
            return {
              eq() {
                return {
                  maybeSingle: async () => ({
                    data: opts.lookupError ? null : opts.order,
                    error: opts.lookupError ?? null,
                  }),
                }
              },
            }
          },
        }
      }
      throw new Error(`unexpected table ${table}`)
    },
    rpc: settleRpc,
  })
}

const pendingOrder: OrderRow = {
  id: ORDER_ID,
  total_amount: 500,
  payment_status: "pending",
  escrow_status: "none",
  fulfillment_mode: "standard",
  currency: "XOF",
}

const completedPayment = {
  reference: REFERENCE,
  amount: 500,
  currency: "XOF",
  status: "completed",
  fees: 15,
  net_amount: 485,
  environment: "live",
  metadata: { order_id: ORDER_ID },
}

function completedWebhookRaw() {
  return JSON.stringify({ reference: REFERENCE, status: "completed", amount: 500 })
}

describe("handleGeniusPayWebhook — règlement atomique via RPC", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resolveGeniusPayWebhookSecret.mockResolvedValue(SECRET)
    getGeniusPayMode.mockReturnValue("live")
    settleRpc.mockResolvedValue({
      data: { ok: true, already_paid: false, repaired: false },
      error: null,
    })
  })

  it("rejette une signature HMAC invalide sans appeler GET", async () => {
    mockAdmin({ order: pendingOrder })
    const raw = completedWebhookRaw()
    const ts = String(Math.floor(Date.now() / 1000))
    const headers = new Headers({
      "x-webhook-signature": "deadbeef",
      "x-webhook-timestamp": ts,
    })
    const result = await handleGeniusPayWebhook(raw, headers)
    expect(result.status).toBe(401)
    expect(result.body.error).toBe("Signature invalide")
    expect(getPayment).not.toHaveBeenCalled()
  })

  it("signe le corps brut (timestamp.raw) et pas JSON.stringify re-sérialisé", async () => {
    mockAdmin({ order: pendingOrder })
    getPayment.mockResolvedValue({ ok: true, data: completedPayment })
    const raw = '{ "reference": "GP-REF-100", "status": "completed", "amount": 500 }'
    const result = await handleGeniusPayWebhook(raw, headersFor(raw))
    expect(result.status).toBe(200)
    expect(result.body.verified).toBe(true)
    expect(getPayment).toHaveBeenCalledWith(REFERENCE, "live")
  })

  it("renvoie 503 si le GET GeniusPay échoue, sans appeler la RPC", async () => {
    mockAdmin({ order: pendingOrder })
    getPayment.mockResolvedValue({ ok: false, error: "GENIUSPAY_HTTP_500" })
    const result = await handleGeniusPayWebhook(completedWebhookRaw(), headersFor(completedWebhookRaw()))
    expect(result.status).toBe(503)
    expect(result.body.code).toBe("GENIUSPAY_HTTP_500")
    expect(settleRpc).not.toHaveBeenCalled()
  })

  it("renvoie 503 si GeniusPay est injoignable", async () => {
    mockAdmin({ order: pendingOrder })
    getPayment.mockRejectedValue(new Error("fetch failed"))
    const result = await handleGeniusPayWebhook(completedWebhookRaw(), headersFor(completedWebhookRaw()))
    expect(result.status).toBe(503)
    expect(result.body.code).toBe("GENIUSPAY_REQUEST_FAILED")
    expect(settleRpc).not.toHaveBeenCalled()
  })

  it("renvoie 422 si le montant GET ne correspond pas", async () => {
    mockAdmin({ order: pendingOrder })
    getPayment.mockResolvedValue({ ok: true, data: { ...completedPayment, amount: 999 } })
    const result = await handleGeniusPayWebhook(completedWebhookRaw(), headersFor(completedWebhookRaw()))
    expect(result.status).toBe(422)
    expect(settleRpc).not.toHaveBeenCalled()
  })

  it("renvoie 422 si la devise GET ne correspond pas", async () => {
    mockAdmin({ order: pendingOrder })
    getPayment.mockResolvedValue({ ok: true, data: { ...completedPayment, currency: "EUR" } })
    const result = await handleGeniusPayWebhook(completedWebhookRaw(), headersFor(completedWebhookRaw()))
    expect(result.status).toBe(422)
    expect(settleRpc).not.toHaveBeenCalled()
  })

  it("renvoie 422 si la référence GET ne correspond pas", async () => {
    mockAdmin({ order: pendingOrder })
    getPayment.mockResolvedValue({ ok: true, data: { ...completedPayment, reference: "OTHER-REF" } })
    const result = await handleGeniusPayWebhook(completedWebhookRaw(), headersFor(completedWebhookRaw()))
    expect(result.status).toBe(422)
    expect(settleRpc).not.toHaveBeenCalled()
  })

  it("renvoie 422 si metadata.order_id est présent et différent", async () => {
    mockAdmin({ order: pendingOrder })
    getPayment.mockResolvedValue({
      ok: true,
      data: { ...completedPayment, metadata: { order_id: "autre-commande" } },
    })
    const result = await handleGeniusPayWebhook(completedWebhookRaw(), headersFor(completedWebhookRaw()))
    expect(result.status).toBe(422)
    expect(settleRpc).not.toHaveBeenCalled()
  })

  it("accepte un paiement sans order_id quand montant, devise et référence concordent", async () => {
    mockAdmin({ order: pendingOrder })
    getPayment.mockResolvedValue({ ok: true, data: { ...completedPayment, metadata: {} } })
    const result = await handleGeniusPayWebhook(completedWebhookRaw(), headersFor(completedWebhookRaw()))
    expect(result.status).toBe(200)
    expect(result.body.verified).toBe(true)
    expect(settleRpc).toHaveBeenCalledWith("gwa_settle_geniuspay_payment", {
      p_order_id: ORDER_ID,
      p_reference: REFERENCE,
    })
  })

  it("n'accepte que le statut GET completed (pending → ACK sans règlement)", async () => {
    mockAdmin({ order: pendingOrder })
    getPayment.mockResolvedValue({ ok: true, data: { ...completedPayment, status: "pending" } })
    const raw = JSON.stringify({ reference: REFERENCE, status: "completed", amount: 500 })
    const result = await handleGeniusPayWebhook(raw, headersFor(raw))
    expect(result.status).toBe(200)
    expect(result.body.pending).toBe(true)
    expect(settleRpc).not.toHaveBeenCalled()
  })

  it("n'accepte plus success/paid sur le seul payload : le GET doit être completed", async () => {
    mockAdmin({ order: pendingOrder })
    getPayment.mockResolvedValue({ ok: true, data: { ...completedPayment, status: "success" } })
    const raw = JSON.stringify({ reference: REFERENCE, status: "success", amount: 500 })
    const result = await handleGeniusPayWebhook(raw, headersFor(raw))
    expect(result.status).toBe(200)
    expect(result.body.pending).toBe(true)
    expect(settleRpc).not.toHaveBeenCalled()
  })

  it("règle via la RPC même si l'enveloppe dit pending (le GET fait foi)", async () => {
    mockAdmin({ order: pendingOrder })
    getPayment.mockResolvedValue({ ok: true, data: completedPayment })
    const raw = JSON.stringify({ reference: REFERENCE, status: "pending", amount: 1 })
    const result = await handleGeniusPayWebhook(raw, headersFor(raw))
    expect(result.status).toBe(200)
    expect(result.body.verified).toBe(true)
    expect(settleRpc).toHaveBeenCalledWith("gwa_settle_geniuspay_payment", {
      p_order_id: ORDER_ID,
      p_reference: REFERENCE,
    })
  })

  it("la RPC porte commande + séquestre + grand livre : aucune écriture applicative séparée", async () => {
    mockAdmin({ order: pendingOrder })
    getPayment.mockResolvedValue({ ok: true, data: completedPayment })
    const result = await handleGeniusPayWebhook(completedWebhookRaw(), headersFor(completedWebhookRaw()))
    expect(result.status).toBe(200)
    expect(result.body.verified).toBe(true)
    expect(result.body.repaired).toBe(false)
    expect(settleRpc).toHaveBeenCalledTimes(1)
  })

  it("accepte le franc XOF arrondi à l'initiation (500,4 → 500)", async () => {
    mockAdmin({ order: { ...pendingOrder, total_amount: 500.4 } })
    getPayment.mockResolvedValue({ ok: true, data: completedPayment })
    const result = await handleGeniusPayWebhook(completedWebhookRaw(), headersFor(completedWebhookRaw()))
    expect(result.status).toBe(200)
    expect(result.body.verified).toBe(true)
  })

  it("revérifie une commande déjà payée et laisse la RPC réparer un état partiel", async () => {
    mockAdmin({ order: { ...pendingOrder, payment_status: "paid" } })
    getPayment.mockResolvedValue({ ok: true, data: completedPayment })
    settleRpc.mockResolvedValue({
      data: { ok: true, already_paid: true, repaired: true },
      error: null,
    })
    const result = await handleGeniusPayWebhook(completedWebhookRaw(), headersFor(completedWebhookRaw()))
    expect(result.status).toBe(200)
    expect(result.body.verified).toBe(true)
    expect(result.body.repaired).toBe(true)
    expect(result.body.idempotent).toBe(true)
    expect(getPayment).toHaveBeenCalledWith(REFERENCE, "live")
    expect(settleRpc).toHaveBeenCalled()
  })

  it("renvoie 503 si la RPC de règlement échoue (rediffusion attendue, pas d'état partiel)", async () => {
    mockAdmin({ order: pendingOrder })
    getPayment.mockResolvedValue({ ok: true, data: completedPayment })
    settleRpc.mockResolvedValue({
      data: null,
      error: { message: "function gwa_settle_geniuspay_payment does not exist" },
    })
    const result = await handleGeniusPayWebhook(completedWebhookRaw(), headersFor(completedWebhookRaw()))
    expect(result.status).toBe(503)
    expect(result.body.code).toBe("GENIUSPAY_SETTLEMENT_PENDING")
  })

  it("renvoie 503 si la RPC renvoie une réponse invalide", async () => {
    mockAdmin({ order: pendingOrder })
    getPayment.mockResolvedValue({ ok: true, data: completedPayment })
    settleRpc.mockResolvedValue({ data: { ok: false }, error: null })
    const result = await handleGeniusPayWebhook(completedWebhookRaw(), headersFor(completedWebhookRaw()))
    expect(result.status).toBe(503)
    expect(result.body.code).toBe("GENIUSPAY_SETTLEMENT_PENDING")
  })

  it("refuse une enveloppe sandbox en mode live sans appeler GET", async () => {
    mockAdmin({ order: pendingOrder })
    const raw = JSON.stringify({
      reference: REFERENCE,
      status: "completed",
      amount: 500,
      environment: "sandbox",
    })
    const result = await handleGeniusPayWebhook(raw, headersFor(raw))
    expect(result.status).toBe(409)
    expect(getPayment).not.toHaveBeenCalled()
    expect(settleRpc).not.toHaveBeenCalled()
  })

  it("ignore un en-tête sandbox non signé si l'enveloppe et le GET sont live", async () => {
    mockAdmin({ order: pendingOrder })
    getPayment.mockResolvedValue({ ok: true, data: completedPayment })
    const raw = JSON.stringify({
      reference: REFERENCE,
      status: "completed",
      amount: 500,
      environment: "live",
    })
    const result = await handleGeniusPayWebhook(
      raw,
      headersFor(raw, { "x-webhook-environment": "sandbox" }),
    )
    expect(result.status).toBe(200)
    expect(result.body.verified).toBe(true)
    expect(getPayment).toHaveBeenCalledWith(REFERENCE, "live")
  })

  it("refuse un paiement GET sandbox en mode live", async () => {
    mockAdmin({ order: pendingOrder })
    getPayment.mockResolvedValue({
      ok: true,
      data: { ...completedPayment, environment: "sandbox" },
    })
    const raw = JSON.stringify({
      reference: REFERENCE,
      status: "completed",
      amount: 500,
      environment: "live",
    })
    const result = await handleGeniusPayWebhook(raw, headersFor(raw))
    expect(result.status).toBe(409)
    expect(result.body.error).toBe("Paiement sandbox refusé en mode live")
    expect(settleRpc).not.toHaveBeenCalled()
  })

  it("vérifie en sandbox quand le mode et l'enveloppe sont sandbox", async () => {
    mockAdmin({ order: pendingOrder })
    getGeniusPayMode.mockReturnValue("sandbox")
    getPayment.mockResolvedValue({
      ok: true,
      data: { ...completedPayment, environment: "sandbox" },
    })
    const raw = JSON.stringify({
      reference: REFERENCE,
      status: "completed",
      amount: 500,
      environment: "sandbox",
    })
    const result = await handleGeniusPayWebhook(raw, headersFor(raw))
    expect(result.status).toBe(200)
    expect(result.body.verified).toBe(true)
    expect(getPayment).toHaveBeenCalledWith(REFERENCE, "sandbox")
  })

  it("renvoie 503 si la lecture de la commande échoue", async () => {
    mockAdmin({ order: null, lookupError: { message: "connection reset" } })
    const result = await handleGeniusPayWebhook(completedWebhookRaw(), headersFor(completedWebhookRaw()))
    expect(result.status).toBe(503)
    expect(getPayment).not.toHaveBeenCalled()
    expect(settleRpc).not.toHaveBeenCalled()
  })
})
