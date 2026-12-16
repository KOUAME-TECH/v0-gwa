"use client"

import { computeSla, formatAge, SLA_QUEUE_LABELS, type SlaQueue } from "@/lib/admin/sla"
import { cn } from "@/lib/utils"

/**
 * B3 (#108) — âge d'un élément de file et dépassement du seuil SLA. Affiché seulement quand le
 * drapeau admin_sla est allumé (contrôlé par l'appelant). Texte explicite (pas seulement la couleur).
 */
export function SlaBadge({ queue, since, className }: { queue: SlaQueue; since: string | null | undefined; className?: string }) {
  const sla = computeSla(queue, since)
  if (!sla) return null
  const text =
    sla.level === "breached"
      ? `SLA dépassé · ${formatAge(sla.ageHours)}`
      : sla.level === "warning"
        ? `SLA bientôt dépassé · ${formatAge(sla.ageHours)}`
        : `Âge ${formatAge(sla.ageHours)}`
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium",
        sla.level === "breached" && "border-red-700 bg-red-700 text-white",
        sla.level === "warning" && "border-amber-500 bg-amber-100 text-amber-950",
        sla.level === "ok" && "border-emerald-700 bg-emerald-50 text-emerald-900",
        className,
      )}
      title={`${SLA_QUEUE_LABELS[queue]} : seuil ${sla.thresholdHours} h`}
    >
      {text}
      <span className="sr-only">{` (seuil ${SLA_QUEUE_LABELS[queue]} : ${sla.thresholdHours} heures)`}</span>
    </span>
  )
}
