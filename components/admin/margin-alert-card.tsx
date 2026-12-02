"use client"

import { useEffect, useState } from "react"
import Link from "next/link"
import { AlertTriangle, CheckCircle2 } from "lucide-react"
import { Card, CardContent } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"

type Alert = {
  id: string
  order_number: string | null
  plan_name: string | null
  product_price: number
  total_amount: number
  margin: number
  level: "loss" | "low"
}

type Payload = {
  period: number
  threshold_fcfa: number
  surplus_mode?: "legacy" | "commission_minus_1pt"
  evaluated: number
  truncated: boolean
  losses: number
  low: number
  alerts: Alert[]
}

const money = (n: number) => new Intl.NumberFormat("fr-FR").format(Math.round(n))

const modeLabel = (m?: string) => (m === "commission_minus_1pt" ? "commission − 1 point" : "historique (legacy)")

/** Alerte de marge : invisible pour les rôles sans accès « finances » (403) ou si l'API est indisponible. */
export function MarginAlertCard({ period = 30 }: { period?: number }) {
  const [data, setData] = useState<Payload | null>(null)

  useEffect(() => {
    let cancelled = false
    fetch(`/api/admin/margin-alerts?period=${period}`, { credentials: "include" })
      .then(async (res) => (res.ok ? ((await res.json()) as Payload) : null))
      .then((payload) => {
        if (!cancelled) setData(payload)
      })
      .catch(() => {
        if (!cancelled) setData(null)
      })
    return () => {
      cancelled = true
    }
  }, [period])

  if (!data) return null
  const total = data.losses + data.low

  if (total === 0) {
    return (
      <Card className="border-[#1F5C2E]/20" data-testid="margin-alert-ok">
        <CardContent className="flex items-center gap-2 p-4 text-sm">
          <CheckCircle2 className="h-4 w-4 text-[#1F5C2E]" />
          Marges : aucune commande sous le seuil sur {data.period} jours ({data.evaluated} contrôlées).
        </CardContent>
      </Card>
    )
  }

  return (
    <Card className={data.losses > 0 ? "border-red-300 bg-red-50" : "border-amber-300 bg-amber-50"} data-testid="margin-alert">
      <CardContent className="space-y-3 p-4">
        <div className="flex flex-wrap items-center gap-2">
          <AlertTriangle className={`h-5 w-5 ${data.losses > 0 ? "text-red-700" : "text-amber-700"}`} />
          <span className="font-medium">
            Marge : {data.losses} commande{data.losses > 1 ? "s" : ""} à perte, {data.low} sous {money(data.threshold_fcfa)} F
            au-dessus du seuil de franchise
          </span>
          <Badge variant="outline">{data.period} jours</Badge>
          <Link href="/admin/pricing" className="ml-auto text-sm underline">
            Simulateur
          </Link>
        </div>
        <ul className="space-y-1 text-sm">
          {data.alerts.map((a) => (
            <li key={a.id} className="flex flex-wrap justify-between gap-2">
              <span>
                {a.order_number ? `#${a.order_number}` : `#${a.id.slice(0, 8)}`}
                {a.plan_name ? ` · ${a.plan_name}` : ""} · panier {money(a.product_price)} F
              </span>
              <span className={a.level === "loss" ? "font-semibold text-red-700" : "font-semibold text-amber-700"}>
                marge {money(a.margin)} F
              </span>
            </li>
          ))}
        </ul>
        <p className="text-xs text-[#6B7280]">
          Mode de surplus actif : {modeLabel(data.surplus_mode)}. La marge utilise la commission enregistrée sur
          chaque commande, donc celle du mode actif à sa création.
        </p>
        {data.truncated ? <p className="text-xs text-[#6B7280]">Période tronquée aux dernières commandes.</p> : null}
      </CardContent>
    </Card>
  )
}
