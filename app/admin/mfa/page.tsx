"use client"

import { useCallback, useEffect, useState } from "react"
import { useRouter } from "next/navigation"
import { createClient } from "@/lib/supabase/client"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { ShieldCheck } from "lucide-react"

/**
 * B1 (#106) — enrôlement et vérification TOTP des comptes admin (Supabase Auth, auth.mfa).
 * Aucune donnée TOTP n'est envoyée à nos API ni journalisée : tout passe par le client Supabase.
 * Le secret n'est affiché qu'au moment de l'enrôlement, pour une saisie manuelle dans l'application.
 * Perte du facteur : procédure de secours dans docs/backoffice-lot-b.md (aucun contournement automatique).
 */
type Phase = "loading" | "done" | "verify" | "enroll" | "error"

export default function AdminMfaPage() {
  const router = useRouter()
  const [phase, setPhase] = useState<Phase>("loading")
  const [factorId, setFactorId] = useState<string | null>(null)
  const [qr, setQr] = useState<string | null>(null)
  const [secret, setSecret] = useState<string | null>(null)
  const [code, setCode] = useState("")
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)

  const load = useCallback(async () => {
    setMessage(null)
    const supabase = createClient()
    const [{ data: aal, error: aalError }, { data: factors, error: factorsError }] = await Promise.all([
      supabase.auth.mfa.getAuthenticatorAssuranceLevel(),
      supabase.auth.mfa.listFactors(),
    ])
    if (aalError || factorsError || !aal || !factors) {
      setPhase("error")
      return
    }
    if (aal.currentLevel === "aal2") {
      setPhase("done")
      return
    }
    const verified = factors.totp.find((f) => f.status === "verified")
    if (verified) {
      setFactorId(verified.id)
      setPhase("verify")
      return
    }
    setPhase("enroll")
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  async function startEnroll() {
    setBusy(true)
    setMessage(null)
    const supabase = createClient()
    // Facteurs non vérifiés d'un essai précédent : inutilisables, retirés avant un nouvel enrôlement.
    const { data: factors } = await supabase.auth.mfa.listFactors()
    for (const f of factors?.all ?? []) {
      if (f.factor_type === "totp" && f.status !== "verified") await supabase.auth.mfa.unenroll({ factorId: f.id })
    }
    const { data, error } = await supabase.auth.mfa.enroll({ factorType: "totp", friendlyName: "GWA back-office" })
    if (error || !data) {
      setMessage("Enrôlement impossible. Réessayez ou contactez un super administrateur.")
    } else {
      setFactorId(data.id)
      setQr(data.totp.qr_code)
      setSecret(data.totp.secret)
    }
    setBusy(false)
  }

  async function verify() {
    if (!factorId || !/^\d{6}$/.test(code)) {
      setMessage("Saisissez le code à 6 chiffres de votre application.")
      return
    }
    setBusy(true)
    setMessage(null)
    const supabase = createClient()
    const { error } = await supabase.auth.mfa.challengeAndVerify({ factorId, code })
    setBusy(false)
    if (error) {
      setMessage("Code refusé. Vérifiez l’heure de votre téléphone et réessayez.")
      return
    }
    setSecret(null)
    setQr(null)
    setCode("")
    router.replace("/admin")
    router.refresh()
  }

  const codeField = (
    <div className="space-y-2">
      <Label htmlFor="mfa-code">Code à 6 chiffres</Label>
      <Input
        id="mfa-code"
        inputMode="numeric"
        autoComplete="one-time-code"
        pattern="[0-9]{6}"
        maxLength={6}
        value={code}
        onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
        className="max-w-40 text-lg tracking-widest"
      />
      <Button onClick={() => void verify()} disabled={busy} className="min-h-10">
        {busy ? "Vérification…" : "Vérifier"}
      </Button>
    </div>
  )

  return (
    <div className="max-w-xl space-y-6">
      <h1 className="text-2xl font-bold flex items-center gap-2">
        <ShieldCheck className="h-6 w-6" aria-hidden="true" />
        Sécurité du compte (MFA)
      </h1>
      <Card>
        <CardHeader>
          <CardTitle>Authentification à deux facteurs (TOTP)</CardTitle>
          <CardDescription>
            Application compatible : Google Authenticator, Microsoft Authenticator, Aegis, 1Password…
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {phase === "loading" && <p role="status">Chargement…</p>}
          {phase === "error" && (
            <div className="space-y-2">
              <p role="alert">Lecture de l’état MFA impossible.</p>
              <Button variant="outline" onClick={() => void load()} className="min-h-10">
                Réessayer
              </Button>
            </div>
          )}
          {phase === "done" && <p>Votre session est vérifiée par MFA (niveau aal2).</p>}
          {phase === "verify" && (
            <>
              <p>Saisissez le code affiché par votre application pour continuer.</p>
              {codeField}
            </>
          )}
          {phase === "enroll" && !qr && (
            <div className="space-y-2">
              <p>Aucun facteur n’est encore enregistré pour votre compte.</p>
              <Button onClick={() => void startEnroll()} disabled={busy} className="min-h-10">
                {busy ? "Préparation…" : "Configurer l’application d’authentification"}
              </Button>
            </div>
          )}
          {phase === "enroll" && qr && (
            <div className="space-y-4">
              <p>1. Scannez ce QR code avec votre application.</p>
              <img src={qr} alt="QR code d’enrôlement TOTP" width={192} height={192} className="border rounded bg-white p-2" />
              {secret ? (
                <p className="text-sm">
                  Ou saisissez la clé manuellement : <code className="break-all rounded bg-muted px-1">{secret}</code>
                </p>
              ) : null}
              <p>2. Saisissez le code généré pour terminer.</p>
              {codeField}
            </div>
          )}
          {message ? (
            <p role="alert" className="text-sm text-destructive">
              {message}
            </p>
          ) : null}
        </CardContent>
      </Card>
      <p className="text-sm text-muted-foreground">
        Téléphone perdu ou facteur inaccessible : contactez un super administrateur. Aucune réinitialisation
        automatique n’est possible.
      </p>
    </div>
  )
}
