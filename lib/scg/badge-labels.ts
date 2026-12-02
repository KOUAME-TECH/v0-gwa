/**
 * Libellé de badge SCG : source unique pour l'API (/api/scg/[profileId]), /scg et /profil.
 * Le badge vient de la base (profiles.scg_badge) ou de la réponse de l'API, jamais recalculé
 * côté client à partir du score (sinon /profil disait « Débutant » alors que la base disait « insuffisant »).
 */
export const SCG_BADGE_LABELS: Record<string, string> = {
  excellence: "Excellence",
  confirme: "Confirmé",
  actif: "Actif",
  debutant: "Débutant",
  insuffisant: "Insuffisant",
  debut: "Débutant",
  fiable: "Fiable",
  expert: "Expert",
  elite: "Élite",
  cooperative_debutante: "Coop. débutante",
  cooperative_active: "Coop. active",
  cooperative_confiance: "Coop. confiance",
  cooperative_elite: "Coop. élite",
}

export function scgBadgeLabel(badge: string | null | undefined): string {
  if (!badge) return SCG_BADGE_LABELS.insuffisant
  return SCG_BADGE_LABELS[badge] ?? badge
}
