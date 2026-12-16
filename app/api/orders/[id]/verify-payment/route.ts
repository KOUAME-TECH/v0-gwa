import { type NextRequest, NextResponse } from "next/server"
import { createClient } from "@/lib/supabase/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { checkRateLimit } from "@/lib/security/rate-limiter"
import { getGeniusPayPayment } from "@/lib/payment/geniuspay"
import {
  isGeniusPayPaymentForOrder,
  isGeniusPaySuccessStatus,
  parseGeniusPayPayment,
} from "@/lib/payment/geniuspay-validation"

type Ctx = { params: Promise<{ id: string }> }

export async function POST(_request: NextRequest, context: Ctx) {
  try {
    const rate = await checkRateLimit("PAYMENT")
    if (!rate.success) {
      return NextResponse.json({ error: "Trop de tentatives" }, { status: 429 })
    }

    const { id } = await context.params
    const supabase = await createClient()
    const {
      data: { user },
    } = await supabase.auth.getUser()
    if (!user) return NextResponse.json({ error: "Non authentifié" }, { status: 401 })

    const { data: order, error: orderError } = await supabase
      .from("orders")
      .select("id, buyer_id, total_amount, currency, payment_status, payment_method, payment_reference")
      .eq("id", id)
      .maybeSingle()
    if (orderError) throw orderError
    if (!order) return NextResponse.json({ error: "Commande introuvable" }, { status: 404 })
    if (order.currency !== "XOF") {
      return NextResponse.json(
        { error: "Devise de paiement non prise en charge", code: "UNSUPPORTED_CURRENCY" },
        { status: 422 },
      )
    }
    if (order.buyer_id !== user.id) {
      return NextResponse.json({ error: "Accès refusé" }, { status: 403 })
    }
    if (
      order.payment_status === "paid" &&
      (order.payment_method !== "geniuspay" || !order.payment_reference)
    ) {
      return NextResponse.json({ status: "paid" })
    }
    if (order.payment_method !== "geniuspay" || !order.payment_reference) {
      return NextResponse.json({ error: "Référence GeniusPay introuvable" }, { status: 409 })
    }

    const result = await getGeniusPayPayment(order.payment_reference)
    if (!result.ok || !result.data) {
      return NextResponse.json(
        { error: "Statut GeniusPay temporairement indisponible", code: result.error },
        { status: 502 },
      )
    }

    const payment = parseGeniusPayPayment(result.data)
    if (!payment) {
      return NextResponse.json({ error: "Réponse GeniusPay invalide" }, { status: 502 })
    }
    if (
      !isGeniusPayPaymentForOrder(
        payment,
        {
        id: order.id,
        userId: order.buyer_id,
        totalAmount: Math.round(Number(order.total_amount)),
        reference: order.payment_reference,
      })
    ) {
      console.error("[api/orders/verify-payment] GeniusPay payment/order mismatch", {
        orderId: id,
        reference: order.payment_reference,
      })
      return NextResponse.json({ error: "Données de paiement non concordantes" }, { status: 422 })
    }

    if (payment.status === "failed" || payment.status === "cancelled") {
      if (order.payment_status === "paid") {
        return NextResponse.json(
          {
            error: "Statut GeniusPay incompatible avec la commande payée",
            code: "PAYMENT_STATE_MISMATCH",
          },
          { status: 409 },
        )
      }
      const admin = createAdminClient()
      const { data: failed, error: failureError } = await admin
        .from("orders")
        .update({ payment_status: "failed", updated_at: new Date().toISOString() })
        .eq("id", id)
        .in("payment_status", ["pending", "processing"])
        .eq("payment_reference", payment.reference)
        .select("id")
        .maybeSingle()
      if (failureError) throw failureError
      return NextResponse.json({ status: failed ? "failed" : "pending" })
    }

    if (!isGeniusPaySuccessStatus(payment.status)) {
      return NextResponse.json({ status: "pending" })
    }

    const admin = createAdminClient()
    const { data: settlement, error: settlementError } = await admin.rpc(
      "gwa_settle_geniuspay_payment",
      { p_order_id: id, p_reference: payment.reference },
    )
    if (settlementError) {
      console.error("[api/orders/verify-payment] settlement", settlementError.message)
      return NextResponse.json(
        {
          error: "Le paiement a été vérifié mais son enregistrement est en attente de reprise.",
          code: "SETTLEMENT_PENDING",
        },
        { status: 503 },
      )
    }
    if (!settlement || typeof settlement !== "object" || settlement.ok !== true) {
      console.error("[api/orders/verify-payment] invalid settlement response", settlement)
      return NextResponse.json(
        {
          error: "Le paiement a été vérifié mais son enregistrement doit être réconcilié.",
          code: "SETTLEMENT_PENDING",
        },
        { status: 503 },
      )
    }
    return NextResponse.json({ status: "paid", repaired: settlement.repaired === true })
  } catch (err) {
    console.error("[api/orders/verify-payment]", err)
    return NextResponse.json({ error: "Erreur serveur" }, { status: 500 })
  }
}
