/**
 * B3 (#108) — âge et seuils SLA des files admin (drapeau admin_sla).
 * Valeurs par défaut proposées par l'audit du 02/12 (décision D9 non tranchée) : lues depuis ce seul
 * endroit, à brancher plus tard sur le registre de paramètres du lot A (clés admin.sla.*).
 */
export type SlaQueue = "kyc" | "support" | "dispute" | "paid_order_unconfirmed"

export const SLA_DEFAULT_HOURS: Record<SlaQueue, number> = {
  kyc: 24,
  support: 48,
  dispute: 72,
  paid_order_unconfirmed: 48,
}

/** Futures clés du registre (lot A). */
export const SLA_PARAMETER_KEYS: Record<SlaQueue, string> = {
  kyc: "admin.sla.kyc_hours",
  support: "admin.sla.support_hours",
  dispute: "admin.sla.dispute_hours",
  paid_order_unconfirmed: "admin.sla.paid_order_unconfirmed_hours",
}

export const SLA_QUEUE_LABELS: Record<SlaQueue, string> = {
  kyc: "Vérification KYC",
  support: "Support",
  dispute: "Litige",
  paid_order_unconfirmed: "Commande payée non confirmée",
}

/** Seuil d'alerte : 75 % du délai consommé. */
export const SLA_WARNING_RATIO = 0.75

export type SlaLevel = "ok" | "warning" | "breached"

export interface SlaState {
  ageHours: number
  thresholdHours: number
  ratio: number
  level: SlaLevel
  breached: boolean
}

export function slaThresholdHours(queue: SlaQueue, overrides?: Partial<Record<SlaQueue, number>>): number {
  const v = overrides?.[queue]
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : SLA_DEFAULT_HOURS[queue]
}

export function computeSla(
  queue: SlaQueue,
  since: string | number | Date | null | undefined,
  now: number = Date.now(),
  overrides?: Partial<Record<SlaQueue, number>>,
): SlaState | null {
  if (since == null) return null
  const t = since instanceof Date ? since.getTime() : typeof since === "number" ? since : Date.parse(since)
  if (!Number.isFinite(t)) return null
  const thresholdHours = slaThresholdHours(queue, overrides)
  const ageHours = Math.max(0, (now - t) / 36e5)
  const ratio = ageHours / thresholdHours
  const level: SlaLevel = ratio >= 1 ? "breached" : ratio >= SLA_WARNING_RATIO ? "warning" : "ok"
  return { ageHours, thresholdHours, ratio, level, breached: level === "breached" }
}

/** « 3 h », « 2 j 4 h », « 25 min ». */
export function formatAge(hours: number): string {
  if (!Number.isFinite(hours) || hours < 0) return "—"
  if (hours < 1) return `${Math.max(0, Math.floor(hours * 60))} min`
  if (hours < 24) return `${Math.floor(hours)} h`
  const d = Math.floor(hours / 24)
  const h = Math.floor(hours - d * 24)
  return h ? `${d} j ${h} h` : `${d} j`
}
