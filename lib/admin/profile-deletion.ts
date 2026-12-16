/**
 * Suppression des faux profils (directive CEO du 03/12/2026, migration 093).
 *
 * Module pur (client + serveur) : schémas Zod, règles d'autorisation, politique
 * de conservation. Les autorisations dérivent UNIQUEMENT de la matrice
 * ROLE_ACTIONS (lib/auth/admin-permissions) : une seule source.
 */
import { z } from "zod"
import { canPerformAdminAction, type AdminRole } from "@/lib/auth/admin-permissions"

/** Drapeau feature_flags (créé éteint par 093, super_admin uniquement). */
export const PROFILE_DELETION_FLAG = "profile_deletion" as const

/**
 * Codes motif NEUTRES (journal minimal : ni PII ni texte libre, avis Juridique du 09/12/2026).
 * Miroir exact du CHECK SQL de profile_deletion_requests.reason_code.
 */
export const DELETION_REASON_CODES = [
  "fake_profile",
  "duplicate_account",
  "fraud_suspected",
  "abuse",
  "user_request",
  "legal_request",
  "other",
] as const
export type DeletionReasonCode = (typeof DELETION_REASON_CODES)[number]

export const DELETION_REASON_LABELS: Record<DeletionReasonCode, string> = {
  fake_profile: "Faux profil",
  duplicate_account: "Compte en doublon",
  fraud_suspected: "Fraude suspectée",
  abuse: "Abus / non-respect des règles",
  user_request: "Demande de l'utilisateur",
  legal_request: "Obligation légale",
  other: "Autre",
}

export const deletionReasonCodeSchema = z.enum(DELETION_REASON_CODES, {
  message: "Choisissez un motif dans la liste.",
})

/** Gels manuels qui bloquent la purge (miroir du CHECK SQL de profile_deletion_holds). */
export const HOLD_TYPES = ["complaint", "requisition", "artci", "tax_audit", "other"] as const
export type HoldType = (typeof HOLD_TYPES)[number]
export const HOLD_TYPE_LABELS: Record<HoldType, string> = {
  complaint: "Plainte",
  requisition: "Réquisition",
  artci: "ARTCI",
  tax_audit: "Contrôle fiscal",
  other: "Autre",
}

/**
 * Origine d'une demande initiée par un ADMINISTRATEUR : toujours « gwa » (30 j de grâce), quel que
 * soit le motif, y compris user_request (QA P2 : l'initiateur ne peut pas ramener la grâce à 14 j).
 * L'origine « user » (14 j) est réservée à une demande du titulaire lui-même (acteur = cible),
 * imposée en SQL (gwa_soft_delete_profile → USER_ORIGIN_REQUIRES_SELF, contrainte
 * profile_deletion_requests_user_origin_self). Aucun parcours membre n'existe encore.
 */
export function originForAdminRequest(): "gwa" {
  return "gwa"
}

/**
 * Sévérités permises par audit_logs_severity_check en prod (lue le 09/12/2026) :
 * info | warning | critical. « high » est refusé (23514) : QA P0 sur 63dcfca.
 */
export const AUDIT_SEVERITIES = ["info", "warning", "critical"] as const
export type AuditSeverity = (typeof AUDIT_SEVERITIES)[number]

/** Sévérité par action : critical pour ce qui retire ou efface un compte, warning sinon. */
export const DELETION_AUDIT_SEVERITY: Record<string, AuditSeverity> = {
  soft_delete: "critical",
  request_hard_delete: "critical",
  approve_hard_delete: "critical",
  hard_delete_executed: "critical",
  restore_profile: "critical",
  mark_fake_profile: "warning",
  reject_hard_delete: "warning",
  hard_delete_failed: "warning",
  hard_delete_refused: "warning",
  place_hold: "warning",
  release_hold: "warning",
}

export function deletionAuditSeverity(action: string): AuditSeverity {
  return DELETION_AUDIT_SEVERITY[action] ?? "warning"
}

/**
 * Validité d'une approbation de purge : 7 jours après approved_at (QA P2). Au-delà, la demande passe
 * « expired » : nouvelle demande et nouvelle revue à quatre yeux. Miroir SQL : gwa_deletion_approval_valid_days.
 * L'approbation n'est possible qu'APRÈS la fin de la grâce (sinon 409 sans rien prendre).
 */
export const APPROVAL_VALID_DAYS = 7

export function isApprovalExpired(
  approvedAt: string | null | undefined,
  now = Date.now(),
  graceUntil?: string | null,
  approvalValidUntil?: string | null,
): boolean {
  // Avis Juridique B : fin de validité = max(approved_at, fin de grâce) + 7 jours (colonne approval_valid_until).
  const v = approvalValidUntil ? Date.parse(approvalValidUntil) : Number.NaN
  if (Number.isFinite(v)) return now > v
  const t = approvedAt ? Date.parse(approvedAt) : Number.NaN
  if (!Number.isFinite(t)) return true
  const g = graceUntil ? Date.parse(graceUntil) : Number.NaN
  const start = Number.isFinite(g) ? Math.max(t, g) : t
  return now - start > APPROVAL_VALID_DAYS * 86_400_000
}

/** Canaux d'une demande de l'utilisateur (traçabilité, avis Juridique 1 : canal, date, référence). */
export const USER_REQUEST_CHANNELS = ["email", "in_app", "support", "postal", "phone", "other"] as const

/** Échéance absolue d'une demande de l'utilisateur : 30 jours après la demande (avis Juridique B). */
export const USER_REQUEST_ABSOLUTE_DEADLINE_DAYS = 30

export const IDENTITY_REVIEW_PENDING_MESSAGE =
  "Votre compte est en cours de vérification. Certaines actions sont temporairement indisponibles ; contactez le support pour toute question."


export const USER_REQUEST_CHANNEL_LABELS: Record<(typeof USER_REQUEST_CHANNELS)[number], string> = {
  email: "E-mail",
  in_app: "Depuis l'application",
  support: "Support",
  postal: "Courrier",
  phone: "Téléphone",
  other: "Autre",
}

export type UserRequestTrace = { request_channel: string; request_received_at: string; identity_check_ref: string }

/**
 * Corps envoyé par la page admin pour soft_delete / request_hard_delete / mark_fake_profile.
 * Motif user_request (hors marquage) : ajoute canal, date (ISO) et référence ; renvoie une erreur
 * si l'un manque, pour ne jamais envoyer une requête que l'API refuserait (400 USER_REQUEST_TRACE_REQUIRED).
 */
export function buildDeletionRequestBody(
  action: "soft_delete" | "request_hard_delete" | "mark_fake_profile",
  reason: string,
  trace: { channel: string; receivedAt: string; ref: string },
): { ok: true; body: Record<string, string> } | { ok: false; error: string } {
  const body: Record<string, string> = { action, reason_code: reason }
  if (reason !== "user_request" || action === "mark_fake_profile") return { ok: true, body }
  const ref = trace.ref.trim()
  const t = trace.receivedAt ? new Date(trace.receivedAt) : null
  if (!trace.channel || !t || Number.isNaN(t.getTime()) || !/^[A-Za-z0-9_-]{3,64}$/.test(ref)) {
    return { ok: false, error: "Motif « demande de l'utilisateur » : indiquez le canal, la date de réception et la référence de vérification d'identité (3 à 64 caractères)." }
  }
  return { ok: true, body: { ...body, request_channel: trace.channel, request_received_at: t.toISOString(), identity_check_ref: ref } }
}

/** Nombre maximal d'échecs techniques d'exécution (deleteUser, etc.) avant refus définitif. */
export const MAX_PURGE_ATTEMPTS = 5

/** Actions initiées depuis la section Utilisateurs (super_admin | support ; gels : super_admin). */
/** Traçabilité d'un motif user_request : canal, date de réception, référence de vérification d'identité (QA P2.9). */
const userRequestTraceShape = {
  request_channel: z.enum(USER_REQUEST_CHANNELS).optional(),
  request_received_at: z.string().datetime({ offset: true }).optional(),
  identity_check_ref: z.string().regex(/^[A-Za-z0-9_-]{3,64}$/, "Référence : 3 à 64 caractères (lettres, chiffres, - ou _).").optional(),
}

export const initiateDeletionBodySchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("mark_fake_profile"), reason_code: deletionReasonCodeSchema }),
  z.object({ action: z.literal("soft_delete"), reason_code: deletionReasonCodeSchema, ...userRequestTraceShape }),
  z.object({ action: z.literal("request_hard_delete"), reason_code: deletionReasonCodeSchema, ...userRequestTraceShape }),
  z.object({ action: z.literal("place_hold"), hold_type: z.enum(HOLD_TYPES) }),
  z.object({ action: z.literal("release_hold"), hold_type: z.enum(HOLD_TYPES) }),
  // Réactivation (erreur, contestation pendant la grâce) : lève suppression logique, suspension et ban.
  z.object({ action: z.literal("restore_profile") }),
])

/** Décisions sur une demande de purge (super_admin | finance_admin, ≠ initiateur). */
export const decideDeletionBodySchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("approve_hard_delete"), requestId: z.string().uuid() }),
  z.object({
    action: z.literal("reject_hard_delete"),
    requestId: z.string().uuid(),
    reason_code: deletionReasonCodeSchema,
  }),
])

/** Initier (marquer, soft delete, demander une purge) : super_admin | support. */
export function canInitiateProfileDeletion(role: AdminRole): boolean {
  return canPerformAdminAction(role, "request_hard_delete")
}

/** Approuver / refuser une purge : super_admin | finance_admin. */
export function canApproveProfileDeletion(role: AdminRole): boolean {
  return canPerformAdminAction(role, "approve_hard_delete")
}

export function assertDistinctApprover(initiatorId: string, approverId: string): string | null {
  if (initiatorId === approverId) {
    return "L'approbateur doit être distinct de l'initiateur."
  }
  return null
}

/**
 * Politique de conservation — avis Juridique du 09/12/2026 (/workspace/juridique/durees-conservation-faux-profils-2026-12-09.md).
 * À VALIDER EXPERT-COMPTABLE / AVOCAT avant activation du drapeau. Les durées sont des paramètres
 * documentés ; le miroir SQL est dans 093 (gwa_deletion_grace_days, gwa_accounting_retention_until).
 */
export const PROFILE_DELETION_RETENTION = {
  /** Écritures, pièces et transactions financières : 10 ans (AUDCIF art. 24, LPF art. 33, CGI art. 49). */
  accountingRecordsYears: 10,
  /** Échéance = 31/12 de (année de l'écriture + 10), calculée — jamais en jours bruts. */
  accountingRetentionRule: "31/12/(année de l'écriture + 10)" as const,
  /** Journal minimal des demandes et audit lié : 5 ans après la purge définitive (prolongé si gel actif ou table de correspondance). */
  deletionAuditTrailYears: 5,
  /** Délai de grâce avant purge : 30 jours si GWA supprime, 14 jours si l'utilisateur le demande (maximum absolu 30). */
  graceDaysGwa: 30,
  graceDaysUser: 14,
  /** TODO(Juridique) : audit_logs.ip_address tronquée ou hachée après 12 mois (non implémenté ici). */
  auditIpTruncationMonths: 12,
  /** Pendant la grâce : suppression logique seulement, aucune anonymisation ni autre traitement. */
  piiHandlingDuringGrace: "none" as const,
  status: "à valider expert-comptable/avocat" as const,
}

/** 31/12 de (année + 10) : échéance de conservation d'une écriture comptable. */
export function accountingRetentionUntil(entryDate: Date | string): string {
  const year = new Date(entryDate).getUTCFullYear()
  return `${year + PROFILE_DELETION_RETENTION.accountingRecordsYears}-12-31`
}

export function graceDaysFor(origin: "gwa" | "user"): number {
  return origin === "user" ? PROFILE_DELETION_RETENTION.graceDaysUser : PROFILE_DELETION_RETENTION.graceDaysGwa
}

export const SOFT_DELETE_MESSAGE =
  "Profil retiré : connexion bloquée, annonces retirées. Aucune donnée n'est effacée pendant le délai de grâce ; les écritures comptables sont conservées."

export const HARD_DELETE_BLOCKED_MESSAGE =
  "Purge refusée : des écritures comptables existent pour ce profil (conservation légale 10 ans, jamais réécrites). Elle exige la table de correspondance à accès restreint, non créée. La demande reste réessayable."

export const PURGE_BLOCKER_MESSAGES: Record<string, string> = {
  OPEN_DISPUTE: "Un litige ou une contestation est ouvert.",
  ORDER_IN_PROGRESS: "Une commande est en cours.",
  ESCROW_OR_PAYOUT_PENDING: "Un séquestre ou un retrait est en attente (aucun solde n'est jamais effacé).",
  MANUAL_HOLD: "Un gel manuel est actif (plainte, réquisition, ARTCI, contrôle fiscal).",
}

export const PROFILE_DELETION_DISABLED_MESSAGE =
  "La suppression des profils n'est pas activée."

/** Données liées par une FK NO ACTION (messages, conversations, avis, commandes sur mesure, litiges…). */
/** QA P1.1 (16/12) : l'état a changé entre le contrôle et la suppression du compte (restauration, gel, litige, expiration). */
export const PURGE_STATE_CHANGED_MESSAGE =
  "Purge annulée : la demande ou le profil a changé (restauration, gel, litige ou approbation expirée). Rien n'a été supprimé."

export const LINKED_DATA_PRESENT_MESSAGE =
  "Purge refusée : des données liées empêchent la suppression du compte (messages, conversations, avis, commandes sur mesure, litiges…). Leur anonymisation n'est pas encore disponible ; le profil reste supprimé logiquement. Ce refus n'est pas réessayable en l'état."

export const APPROVAL_EXPIRED_MESSAGE =
  "Approbation expirée : une nouvelle tâche d'approbation a été ouverte, à revoir par un second administrateur. Le délai de grâce n'est pas remis à zéro."

export const MAX_ATTEMPTS_MESSAGE =
  "Trop d'échecs d'exécution pour cette demande : purge arrêtée. Vérifiez les données liées avant une nouvelle demande."

export const RESTORE_MESSAGE =
  "Profil réactivé : suppression logique et suspension levées, connexion rétablie, purge en cours annulée. Les annonces restent en pause."
