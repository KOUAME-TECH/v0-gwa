import { NextResponse } from "next/server"
import { getFeatureFlag } from "@/lib/feature-flags/server"

/**
 * Drapeau `factoring` (table public.feature_flags, ligne `factoring`, lecture fail-closed
 * via lib/feature-flags). Éteint → le module d'affacturage est gelé côté serveur
 * (avis juridique du 25/11 : module « REFUSÉ en l'état »).
 */
export const FACTORING_FLAG = "factoring" as const

export const FACTORING_NO_STORE = { "Cache-Control": "private, no-store" } as const

export async function isFactoringEnabled(): Promise<boolean> {
  return getFeatureFlag(FACTORING_FLAG)
}

/** Réponse quand le drapeau est éteint : service indisponible, jamais mis en cache. */
export function factoringDisabledResponse() {
  return NextResponse.json(
    {
      error: "Le service d'affacturage est momentanément indisponible.",
      code: "FACTORING_DISABLED",
    },
    { status: 503, headers: FACTORING_NO_STORE },
  )
}
