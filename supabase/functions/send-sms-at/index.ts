// Supabase Auth « Send SMS Hook » → Africa's Talking.
// Déploiement (après go écrit de Yao uniquement) :
//   supabase functions deploy send-sms-at --no-verify-jwt
// Secrets : SEND_SMS_HOOK_SECRET, AT_USERNAME, AT_API_KEY, AT_SENDER_ID (optionnel).
// Voir docs/auth/sms-otp-africastalking.md. Rien n'est déployé ni activé par la PR.

import { handleSendSmsHook } from "../../../lib/sms/send-sms-hook.ts"

declare const Deno: { env: { get(name: string): string | undefined }; serve: (h: (req: Request) => Promise<Response> | Response) => void }

Deno.serve((req: Request) =>
  handleSendSmsHook(req, {
    hookSecret: Deno.env.get("SEND_SMS_HOOK_SECRET"),
    atUsername: Deno.env.get("AT_USERNAME"),
    atApiKey: Deno.env.get("AT_API_KEY"),
    atSenderId: Deno.env.get("AT_SENDER_ID"),
  }),
)
