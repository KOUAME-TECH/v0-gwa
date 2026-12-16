import type { AdminRole } from "@/lib/auth/admin-permissions"

/**
 * B2 (#107) — masquage des données personnelles dans le back-office (drapeau admin_pii_masking).
 * Drapeau éteint : réponses inchangées. Drapeau allumé : e-mails et téléphones masqués dans les
 * listes ; révélation explicite par POST /api/admin/pii/reveal, journalisée PII_VIEWED (audit_logs).
 */
export const PII_VIEWED_ACTION = "PII_VIEWED"

export const PII_FIELDS = ["email", "phone"] as const
export type PiiField = (typeof PII_FIELDS)[number]

export const PII_TARGET_TYPES = ["profile", "cooperative"] as const
export type PiiTargetType = (typeof PII_TARGET_TYPES)[number]

/** Rôles autorisés à révéler une donnée (finance_admin et moderator : non). */
export const PII_REVEAL_ROLES: readonly AdminRole[] = ["super_admin", "admin", "support"]

export function canRevealPii(role: AdminRole | string | null | undefined): boolean {
  return PII_REVEAL_ROLES.includes(role as AdminRole)
}

/** a***@g***.com — garde la 1re lettre de la partie locale et du domaine, et l'extension. */
export function maskEmail(value: string | null | undefined): string | null {
  if (value == null || value === "") return value ?? null
  const at = value.lastIndexOf("@")
  if (at <= 0) return "***"
  const local = value.slice(0, at)
  const domain = value.slice(at + 1)
  const dot = domain.lastIndexOf(".")
  const tld = dot > 0 ? domain.slice(dot) : ""
  const host = dot > 0 ? domain.slice(0, dot) : domain
  return `${local[0]}***@${host ? host[0] : ""}***${tld}`
}

/** ***042 — garde les 3 derniers chiffres (même convention que les journaux SMS). */
export function maskPhone(value: string | null | undefined): string | null {
  if (value == null || value === "") return value ?? null
  const digits = value.replace(/\D/g, "")
  if (digits.length < 6) return "***"
  return `***${digits.slice(-3)}`
}

export function maskPiiValue(field: PiiField, value: string | null | undefined): string | null {
  return field === "email" ? maskEmail(value) : maskPhone(value)
}

/** Copie de la ligne avec les champs PII présents masqués. */
export function maskPiiFields<T extends Record<string, unknown>>(row: T, fields: readonly PiiField[] = PII_FIELDS): T {
  const out: Record<string, unknown> = { ...row }
  for (const f of fields) {
    if (f in out && (typeof out[f] === "string" || out[f] == null)) {
      out[f] = maskPiiValue(f, out[f] as string | null | undefined)
    }
  }
  return out as T
}

export function isPiiField(v: unknown): v is PiiField {
  return typeof v === "string" && (PII_FIELDS as readonly string[]).includes(v)
}

export function isPiiTargetType(v: unknown): v is PiiTargetType {
  return typeof v === "string" && (PII_TARGET_TYPES as readonly string[]).includes(v)
}
