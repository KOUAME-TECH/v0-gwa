import {
  getOneSignalAppId,
  getOneSignalRestApiKey,
} from "@/lib/notifications/onesignal-config"
import { createAdminClient } from "@/lib/supabase/admin"

const ONESIGNAL_API_URL = "https://onesignal.com/api/v1/notifications"

export interface PushNotificationPayload {
  playerIds?: string[]
  externalUserIds?: string[]
  title: string
  body: string
  data?: Record<string, unknown>
  url?: string
}

export interface PushNotificationResult {
  success: boolean
  id?: string
  error?: string
}

export { getOneSignalAppId } from "@/lib/notifications/onesignal-config"

export async function sendPushNotification(
  payload: PushNotificationPayload,
): Promise<PushNotificationResult> {
  const appId = getOneSignalAppId()
  const apiKey = getOneSignalRestApiKey()

  if (!appId) {
    console.error("[push] NEXT_PUBLIC_ONESIGNAL_APP_ID manquant ou invalide")
    return { success: false, error: "Configuration OneSignal incomplète" }
  }

  if (!apiKey) {
    console.error("[push] ONESIGNAL_REST_API_KEY manquante")
    return { success: false, error: "Configuration OneSignal incomplète" }
  }

  const hasPlayers = (payload.playerIds?.length ?? 0) > 0
  const hasExternal = (payload.externalUserIds?.length ?? 0) > 0
  if (!hasPlayers && !hasExternal) {
    return { success: false, error: "Aucun destinataire" }
  }

  try {
    const body: Record<string, unknown> = {
      app_id: appId,
      headings: { fr: payload.title, en: payload.title },
      contents: { fr: payload.body, en: payload.body },
      data: payload.data ?? {},
    }
    if (payload.url) body.url = payload.url
    if (hasPlayers) body.include_player_ids = payload.playerIds
    if (hasExternal) {
      body.include_aliases = { external_id: payload.externalUserIds }
      body.target_channel = "push"
    }

    const response = await fetch(ONESIGNAL_API_URL, {
      method: "POST",
      headers: {
        Authorization: `Key ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    })

    const result = await response.json()

    if (!response.ok) {
      console.error("[push]", result)
      return {
        success: false,
        error: result.errors?.[0] ?? "Envoi push échoué",
      }
    }

    return { success: true, id: result.id }
  } catch (err) {
    console.error("[push]", err)
    return { success: false, error: "Erreur réseau OneSignal" }
  }
}

export async function sendPushToUser(
  // Conservé pour compatibilité des appelants : le client reçu (souvent la session de l'expéditeur) n'est PLUS utilisé
  // pour lire onesignal_player_id (087 : colonne hors liste blanche). Lecture par service_role, côté serveur uniquement.
  _supabase: unknown,
  userId: string,
  notification: Omit<PushNotificationPayload, "playerIds" | "externalUserIds">,
): Promise<PushNotificationResult> {
  let playerId: string | null = null
  try {
    const { data: profile } = await createAdminClient()
      .from("profiles")
      .select("onesignal_player_id")
      .eq("id", userId)
      .maybeSingle()
    playerId = (profile as { onesignal_player_id?: string | null } | null)?.onesignal_player_id ?? null
  } catch (err) {
    console.error("[push] lecture onesignal_player_id impossible", err instanceof Error ? err.message : err)
  }

  if (playerId) {
    return sendPushNotification({
      ...notification,
      playerIds: [playerId],
    })
  }

  // Fallback : external_id = userId Supabase (OneSignal.login)
  return sendPushNotification({
    ...notification,
    externalUserIds: [userId],
  })
}
