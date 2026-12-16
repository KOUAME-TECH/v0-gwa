"use client"

import { useCallback, useEffect, useState } from "react"
import { Card, CardContent } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import { fetchAdmin } from "@/lib/admin/fetch-admin"
import type { ProbeSummary } from "@/lib/admin/probes"
import { AdminLoadError } from "@/components/admin/load-error"

const STATE_LABEL: Record<ProbeSummary["state"], string> = { ok: "OK", degraded: "Dégradé", down: "HS" }
const PROBE_LABEL: Record<string, string> = { database: "Base de données", auth: "Authentification" }

/** B3 (#108) — état réel des sondes (drapeau admin_sla, contrôlé par l'appelant). */
export function HealthProbes() {
  const [probes, setProbes] = useState<ProbeSummary[] | null>(null)
  const [error, setError] = useState<{ message: string; requestId: string } | null>(null)

  const load = useCallback(async () => {
    setError(null)
    const res = await fetchAdmin<{ probes: ProbeSummary[] }>("/api/admin/health")
    if (res.ok) setProbes(res.data.probes ?? [])
    else setError({ message: `Sondes indisponibles : ${res.error}`, requestId: res.requestId })
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  return (
    <Card className="border-[#1F5C2E]/20">
      <CardContent className="p-4 space-y-3">
        <h2 className="text-sm font-medium">Sondes (état réel)</h2>
        {error ? <AdminLoadError message={error.message} requestId={error.requestId} onRetry={() => void load()} /> : null}
        {!error && !probes ? <p role="status" className="text-sm text-muted-foreground">Mesure en cours…</p> : null}
        {probes ? (
          <ul className="flex flex-wrap gap-3">
            {probes.map((p) => (
              <li key={p.name} className="flex flex-wrap items-center gap-2 text-sm">
                <span>{PROBE_LABEL[p.name] ?? p.name}</span>
                <Badge variant={p.state === "ok" ? "default" : p.state === "degraded" ? "secondary" : "destructive"}>
                  {STATE_LABEL[p.state]}
                </Badge>
                <span className="text-xs text-muted-foreground">
                  {p.lastLatencyMs != null ? `${p.lastLatencyMs} ms` : "—"}
                  {p.p95Ms != null ? ` · p95 ${p.p95Ms} ms` : ""}
                  {p.lastSuccessAt ? ` · dernier succès ${new Date(p.lastSuccessAt).toLocaleTimeString("fr-FR")}` : ""}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
      </CardContent>
    </Card>
  )
}
