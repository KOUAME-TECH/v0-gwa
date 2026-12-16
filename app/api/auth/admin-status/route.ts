import { NextResponse } from "next/server"
import { requireAdmin } from "@/lib/auth/require-admin"
import { resolveAdminMfa } from "@/lib/auth/admin-mfa-server"
import { getBackofficeFlags } from "@/lib/feature-flags/backoffice-server"
import { ADMIN_MFA_FLAG } from "@/lib/feature-flags/backoffice"

const NO_STORE = { "Cache-Control": "private, no-store" }

/**
 * Statut admin fiable (service role) — évite les échecs RLS côté client.
 * Lot B : renvoie aussi les drapeaux du back-office et l'état MFA (B1). Cette route n'applique pas
 * le blocage MFA elle-même (skipMfa) : c'est elle qui indique au layout d'ouvrir /admin/mfa.
 */
export async function GET() {
  try {
    const gate = await requireAdmin({ skipMfa: true })

    if (!gate.user) {
      return NextResponse.json({ isAdmin: false, role: null }, { status: 401, headers: NO_STORE })
    }

    if (!gate.isAdmin) {
      return NextResponse.json({ isAdmin: false, role: null }, { headers: NO_STORE })
    }

    const backoffice = await getBackofficeFlags()
    const mfa = await resolveAdminMfa({
      supabase: gate.supabase,
      admin: gate.admin,
      roleId: String(gate.role.id),
      flagOn: backoffice[ADMIN_MFA_FLAG],
    })

    return NextResponse.json(
      {
        isAdmin: true,
        role: gate.role.role,
        userId: gate.user.id,
        backoffice,
        mfa,
      },
      { headers: NO_STORE },
    )
  } catch {
    return NextResponse.json({ error: "Erreur serveur" }, { status: 500, headers: NO_STORE })
  }
}
