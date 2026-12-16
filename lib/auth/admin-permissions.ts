import { BACKOFFICE_SUPER_ADMIN_ONLY_FLAGS } from "@/lib/feature-flags/backoffice"

/**
 * Matrice d'accès back-office GWA — rôles stockés dans admin_roles.role
 */
export type AdminRole = "super_admin" | "finance_admin" | "admin" | "moderator" | "support"

export type AdminSection =
  | "dashboard"
  | "users"
  | "products"
  | "orders"
  | "cooperatives"
  | "reports"
  | "disputes"
  | "verifications"
  | "scg"
  | "finances"
  | "factoring"
  | "subscriptions"
  | "ai"
  | "analytics"
  | "settings"
  | "support"
  | "pricing"
  | "features"

export const ADMIN_ROLE_LABELS: Record<AdminRole, string> = {
  super_admin: "Super administrateur",
  finance_admin: "Responsable financier",
  admin: "Administrateur",
  moderator: "Modérateur",
  support: "Support",
}

/** Chemins sidebar → section logique */
export const ADMIN_NAV: { name: string; href: string; section: AdminSection }[] = [
  { name: "Dashboard", href: "/admin", section: "dashboard" },
  { name: "Utilisateurs", href: "/admin/users", section: "users" },
  { name: "Produits", href: "/admin/products", section: "products" },
  { name: "Commandes", href: "/admin/orders", section: "orders" },
  { name: "Cooperatives", href: "/admin/cooperatives", section: "cooperatives" },
  { name: "Signalements", href: "/admin/reports", section: "reports" },
  { name: "Support", href: "/admin/support", section: "support" },
  { name: "Litiges", href: "/admin/disputes", section: "disputes" },
  { name: "Vérification", href: "/admin/verifications", section: "verifications" },
  { name: "SCG Config", href: "/admin/scg", section: "scg" },
  { name: "Finances", href: "/admin/finances", section: "finances" },
  { name: "Affacturage", href: "/admin/factoring", section: "factoring" },
  { name: "Abonnements", href: "/admin/subscriptions", section: "subscriptions" },
  { name: "Tarifs", href: "/admin/pricing", section: "pricing" },
  { name: "Yelly Ops", href: "/admin/ai", section: "ai" },
  { name: "Statistiques", href: "/admin/analytics", section: "analytics" },
  { name: "Configuration", href: "/admin/settings", section: "settings" },
  { name: "Fonctionnalités", href: "/admin/features", section: "features" },
]

const ALL_SECTIONS: AdminSection[] = ADMIN_NAV.map((n) => n.section)

const ROLE_SECTIONS: Record<AdminRole, AdminSection[]> = {
  super_admin: ALL_SECTIONS,
  finance_admin: ["dashboard", "finances", "pricing", "settings", "orders", "subscriptions", "disputes"],
  admin: ALL_SECTIONS,
  support: [
    "dashboard",
    "users",
    "orders",
    "reports",
    "support",
    "disputes",
    "verifications",
    "factoring",
    "subscriptions",
    "ai",
  ],
  moderator: ["dashboard", "products", "reports", "support", "ai"],
}

export type AdminAction =
  | "verify"
  | "unverify"
  | "suspend"
  | "unsuspend"
  | "verification_approve"
  | "verification_reject"
  | "factoring_approve"
  | "factoring_reject"
  | "factoring_disburse"
  | "export_users"
  | "export_orders"
  | "export_products"
  | "export_factoring"
  | "grant_support"
  | "grant_admin"
  | "revoke_admin"
  // Suppression des faux profils (093, drapeau profile_deletion).
  // Initiateur : super_admin | support. Approbateur : super_admin | finance_admin.
  | "mark_fake_profile"
  | "soft_delete_profile"
  | "request_hard_delete"
  | "approve_hard_delete"
  | "reject_hard_delete"
  | "manage_deletion_hold"
  | "restore_profile"
  // Quatre yeux (099 lot A, 100 D4) : approuver ou refuser une demande d'un AUTRE administrateur.
  | "approve_change_request"

/** Bascule des feature flags : super_admin et admin uniquement. */
export function canToggleFeatureFlags(role: AdminRole): boolean {
  return role === "super_admin" || role === "admin"
}

/** Drapeaux réglementés (wallet = agrément BCEAO) : super_admin uniquement. */
export const SUPER_ADMIN_ONLY_FLAGS: readonly string[] = [
  "wallet",
  "internal_wallet",
  "profile_deletion",
  // 099 / 100 : gouvernance et coupe-circuit.
  "config_registry",
  "maintenance_mode",
  "four_eyes_pricing",
  "four_eyes_payouts",
  // Lot B : MFA admin (verrouillage possible) et recalcul SCG en masse (D2).
  ...BACKOFFICE_SUPER_ADMIN_ONLY_FLAGS,
]

export function canToggleFeatureFlag(role: AdminRole, flag: string): boolean {
  if (!canToggleFeatureFlags(role)) return false
  if (SUPER_ADMIN_ONLY_FLAGS.includes(flag)) return role === "super_admin"
  return true
}

/** UX : un admin simple ne voit pas les interrupteurs réglementés. */
export function visibleFeatureFlags<T extends { name: string }>(flags: T[], role: AdminRole): T[] {
  if (role === "super_admin") return flags
  return flags.filter((f) => !SUPER_ADMIN_ONLY_FLAGS.includes(f.name))
}

/**
 * Approbateur d'une demande à quatre yeux (099/100) : super_admin ou finance_admin ;
 * les règles de drapeaux restent réservées au super_admin. L'initiateur ne peut jamais approuver
 * (contrôle route + contrainte SQL change_requests_four_eyes).
 */
export function canApproveChangeRequest(role: AdminRole | string | null | undefined, kind: string): boolean {
  if (kind === "feature_flag_rule") return role === "super_admin"
  return role === "super_admin" || role === "finance_admin"
}

export function canEditCommercialSettings(role: AdminRole): boolean {
  return role === "super_admin" || role === "finance_admin"
}

/** Libération de fonds (séquestre / litige) : pas support ni moderator. */
export function canReleaseFunds(role: AdminRole | string | null | undefined): boolean {
  return role === "super_admin" || role === "finance_admin" || role === "admin"
}

const ROLE_ACTIONS: Record<AdminRole, AdminAction[]> = {
  super_admin: [
    "verify",
    "unverify",
    "suspend",
    "unsuspend",
    "verification_approve",
    "verification_reject",
    "factoring_approve",
    "factoring_reject",
    "factoring_disburse",
    "export_users",
    "export_orders",
    "export_products",
    "export_factoring",
    "grant_support",
    "grant_admin",
    "revoke_admin",
    "mark_fake_profile",
    "soft_delete_profile",
    "request_hard_delete",
    "approve_hard_delete",
    "reject_hard_delete",
    "manage_deletion_hold",
    "restore_profile",
    "approve_change_request",
  ],
  // finance_admin approuve ou refuse les purges ; il n'administre pas les
  // utilisateurs (pas de section users, pas d'initiation).
  finance_admin: ["export_orders", "approve_hard_delete", "reject_hard_delete", "approve_change_request"],
  admin: [
    "verify",
    "unverify",
    "suspend",
    "unsuspend",
    "verification_approve",
    "verification_reject",
    "factoring_approve",
    "factoring_reject",
    "factoring_disburse",
    "export_users",
    "export_orders",
    "export_products",
    "export_factoring",
  ],
  support: [
    "verify",
    "unverify",
    "suspend",
    "unsuspend",
    "verification_approve",
    "verification_reject",
    "factoring_approve",
    "factoring_reject",
    "export_users",
    "export_orders",
    "mark_fake_profile",
    "soft_delete_profile",
    "request_hard_delete",
    "restore_profile",
  ],
  moderator: ["export_products"],
}

export const DEFAULT_SUPPORT_PERMISSIONS = {
  users: { read: true, verify: true, suspend: true },
  verifications: { read: true, write: true },
  disputes: { read: true, write: true },
  reports: { read: true, write: true },
  orders: { read: true },
  factoring: { read: true, approve: true, reject: true, disburse: false },
}

export const DEFAULT_ADMIN_PERMISSIONS = { all: true }

export function isAdminRole(value: string | null | undefined): value is AdminRole {
  return (
    value === "super_admin" ||
    value === "finance_admin" ||
    value === "admin" ||
    value === "moderator" ||
    value === "support"
  )
}

export function canAccessSection(role: AdminRole, section: AdminSection): boolean {
  return ROLE_SECTIONS[role]?.includes(section) ?? false
}

export function canPerformAdminAction(role: AdminRole, action: AdminAction): boolean {
  return ROLE_ACTIONS[role]?.includes(action) ?? false
}

export function isSuperAdmin(role: AdminRole): boolean {
  return role === "super_admin"
}

/**
 * Sections dont la matrice est aussi appliquée par le proxy (pages /admin/<s>
 * et API /api/admin/<s>), en plus du contrôle des route handlers.
 */
export const PROXY_ENFORCED_SECTIONS: readonly AdminSection[] = ["users"]

/** Section protégée par le proxy pour ce chemin (/admin/users…, /api/admin/users…), sinon null. */
export function proxyEnforcedSection(pathname: string): AdminSection | null {
  for (const section of PROXY_ENFORCED_SECTIONS) {
    const item = ADMIN_NAV.find((n) => n.section === section)
    if (!item) continue
    const api = item.href.replace(/^\/admin/, "/api/admin")
    for (const base of [item.href, api]) {
      if (pathname === base || pathname.startsWith(`${base}/`)) return section
    }
  }
  return null
}

/**
 * Chemins réservés à une ACTION précise en plus de leur section (QA P2 : /admin/profile-deletions
 * relève de « dashboard », moderator et support la voyaient vide). Appliqué par le proxy (pages et
 * API) et par le layout admin (redirection, lien masqué).
 */
export const ACTION_GATED_ADMIN_PATHS: readonly { base: string; action: AdminAction }[] = [
  { base: "/admin/profile-deletions", action: "approve_hard_delete" },
  { base: "/api/admin/profile-deletion-requests", action: "approve_hard_delete" },
]

export function requiredActionForPath(pathname: string): AdminAction | null {
  const hit = ACTION_GATED_ADMIN_PATHS.find((p) => pathname === p.base || pathname.startsWith(`${p.base}/`))
  return hit?.action ?? null
}

/** Section du chemin ET, le cas échéant, action exigée par ce chemin. */
export function canAccessAdminPath(role: AdminRole, pathname: string): boolean {
  if (!canAccessSection(role, sectionFromPath(pathname))) return false
  const action = requiredActionForPath(pathname)
  return action ? canPerformAdminAction(role, action) : true
}

/** Section déduite d'un pathname /admin/... */
export function sectionFromPath(pathname: string): AdminSection {
  const match = ADMIN_NAV.find(
    (item) =>
      pathname === item.href ||
      (item.href !== "/admin" && pathname.startsWith(`${item.href}/`)),
  )
  return match?.section ?? "dashboard"
}

export function filterNavForRole(role: AdminRole) {
  return ADMIN_NAV.filter((item) => canAccessSection(role, item.section))
}
