import { createClient as createSupabaseClient } from "@supabase/supabase-js"

/**
 * Client Supabase SANS cookies ni session persistée (QA PR #89 @e7d951c, P1-C).
 *
 * Sert uniquement à l'appel GoTrue « factice » (jeton 000000) de POST /api/auth/email-otp/verify quand le
 * marqueur d'émission est absent ou expiré. Le client SSR écrirait les cookies de session si GoTrue
 * acceptait ce jeton : la réponse 400 poserait alors une session. Ici, aucun adaptateur de cookies,
 * persistSession / autoRefreshToken / detectSessionInUrl désactivés : rien ne peut être écrit dans la réponse.
 * Le résultat de cet appel n'est jamais utilisé.
 */
export function createNoCookieClient() {
  return createSupabaseClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  })
}
