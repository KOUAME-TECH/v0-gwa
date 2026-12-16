import { type OrderLifecycle, deriveLifecycle, isOrderLifecycle } from "@/lib/orders/lifecycle"

/**
 * B4 (#109) — matrice des transitions de statut autorisées à un admin (drapeau admin_order_transitions).
 * Drapeau éteint : PATCH /api/admin/orders/[id] inchangé.
 *
 * Règles (drapeau allumé) :
 *  - transition hors matrice → 409 TRANSITION_FORBIDDEN ;
 *  - « paid » seulement si le paiement est déjà vérifié par le prestataire (payment_status = paid,
 *    posé par le webhook) ; l'admin ne force plus jamais payment_status → 409 PAYMENT_NOT_VERIFIED ;
 *  - remboursement (refund) ou annulation d'une commande payée → 409 REFUND_REQUIRES_LEDGER :
 *    la contre-passation au grand livre toucherait le wallet / la 082, hors périmètre. La tentative est
 *    journalisée ; le remboursement reste à traiter par le flux financier dédié.
 *  - litige : résolution par /admin/disputes uniquement (aucune sortie depuis « disputed » ici).
 */
export const ADMIN_ORDER_TRANSITIONS: Record<OrderLifecycle, readonly OrderLifecycle[]> = {
  pending: ["paid", "cancelled"],
  paid: ["processing", "disputed"],
  processing: ["shipped", "disputed"],
  shipped: ["delivered", "disputed"],
  delivered: ["completed", "disputed"],
  completed: [],
  cancelled: [],
  disputed: [],
}

export type AdminTransitionCode = "TRANSITION_FORBIDDEN" | "PAYMENT_NOT_VERIFIED" | "REFUND_REQUIRES_LEDGER"

export type AdminTransitionCheck =
  | { ok: true; from: OrderLifecycle; to: OrderLifecycle }
  | { ok: false; from: OrderLifecycle; to: string; code: AdminTransitionCode; message: string }

export interface OrderTransitionInput {
  status?: string | null
  payment_status?: string | null
  escrow_status?: string | null
  confirmed_by_buyer_at?: string | null
  lifecycle_status?: string | null
}

/** Paiement vérifié = statut posé par le prestataire (webhook), jamais par l'admin. */
export function isPaymentVerified(order: OrderTransitionInput): boolean {
  return order.payment_status === "paid" || order.escrow_status === "held"
}

export function currentLifecycle(order: OrderTransitionInput): OrderLifecycle {
  return deriveLifecycle(order)
}

export function checkAdminOrderTransition(
  order: OrderTransitionInput,
  target: string,
  opts: { refund?: boolean } = {},
): AdminTransitionCheck {
  const from = currentLifecycle(order)
  if (opts.refund) {
    return {
      ok: false,
      from,
      to: "cancelled",
      code: "REFUND_REQUIRES_LEDGER",
      message:
        "Remboursement refusé ici : la contre-passation au grand livre n'est pas disponible dans le back-office. Passer par le flux financier dédié.",
    }
  }
  if (!isOrderLifecycle(target) || !ADMIN_ORDER_TRANSITIONS[from].includes(target)) {
    return { ok: false, from, to: target, code: "TRANSITION_FORBIDDEN", message: `Transition « ${from} » → « ${target} » non autorisée.` }
  }
  if (target === "paid" && !isPaymentVerified(order)) {
    return {
      ok: false,
      from,
      to: target,
      code: "PAYMENT_NOT_VERIFIED",
      message: "Impossible de marquer « payée » sans paiement vérifié par le prestataire.",
    }
  }
  if (target === "cancelled" && isPaymentVerified(order)) {
    return {
      ok: false,
      from,
      to: target,
      code: "REFUND_REQUIRES_LEDGER",
      message: "Commande payée : l'annulation exige un remboursement tracé au grand livre (hors back-office).",
    }
  }
  return { ok: true, from, to: target }
}
