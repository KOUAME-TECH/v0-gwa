"use client"

import { useEffect, useState } from "react"
import { formatScg } from "@/lib/scg/scale"
import { useRouter } from "next/navigation"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Banknote, TrendingUp, Clock, CheckCircle2, XCircle, AlertCircle } from "lucide-react"
import { formatDistanceToNow } from "date-fns"
import { fr } from "date-fns/locale"
import { isScgCalculated, parseOwnScgPayload, type OwnScgScore } from "@/lib/scg/own-score"

interface FactoringRequest {
  id: string
  amount_fcfa: number
  status: "pending" | "approved" | "rejected" | "disbursed"
  scg_score_snapshot: number | null
  scg_badge_snapshot: string | null
  admin_notes: string | null
  created_at: string
  decided_at: string | null
}

function fcfa(n: number | null | undefined) {
  return new Intl.NumberFormat("fr-FR").format(Math.round(Number(n) || 0)) + " FCFA"
}

const STATUS_META: Record<string, { label: string; className: string; icon: typeof Clock }> = {
  pending: { label: "En attente", className: "bg-yellow-100 text-yellow-700", icon: Clock },
  approved: { label: "Approuvée", className: "bg-blue-100 text-blue-700", icon: CheckCircle2 },
  disbursed: { label: "Décaissée", className: "bg-green-100 text-green-700", icon: CheckCircle2 },
  rejected: { label: "Refusée", className: "bg-red-100 text-red-700", icon: XCircle },
}

export default function AffacturageScreen({
  initialScg = null,
  serviceDisabled = false,
}: {
  /** Score déjà lu côté serveur via profile_self() — la carte d'éligibilité s'affiche sans attendre /api/factoring. */
  initialScg?: OwnScgScore | null
  /** Drapeau `factoring` éteint (lu côté serveur) : écran « service indisponible ». */
  serviceDisabled?: boolean
}) {
  const router = useRouter()
  const [requestsLoading, setRequestsLoading] = useState(true)
  const [profile, setProfile] = useState<{ scg_score: number; scg_bancable: boolean; scg_badge: string; scg_calculated: boolean } | null>(
    initialScg
      ? { scg_score: initialScg.score_total, scg_bancable: initialScg.bancable, scg_badge: initialScg.badge, scg_calculated: isScgCalculated(initialScg) }
      : null,
  )
  const [requests, setRequests] = useState<FactoringRequest[]>([])
  const [amount, setAmount] = useState("")
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState<string | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [disabled, setDisabled] = useState(serviceDisabled)

  useEffect(() => {
    if (serviceDisabled) return
    void load()
  }, [serviceDisabled])

  async function load() {
    setLoadError(null)
    setRequestsLoading(true)
    try {
      // Les demandes ne bloquent plus la carte d'éligibilité (cause du « rien que la nav »
      // : Promise.all attendait /api/factoring alors que /api/scg/me avait déjà répondu 200).
      if (!initialScg) {
        const scgRes = await fetch("/api/scg/me", { cache: "no-store" })
        if (scgRes.status === 401) {
          router.replace("/auth/login?redirect=/affacturage")
          return
        }
        if (!scgRes.ok) throw new Error(`score HTTP ${scgRes.status}`)
        const parsed = parseOwnScgPayload(await scgRes.json().catch(() => ({})))
        if (parsed) {
          setProfile({
            scg_score: parsed.score_total,
            scg_bancable: parsed.bancable,
            scg_badge: parsed.badge,
            scg_calculated: isScgCalculated(parsed),
          })
        } else {
          setProfile(null)
          setLoadError("Impossible de charger votre éligibilité. Réessayez.")
        }
      }
      const reqRes = await fetch("/api/factoring", { cache: "no-store" })
      if (reqRes.status === 503) {
        setDisabled(true)
        return
      }
      if (reqRes.ok) {
        const data = await reqRes.json().catch(() => ({}))
        setRequests(Array.isArray(data.requests) ? data.requests : [])
      } else {
        console.error("[affacturage] demandes HTTP", reqRes.status)
        setLoadError((e) => e || "Vos demandes n'ont pas pu être chargées.")
      }
    } catch (err) {
      console.error("[affacturage] chargement", err)
      setLoadError((e) => e || (initialScg ? "Vos demandes n'ont pas pu être chargées." : "Impossible de charger votre éligibilité. Réessayez."))
    } finally {
      setRequestsLoading(false)
    }
  }

  async function handleSubmit() {
    setError(null)
    setSuccess(null)
    const value = Number(amount.replace(/\s/g, ""))
    if (!Number.isFinite(value) || value <= 0) {
      setError("Veuillez saisir un montant valide en FCFA")
      return
    }
    setSubmitting(true)
    const res = await fetch("/api/factoring", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ amount_fcfa: value }),
    })
    const data = await res.json().catch(() => ({}))
    setSubmitting(false)
    if (res.status === 503) {
      setDisabled(true)
      return
    }
    if (!res.ok) {
      setError(data.error || "Échec de la demande")
      return
    }
    setSuccess("Demande envoyée. Un administrateur GWA l'examinera.")
    setAmount("")
    setRequests((prev) => [data.request, ...prev])
  }

  if (disabled) {
    return (
      <div className="min-h-screen bg-background">
        <main className="container mx-auto px-4 py-8 max-w-3xl">
          <h1 className="text-3xl font-bold mb-6 flex items-center gap-2">
            <Banknote className="h-7 w-7 text-[#2F7D32]" />
            Affacturage
          </h1>
          <Card role="status" data-testid="affacturage-indisponible" className="p-8 text-center">
            <AlertCircle className="h-10 w-10 mx-auto text-muted-foreground mb-3" />
            <p className="text-lg font-semibold">Service indisponible</p>
            <p className="mt-2 text-sm text-muted-foreground">
              L&apos;affacturage n&apos;est pas ouvert pour le moment. Aucune demande ne peut être envoyée.
            </p>
          </Card>
        </main>
      </div>
    )
  }

  return (
    <div className="min-h-screen bg-background">
      <main className="container mx-auto px-4 py-8 max-w-3xl">
        <div className="mb-8">
          <h1 className="text-3xl font-bold mb-2 flex items-center gap-2">
            <Banknote className="h-7 w-7 text-[#2F7D32]" />
            Affacturage
          </h1>
          <p className="text-muted-foreground">
            Obtenez une avance de trésorerie sur vos ventes. Chaque demande est étudiée par l&apos;équipe GWA.
          </p>
        </div>

        {loadError ? (
          <div role="alert" data-testid="affacturage-error" className="mb-6 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">
            <p>{loadError}</p>
            <button
              type="button"
              className="mt-1 font-medium underline"
              onClick={() => {
                void load()
              }}
            >
              Réessayer
            </button>
          </div>
        ) : null}

        {/* Score SCG : information pour la revue humaine, jamais un refus automatique */}
        {profile ? (
        <Card className="mb-6">
          <CardHeader className="pb-3">
            <CardTitle className="text-lg flex items-center gap-2">
              <TrendingUp className="h-5 w-5 text-[#2F7D32]" />
              Votre score
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="flex items-center justify-between">
              <div>
                <p className="text-sm text-muted-foreground">Score SCG</p>
                {profile?.scg_calculated === false ? (
                  <p className="text-lg font-semibold text-muted-foreground" data-testid="scg-not-calculated">Pas encore calculé</p>
                ) : (
                  <p className="text-2xl font-bold">{formatScg(profile?.scg_score)}</p>
                )}
              </div>
            </div>
            <p className="mt-4 text-sm text-muted-foreground">
              Le score aide l&apos;équipe GWA à étudier votre demande. Il ne déclenche aucun refus automatique.
            </p>
          </CardContent>
        </Card>
        ) : null}

        {/* Formulaire de demande (revue humaine, sans seuil de score) */}
        <Card className="mb-8">
          <CardHeader className="pb-3">
            <CardTitle className="text-lg">Nouvelle demande</CardTitle>
            <CardDescription>Le montant sera étudié manuellement par GWA (bêta).</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {error && (
              <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-red-700 text-sm">{error}</div>
            )}
            {success && (
              <div className="p-3 bg-green-50 border border-green-200 rounded-lg text-green-700 text-sm">
                {success}
              </div>
            )}
            <div className="space-y-2">
              <Label>Montant souhaité (FCFA)</Label>
              <Input
                type="number"
                inputMode="numeric"
                placeholder="500000"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                min={1}
              />
            </div>
            <Button onClick={handleSubmit} disabled={submitting}>
              {submitting ? "Envoi..." : "Envoyer la demande"}
            </Button>
          </CardContent>
        </Card>

        {/* Liste des demandes */}
        <h2 className="text-xl font-bold mb-4">Mes demandes</h2>
        {requestsLoading ? (
          <div className="flex items-center justify-center h-32" aria-busy="true">
            <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-primary" />
          </div>
        ) : requests.length === 0 ? (
          <Card className="p-10 text-center">
            <Banknote className="h-10 w-10 mx-auto text-muted-foreground mb-3" />
            <p className="text-muted-foreground">Aucune demande d'affacturage pour le moment.</p>
          </Card>
        ) : (
          <div className="space-y-3">
            {requests.map((req) => {
              const meta = STATUS_META[req.status] || STATUS_META.pending
              const Icon = meta.icon
              return (
                <Card key={req.id}>
                  <CardContent className="p-4">
                    <div className="flex items-center justify-between">
                      <div>
                        <p className="text-lg font-bold">{fcfa(req.amount_fcfa)}</p>
                        <p className="text-xs text-muted-foreground">
                          Demandé {formatDistanceToNow(new Date(req.created_at), { addSuffix: true, locale: fr })}
                          {req.scg_score_snapshot != null && ` · SCG ${req.scg_score_snapshot}`}
                        </p>
                      </div>
                      <Badge className={meta.className}>
                        <Icon className="h-3 w-3 mr-1" />
                        {meta.label}
                      </Badge>
                    </div>
                    {req.admin_notes && (
                      <p className="mt-3 text-sm text-muted-foreground border-t pt-3">
                        Note GWA : {req.admin_notes}
                      </p>
                    )}
                  </CardContent>
                </Card>
              )
            })}
          </div>
        )}
      </main>
    </div>
  )
}
