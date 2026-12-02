import { redirect } from "next/navigation"
import { readServerSession } from "@/lib/auth/server-session"
import { loadOwnProfile } from "@/lib/profile/self"
import AffacturageScreen from "./affacturage-screen"

export const dynamic = "force-dynamic"

/**
 * L'éligibilité est lue ici (profile_self, pas un GRANT scg_*).
 * Ainsi la carte s'affiche au premier rendu, sans attendre /api/factoring.
 */
export default async function AffacturagePage() {
  const session = await readServerSession()

  if (session.kind === "unavailable") {
    throw new Error("Session temporairement illisible")
  }

  if (session.kind === "anonymous" || !session.user) {
    redirect("/auth/login?redirect=%2Faffacturage")
  }

  const { scg } = await loadOwnProfile(session.supabase, session.user)

  return <AffacturageScreen initialScg={scg} />
}
