import { type NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { checkRateLimit } from "@/lib/security/rate-limiter";
import { sendPushToUser } from "@/lib/notifications/push";
import { formatPhoneE164 } from "@/lib/auth/phone";
import { toGeniusPayAmountXof } from "@/lib/payment/amount";
import {
  createGeniusPayPayment,
  getGeniusPayPayment,
  isGeniusPayConfigured,
} from "@/lib/payment/geniuspay";
import {
  isGeniusPayPaymentForOrder,
  isGeniusPaySuccessStatus,
  parseGeniusPayPayment,
} from "@/lib/payment/geniuspay-validation";

type Ctx = { params: Promise<{ id: string }> };

function allowPaymentSimulation() {
  return (
    process.env.ALLOW_PAYMENT_SIMULATION === "true" &&
    process.env.NODE_ENV !== "production"
  );
}

function appOrigin(request: NextRequest) {
  const env = (process.env.NEXT_PUBLIC_APP_URL || "")
    .trim()
    .replace(/^"|"$/g, "")
    .replace(/\/$/, "");
  try {
    const url = new URL(env);
    if (url.protocol === "https:" || url.protocol === "http:") return url.origin;
  } catch {
    /* origin de secours */
  }
  const host = (
    request.headers.get("x-forwarded-host") ||
    request.headers.get("host") ||
    ""
  )
    .split(",")[0]
    .trim();
  if (host && !host.startsWith("localhost") && !host.startsWith("127.")) {
    return `https://${host}`;
  }
  return "https://mygwa.org";
}

export async function POST(request: NextRequest, context: Ctx) {
  try {
    const rate = await checkRateLimit("PAYMENT");
    if (!rate.success)
      return NextResponse.json(
        { error: "Trop de tentatives" },
        { status: 429 },
      );
    const { id } = await context.params;
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user)
      return NextResponse.json({ error: "Non authentifié" }, { status: 401 });

    const { data: order } = await supabase
      .from("orders")
      .select("*")
      .eq("id", id)
      .maybeSingle();
    if (!order)
      return NextResponse.json(
        { error: "Commande introuvable" },
        { status: 404 },
      );
    if (order.buyer_id !== user.id)
      return NextResponse.json({ error: "Accès refusé" }, { status: 403 });
    if (order.payment_status === "paid" || order.escrow_status === "held")
      return NextResponse.json({ error: "Déjà payée" }, { status: 400 });

    const body = await request.json().catch(() => ({}));
    // 087 : phone/email hors liste blanche → lecture service_role de la ligne de l'acheteur (id = session, vérifié ci-dessus).
    const { data: buyerProfile } = await createAdminClient()
      .from("profiles")
      .select("phone, full_name, email")
      .eq("id", user.id)
      .maybeSingle();
    const phone = formatPhoneE164(
      String(body?.phone || order.shipping_phone || buyerProfile?.phone || ""),
      "ci",
    );
    const amount = toGeniusPayAmountXof(Number(order.total_amount) || 0);
    if (amount < 200)
      return NextResponse.json(
        { error: "Montant de commande invalide" },
        { status: 400 },
      );
    const admin = createAdminClient();
    const reference = `GWA-${id}-${Date.now().toString(36)}`;

    if (await isGeniusPayConfigured()) {
      // Idempotence : si un checkout GeniusPay est déjà en cours, ne pas en recréer.
      if (
        ["pending", "processing", "failed"].includes(order.payment_status) &&
        order.payment_method === "geniuspay" &&
        order.payment_reference
      ) {
        const existing = await getGeniusPayPayment(String(order.payment_reference))
        if (!existing.ok || !existing.data) {
          return NextResponse.json(
            { error: "Statut du paiement précédent indisponible. Aucune nouvelle tentative n’a été créée.", code: "PAYMENT_STATUS_UNAVAILABLE" },
            { status: 503 },
          )
        }
        const existingPayment = parseGeniusPayPayment(existing.data)
        if (
          !existingPayment ||
          !isGeniusPayPaymentForOrder(existingPayment, {
            id,
            userId: user.id,
            totalAmount: amount,
            reference: String(order.payment_reference),
          })
        ) {
          console.error("[api/orders/pay] existing GeniusPay payment mismatch", {
            orderId: id,
            reference: order.payment_reference,
          })
          return NextResponse.json(
            { error: "Le paiement précédent ne correspond pas à cette commande.", code: "PAYMENT_MISMATCH" },
            { status: 422 },
          )
        }
        if (isGeniusPaySuccessStatus(existingPayment.status)) {
          const { data: settlement, error: settlementError } = await admin.rpc(
            "gwa_settle_geniuspay_payment",
            { p_order_id: id, p_reference: String(order.payment_reference) },
          )
          if (settlementError || !settlement || typeof settlement !== "object" || settlement.ok !== true) {
            console.error("[api/orders/pay] existing payment settlement", settlementError?.message || settlement)
            return NextResponse.json(
              { error: "Paiement confirmé par le prestataire, enregistrement à reprendre.", code: "SETTLEMENT_PENDING" },
              { status: 503 },
            )
          }
          return NextResponse.json({
            status: "paid",
            reference: order.payment_reference,
            repaired: settlement.repaired === true,
          })
        }
        if (existingPayment.status === "pending") {
          const existingUrl = existing.data.payment_url || existing.data.checkout_url
          if (existingUrl) {
            return NextResponse.json({
              status: "redirect_required",
              reference: order.payment_reference,
              payment_url: existingUrl,
              idempotent: true,
            })
          }
          return NextResponse.json(
            { error: "Le paiement est toujours en attente, mais le lien de reprise est indisponible.", code: "PAYMENT_URL_MISSING" },
            { status: 503 },
          )
        }
        if (existingPayment.status !== "failed" && existingPayment.status !== "cancelled") {
          return NextResponse.json(
            { error: "Statut de paiement non terminal. Aucune nouvelle tentative n’a été créée.", code: "PAYMENT_STATUS_UNRESOLVED" },
            { status: 409 },
          )
        }
      }

      const payment = await createGeniusPayPayment({
        amount,
        orderId: id,
        userId: user.id,
        description: `Commande ${order.order_number}`,
        customer: {
          name: buyerProfile?.full_name || undefined,
          email: buyerProfile?.email || user.email || undefined,
          phone,
          country: "CI",
        },
        metadata: { order_id: id, order_number: order.order_number },
        successUrl: `${appOrigin(request)}/commandes/confirmation/${id}`,
        errorUrl: `${appOrigin(request)}/panier`,
      });
      const paymentUrl = payment.checkout_url || payment.payment_url;
      if (!paymentUrl) {
        console.error("[api/orders/pay] GeniusPay returned no checkout URL", {
          reference: payment.reference,
        });
        return NextResponse.json(
          {
            error: "Lien de paiement indisponible",
            code: "PAYMENT_URL_MISSING",
          },
          { status: 502 },
        );
      }
      // Update conditionnel : évite d'écraser un paiement déjà marqué paid en course.
      const { data: updatedRows, error: orderUpdateError } = await admin
        .from("orders")
        .update({
          payment_reference: payment.reference,
          payment_method: "geniuspay",
          // Pas de 'processing' : orders_payment_status_check (prod) n'accepte que
          // pending, paid, failed, refunded. La commande reste pending avec sa référence.
          updated_at: new Date().toISOString(),
        })
        .eq("id", id)
        .in("payment_status", ["pending", "failed", "processing"])
        .not("payment_status", "eq", "paid")
        .select("id");
      if (orderUpdateError) {
        console.error("[api/orders/pay] order update", orderUpdateError);
        return NextResponse.json(
          {
            error: "Impossible d'enregistrer le paiement",
            code: "PAYMENT_STATE_FAILED",
          },
          { status: 500 },
        );
      }
      if (!updatedRows?.length) {
        return NextResponse.json(
          { error: "État de paiement concurrent — réessayez", code: "PAYMENT_RACE" },
          { status: 409 },
        );
      }
      await admin
        .from("order_audit_log")
        .insert({
          order_id: id,
          performed_by: user.id,
          action: "geniuspay_payment_initiated",
          new_value: "processing",
          notes: `reference=${payment.reference}`,
        });
      return NextResponse.json({
        status: "redirect_required",
        reference: payment.reference,
        payment_url: paymentUrl,
      });
    }

    if (!allowPaymentSimulation())
      return NextResponse.json(
        {
          error: "Le paiement n’est pas disponible pour le moment. Réessaie plus tard.",
          code: "PAYMENT_PROVIDER_MISSING",
        },
        { status: 503 },
      );
    await admin
      .from("orders")
      .update({
        payment_status: "paid",
        escrow_status: "held",
        status: "confirmed",
        payment_reference: reference,
        payment_method: "simulation",
        updated_at: new Date().toISOString(),
      })
      .eq("id", id);
    await admin
      .from("escrow_transactions")
      .update({
        status: "held",
        payment_reference: reference,
        paid_at: new Date().toISOString(),
      })
      .eq("order_id", id)
      .eq("tranche_numero", 1);
    await admin
      .from("order_audit_log")
      .insert({
        order_id: id,
        performed_by: user.id,
        action: "payment_simulated",
        new_value: "held",
        notes: "Simulation locale uniquement",
      });
    await admin
      .from("notifications")
      .insert({
        user_id: order.seller_id,
        type: "order",
        title: "Paiement reçu (escrow)",
        message: `Commande ${order.order_number} payée — fonds en séquestre`,
        body: `Commande ${order.order_number} payée`,
        link: "/dashboard/commandes",
        is_read: false,
        read: false,
      });
    void sendPushToUser(supabase as never, order.seller_id, {
      title: "Paiement escrow GWA",
      body: `${order.order_number} — fonds sécurisés`,
      url: "/dashboard/commandes",
    });
    return NextResponse.json({
      status: "paid_simulated",
      reference,
      escrow_status: "held",
    });
  } catch (err) {
    console.error("[api/orders/pay]", err);
    return NextResponse.json({ error: "Erreur serveur" }, { status: 500 });
  }
}
