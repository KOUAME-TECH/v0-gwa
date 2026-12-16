import { NextResponse } from "next/server"
import { WALLET_FLAG, fetchFeatureFlag } from "@/lib/feature-flags/core"
import type { FlagContext } from "@/lib/feature-flags/rules"

/** Lecture serveur d'un drapeau (fail-closed, cache 30 s). */
export async function getFeatureFlag(key: string): Promise<boolean> {
  return fetchFeatureFlag(key)
}

export async function isWalletEnabled(): Promise<boolean> {
  return getFeatureFlag(WALLET_FLAG)
}

/** Réponse des API wallet quand le drapeau est off : la ressource n'existe pas. */
export function walletDisabledResponse() {
  return NextResponse.json(
    { error: "Fonctionnalité indisponible", code: "FEATURE_DISABLED" },
    { status: 404, headers: { "Cache-Control": "no-store" } },
  )
}

/** 099 (lot A) : registre et règles de drapeaux. Éteint = lecture actuelle (feature_flags.is_active_public). */
export const CONFIG_REGISTRY_FLAG = "config_registry" as const

/**
 * Évaluation d'un drapeau avec contexte (OpenFeature). Registre éteint : lecture actuelle,
 * strictement inchangée. Registre allumé : RPC gwa_flag_enabled (règles par pays, rôle,
 * audience, pourcentage, dates). Toute erreur → false (fail-closed).
 */
export async function isFlagEnabled(key: string, ctx: FlagContext = {}): Promise<boolean> {
  try {
    if (!(await fetchFeatureFlag(CONFIG_REGISTRY_FLAG))) return await fetchFeatureFlag(key)
    const { createAdminClient } = await import("@/lib/supabase/admin")
    const { data, error } = await createAdminClient().rpc("gwa_flag_enabled", { p_key: key, p_ctx: ctx })
    if (error) return false
    return data === true
  } catch {
    return false
  }
}

/**
 * Garde de route fail-closed : null si le drapeau est actif, sinon une 404 « FEATURE_DISABLED ».
 * Usage : const off = await requireFlag("video_calls", ctx); if (off) return off
 */
export async function requireFlag(key: string, ctx: FlagContext = {}): Promise<NextResponse | null> {
  if (await isFlagEnabled(key, ctx)) return null
  return NextResponse.json(
    { error: "Fonctionnalité indisponible", code: "FEATURE_DISABLED" },
    { status: 404, headers: { "Cache-Control": "no-store" } },
  )
}
