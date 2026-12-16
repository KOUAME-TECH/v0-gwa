import { adminJson } from "@/lib/auth/admin-response"

/**
 * /api/admin/settings — RETIRÉ (lot A #104, décision D5).
 * Les 5 réglages de l'ancienne page Paramètres (commission_rate, min_withdrawal, max_images_per_product,
 * auto_approve_verified_sellers, maintenance_mode) n'étaient lus par aucun code (audit du 02/12/2026).
 * Les lignes platform_settings ne sont PAS supprimées (aucune suppression de données) ; elles ne sont plus
 * exposées ni modifiables. Le coupe-circuit maintenance est désormais le drapeau « maintenance_mode »
 * (feature_flags, super_admin, journalisé) lu par le proxy ; voir la page Configuration et /api/admin/config.
 */
const GONE = {
  error: "Réglages retirés (D5) : utilisez la page Configuration (/admin/settings) et /api/admin/config",
  code: "SETTINGS_REMOVED",
}

export async function GET() {
  return adminJson(GONE, 410)
}

export async function PATCH() {
  return adminJson(GONE, 410)
}
