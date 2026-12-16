import {
  ADMIN_NAV,
  type AdminRole,
  type AdminSection,
  canAccessAdminPath,
} from "@/lib/auth/admin-permissions"

/**
 * B4 (#109) — menu admin en 6 groupes (drapeau admin_nav_v2). ADMIN_NAV (menu actuel, à plat)
 * n'est pas modifié : drapeau éteint = menu inchangé. Le filtrage par rôle reste celui de
 * canAccessAdminPath (section + action exigée par le chemin).
 */
export type AdminNavGroupId = "pilotage" | "operations" | "confiance" | "finance" | "configuration" | "systeme"

export interface AdminNavItemV2 {
  label: string
  href: string
  section: AdminSection
  /** Mots-clés de recherche (palette Cmd/Ctrl+K). */
  keywords?: string[]
}

export interface AdminNavGroup {
  id: AdminNavGroupId
  label: string
  items: AdminNavItemV2[]
}

export const ADMIN_NAV_GROUPS: AdminNavGroup[] = [
  {
    id: "pilotage",
    label: "Pilotage",
    items: [
      { label: "Tableau de bord", href: "/admin", section: "dashboard", keywords: ["accueil", "dashboard", "sante"] },
      { label: "Statistiques", href: "/admin/analytics", section: "analytics", keywords: ["analytics", "kpi"] },
    ],
  },
  {
    id: "operations",
    label: "Opérations",
    items: [
      { label: "Utilisateurs", href: "/admin/users", section: "users", keywords: ["comptes", "membres"] },
      { label: "Produits", href: "/admin/products", section: "products", keywords: ["catalogue"] },
      { label: "Commandes", href: "/admin/orders", section: "orders", keywords: ["orders", "achats"] },
      { label: "Coopératives", href: "/admin/cooperatives", section: "cooperatives", keywords: ["coop"] },
      { label: "Support", href: "/admin/support", section: "support", keywords: ["tickets", "messages"] },
    ],
  },
  {
    id: "confiance",
    label: "Confiance",
    items: [
      { label: "Vérifications KYC", href: "/admin/verifications", section: "verifications", keywords: ["kyc", "identite"] },
      { label: "Signalements", href: "/admin/reports", section: "reports", keywords: ["moderation"] },
      { label: "Litiges", href: "/admin/disputes", section: "disputes", keywords: ["disputes", "reclamations"] },
      { label: "Score de confiance (SCG)", href: "/admin/scg", section: "scg", keywords: ["scg", "score", "5c"] },
      {
        label: "Suppressions de profils",
        href: "/admin/profile-deletions",
        section: "dashboard",
        keywords: ["purge", "rgpd", "faux profils"],
      },
    ],
  },
  {
    id: "finance",
    label: "Finance",
    items: [
      { label: "Finances", href: "/admin/finances", section: "finances", keywords: ["versements", "payouts"] },
      { label: "Affacturage", href: "/admin/factoring", section: "factoring", keywords: ["factoring"] },
      { label: "Abonnements", href: "/admin/subscriptions", section: "subscriptions", keywords: ["plans"] },
      { label: "Tarifs", href: "/admin/pricing", section: "pricing", keywords: ["grille", "commissions", "prix"] },
    ],
  },
  {
    id: "configuration",
    label: "Configuration",
    items: [
      { label: "Configuration", href: "/admin/settings", section: "settings", keywords: ["parametres", "reglages", "settings", "configuration"] },
      { label: "Fonctionnalités", href: "/admin/features", section: "features", keywords: ["drapeaux", "flags"] },
    ],
  },
  {
    id: "systeme",
    label: "Système",
    items: [
      { label: "Yelly Ops (IA)", href: "/admin/ai", section: "ai", keywords: ["yelly", "ia", "ai"] },
      { label: "Sécurité du compte (MFA)", href: "/admin/mfa", section: "dashboard", keywords: ["mfa", "totp", "2fa"] },
    ],
  },
]

/** Groupes filtrés par rôle ; un groupe vide disparaît. */
export function navGroupsForRole(role: AdminRole): AdminNavGroup[] {
  return ADMIN_NAV_GROUPS.map((g) => ({ ...g, items: g.items.filter((i) => canAccessAdminPath(role, i.href)) })).filter(
    (g) => g.items.length > 0,
  )
}

/** Minuscules, sans accents. */
export function normalizeSearch(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim()
}

export interface PaletteEntry extends AdminNavItemV2 {
  group: string
}

/** Écrans de la palette Cmd/Ctrl+K : uniquement ceux autorisés au rôle, filtrés par la saisie. */
export function paletteEntries(role: AdminRole, query: string): PaletteEntry[] {
  const q = normalizeSearch(query)
  const all = navGroupsForRole(role).flatMap((g) => g.items.map((i) => ({ ...i, group: g.label })))
  if (!q) return all
  return all.filter((e) => [e.label, e.group, ...(e.keywords ?? [])].some((t) => normalizeSearch(t).includes(q)))
}

/** Contrôle de cohérence (tests) : chaque entrée du menu actuel est présente dans un groupe. */
export function missingFromGroups(): string[] {
  const hrefs = new Set(ADMIN_NAV_GROUPS.flatMap((g) => g.items.map((i) => i.href)))
  return ADMIN_NAV.filter((n) => !hrefs.has(n.href)).map((n) => n.href)
}
