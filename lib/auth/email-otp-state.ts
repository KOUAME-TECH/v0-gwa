import { Redis } from "@upstash/redis"
import { hasUpstash } from "@/lib/security/upstash"
import { EMAIL_OTP_TTL_SECONDS } from "@/lib/auth/email-otp"

/**
 * Date d'émission du dernier code e-mail, par clé hachée d'e-mail (jamais l'adresse).
 * Sert à imposer l'expiration applicative (≤ 600 s) quelle que soit la durée réglée
 * dans Supabase. Enregistrée pour tout e-mail ayant passé les limites (connu ou non).
 * Upstash en production ; repli mémoire hors production seulement.
 */
const memory = new Map<string, { at: number; expiresAt: number }>()

function redis(): Redis | null {
  if (!hasUpstash()) return null
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN
  return url && token ? new Redis({ url, token }) : null
}

const key = (hash: string) => `gwa:eotp:issued:${hash}`

function assertPersistent(r: Redis | null) {
  if (!r && (process.env.VERCEL_ENV === "production" || process.env.NODE_ENV === "production")) {
    throw new Error("Persistent OTP storage is required in production")
  }
}

export async function markEmailOtpIssued(hash: string, now = Date.now()): Promise<void> {
  const r = redis()
  assertPersistent(r)
  if (r) {
    await r.set(key(hash), now, { ex: EMAIL_OTP_TTL_SECONDS + 60 })
    return
  }
  memory.set(key(hash), { at: now, expiresAt: now + (EMAIL_OTP_TTL_SECONDS + 60) * 1000 })
}

export async function getEmailOtpIssuedAt(hash: string): Promise<number | null> {
  const r = redis()
  assertPersistent(r)
  if (r) {
    const v = await r.get<number>(key(hash))
    return typeof v === "number" ? v : v ? Number(v) : null
  }
  const m = memory.get(key(hash))
  if (!m || m.expiresAt < Date.now()) return null
  return m.at
}

export async function clearEmailOtpIssued(hash: string): Promise<void> {
  const r = redis()
  if (r) {
    await r.del(key(hash))
    return
  }
  memory.delete(key(hash))
}
