"use client"

import { useCallback, useEffect, useState } from "react"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Badge } from "@/components/ui/badge"
import { AlertTriangle, CheckCircle, RefreshCw, ShieldCheck } from "lucide-react"

/**
 * Page Configuration unique (lot A #104). Remplace l'ancienne page Paramètres, dont les 5 réglages
 * n'étaient lus par aucun code (D5 : retirés). Contenu : coupe-circuit maintenance, drapeaux de
 * gouvernance, registre de paramètres (099), demandes à quatre yeux (099/100), journal chaîné.
 */

type Flag = { name: string; is_active_public: boolean | null; description: string | null }
type Param = { key: string; domain: string; unit: string | null; sensitivity: string; legacy_source: string | null; description_fr: string }
type Value = { id: number; key: string; country_code: string | null; scope: Record<string, unknown>; value: unknown; version: number; effective_from: string; effective_to: string | null }
type Journal = { source: string; id: number; created_at: string; action: string; subject: string; hash: string }
type Integrity = { ok: boolean; rows_checked: number; first_broken_id: number | null } | null
type ConfigData = {
  role: string
  me: string
  flags: Flag[]
  migration_required: boolean
  parameters: Param[]
  values: Value[]
  journal: Journal[]
  integrity: Record<string, Integrity>
}
type Request = { id: string; kind: string; target_id: string; payload: Record<string, unknown>; reason: string; status: string; requested_by: string; requested_at: string }

const KIND_LABELS: Record<string, string> = {
  config_parameter_value: "Paramètre",
  feature_flag_rule: "Règle de drapeau",
  pricing_plan_update: "Grille : offre",
  pricing_settings_update: "Grille : simulateur",
  payout_mark_paid: "Versement payé",
}

const fmt = (d: string | null) => (d ? new Date(d).toLocaleString("fr-FR", { timeZone: "Africa/Abidjan" }) : "—")

export default function AdminConfigurationPage() {
  const [data, setData] = useState<ConfigData | null>(null)
  const [requests, setRequests] = useState<Request[]>([])
  const [loading, setLoading] = useState(true)
  const [message, setMessage] = useState<string | null>(null)
  const [form, setForm] = useState({ key: "", country_code: "", value: "", effective_from: "", reason: "" })

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const [c, r] = await Promise.all([
        fetch("/api/admin/config", { credentials: "include" }).then((x) => x.json().catch(() => ({}))),
        fetch("/api/admin/change-requests?status=pending", { credentials: "include" }).then((x) => x.json().catch(() => ({}))),
      ])
      if (c && Array.isArray(c.flags)) setData(c as ConfigData)
      setRequests(Array.isArray(r?.requests) ? r.requests : [])
    } catch {
      setMessage("Erreur réseau")
    }
    setLoading(false)
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const flag = (name: string) => data?.flags.find((f) => f.name === name)?.is_active_public === true
  const registryOn = flag("config_registry")
  const isSuper = data?.role === "super_admin"
  const canApprove = data?.role === "super_admin" || data?.role === "finance_admin"

  async function toggleMaintenance() {
    const next = !flag("maintenance_mode")
    const reason = window.prompt(next ? "Motif de la mise en maintenance (obligatoire)" : "Motif de la remise en service")
    if (!reason || reason.trim().length < 3) return
    const res = await fetch("/api/admin/features", {
      method: "PATCH",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "maintenance_mode", is_active_public: next, reason: reason.trim() }),
    })
    const body = await res.json().catch(() => ({}))
    setMessage(res.ok ? (next ? "Maintenance activée" : "Site remis en service") : body.error || "Échec")
    void load()
  }

  async function decide(id: string, decision: "approve" | "reject" | "cancel") {
    let reason: string | undefined
    if (decision === "reject") {
      const r = window.prompt("Motif du refus (obligatoire)")
      if (!r || r.trim().length < 3) return
      reason = r.trim()
    }
    const res = await fetch("/api/admin/change-requests/" + id, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(reason ? { decision, reason } : { decision }),
    })
    const body = await res.json().catch(() => ({}))
    setMessage(res.ok ? "Demande " + (body.status || "traitée") : body.error || "Échec")
    void load()
  }

  async function propose() {
    let value: unknown = form.value
    try {
      value = JSON.parse(form.value)
    } catch {
      /* texte brut */
    }
    const res = await fetch("/api/admin/change-requests", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: "config_parameter_value",
        key: form.key,
        country_code: form.country_code || null,
        value,
        effective_from: form.effective_from ? new Date(form.effective_from).toISOString() : new Date().toISOString(),
        reason: form.reason,
      }),
    })
    const body = await res.json().catch(() => ({}))
    setMessage(res.ok ? "Demande créée : une autre personne doit la valider" : body.error || "Échec")
    if (res.ok) setForm({ key: "", country_code: "", value: "", effective_from: "", reason: "" })
    void load()
  }

  if (loading && !data) {
    return (
      <div className="flex items-center justify-center py-12">
        <RefreshCw className="h-6 w-6 animate-spin text-muted-foreground" />
      </div>
    )
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold md:text-3xl">Configuration</h1>
          <p className="text-muted-foreground">Coupe-circuit, registre de paramètres, validations à quatre yeux et historique</p>
        </div>
        <Button variant="outline" onClick={() => void load()}>
          <RefreshCw className="mr-2 h-4 w-4" />
          Actualiser
        </Button>
      </div>
      {message && <p className="rounded-md border p-3 text-sm">{message}</p>}

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <AlertTriangle className="h-5 w-5" />
            Coupe-circuit maintenance
          </CardTitle>
          <CardDescription>
            Allumé : le site public et les API membres répondent « maintenance » ; le back-office, la connexion, les webhooks et le cron restent ouverts.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex items-center gap-4">
          <Badge variant={flag("maintenance_mode") ? "destructive" : "outline"}>{flag("maintenance_mode") ? "MAINTENANCE" : "Site normal"}</Badge>
          {isSuper ? (
            <Button variant={flag("maintenance_mode") ? "default" : "destructive"} onClick={() => void toggleMaintenance()}>
              {flag("maintenance_mode") ? "Remettre en service" : "Mettre en maintenance"}
            </Button>
          ) : (
            <span className="text-sm text-muted-foreground">Réservé au super administrateur</span>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <ShieldCheck className="h-5 w-5" />
            Gouvernance
          </CardTitle>
          <CardDescription>Drapeaux éteints par défaut ; ils se pilotent dans Fonctionnalités (super administrateur).</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-2 sm:grid-cols-3">
          {["config_registry", "four_eyes_pricing", "four_eyes_payouts"].map((n) => (
            <div key={n} className="flex items-center justify-between rounded-md border p-3 text-sm">
              <span>{n}</span>
              <Badge variant={flag(n) ? "default" : "outline"}>{flag(n) ? "allumé" : "éteint"}</Badge>
            </div>
          ))}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Demandes à valider ({requests.length})</CardTitle>
          <CardDescription>L&apos;initiateur ne peut jamais valider sa propre demande.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          {requests.length === 0 && <p className="text-sm text-muted-foreground">Aucune demande en attente.</p>}
          {requests.map((r) => (
            <div key={r.id} className="flex flex-col gap-2 rounded-md border p-3 text-sm md:flex-row md:items-center md:justify-between">
              <div>
                <Badge variant="outline">{KIND_LABELS[r.kind] || r.kind}</Badge> <strong>{r.target_id}</strong>
                <div className="text-muted-foreground">
                  {r.reason} — {fmt(r.requested_at)}
                </div>
                <code className="text-xs">{JSON.stringify(r.payload)}</code>
              </div>
              <div className="flex gap-2">
                {r.requested_by === data?.me ? (
                  <Button size="sm" variant="outline" onClick={() => void decide(r.id, "cancel")}>
                    Annuler
                  </Button>
                ) : canApprove ? (
                  <>
                    <Button size="sm" onClick={() => void decide(r.id, "approve")}>
                      <CheckCircle className="mr-1 h-4 w-4" />
                      Valider
                    </Button>
                    <Button size="sm" variant="destructive" onClick={() => void decide(r.id, "reject")}>
                      Refuser
                    </Button>
                  </>
                ) : null}
              </div>
            </div>
          ))}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Registre de paramètres</CardTitle>
          <CardDescription>
            {data?.migration_required
              ? "Migration 099 non appliquée : registre indisponible."
              : registryOn
                ? "Valeurs datées et versionnées par pays. Toute modification passe par une demande validée par une 2e personne."
                : "Registre en lecture seule : le drapeau config_registry est éteint, platform_settings reste la source utilisée."}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-muted-foreground">
                  <th className="p-2">Clé</th>
                  <th className="p-2">Sensibilité</th>
                  <th className="p-2">Pays</th>
                  <th className="p-2">Valeur</th>
                  <th className="p-2">Version</th>
                  <th className="p-2">Effet</th>
                </tr>
              </thead>
              <tbody>
                {(data?.parameters ?? []).flatMap((p) => {
                  const vals = (data?.values ?? []).filter((v) => v.key === p.key)
                  if (vals.length === 0) return [<tr key={p.key}><td className="p-2">{p.key}</td><td className="p-2">{p.sensitivity}</td><td className="p-2" colSpan={4}>défaut</td></tr>]
                  return vals.map((v) => (
                    <tr key={v.id} className="border-t">
                      <td className="p-2" title={p.description_fr}>{p.key}</td>
                      <td className="p-2">{p.sensitivity}</td>
                      <td className="p-2">{v.country_code || "global"}</td>
                      <td className="p-2"><code>{JSON.stringify(v.value)}</code></td>
                      <td className="p-2">v{v.version}</td>
                      <td className="p-2">{fmt(v.effective_from)} → {v.effective_to ? fmt(v.effective_to) : "…"}</td>
                    </tr>
                  ))
                })}
              </tbody>
            </table>
          </div>
          {registryOn && canApprove && (
            <div className="grid gap-3 rounded-md border p-3 md:grid-cols-5">
              <div><Label>Clé</Label><Input value={form.key} onChange={(e) => setForm({ ...form, key: e.target.value })} placeholder="payout.fee_cost" /></div>
              <div><Label>Pays (vide = global)</Label><Input value={form.country_code} onChange={(e) => setForm({ ...form, country_code: e.target.value.toUpperCase() })} placeholder="CI" /></div>
              <div><Label>Valeur (JSON)</Label><Input value={form.value} onChange={(e) => setForm({ ...form, value: e.target.value })} /></div>
              <div><Label>Date d&apos;effet</Label><Input type="datetime-local" value={form.effective_from} onChange={(e) => setForm({ ...form, effective_from: e.target.value })} /></div>
              <div><Label>Motif</Label><Input value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} /></div>
              <Button className="md:col-span-5" onClick={() => void propose()} disabled={!form.key || !form.value || form.reason.trim().length < 3}>
                Proposer (validation par une 2e personne)
              </Button>
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Historique (journal chaîné)</CardTitle>
          <CardDescription>
            {Object.entries(data?.integrity ?? {}).map(([k, v]) => (
              <span key={k} className="mr-3">
                {k} : {v ? (v.ok ? "intègre (" + v.rows_checked + ")" : "ALTÉRÉ à l'entrée " + v.first_broken_id) : "—"}
              </span>
            ))}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-1 text-sm">
          {(data?.journal ?? []).length === 0 && <p className="text-muted-foreground">Aucune entrée.</p>}
          {(data?.journal ?? []).map((j) => (
            <div key={j.source + j.id} className="flex flex-wrap gap-2 border-b py-1">
              <span className="text-muted-foreground">{fmt(j.created_at)}</span>
              <Badge variant="outline">{j.source}</Badge>
              <span>{j.action}</span>
              <strong>{j.subject}</strong>
              <code className="text-xs text-muted-foreground">{j.hash.slice(0, 12)}…</code>
            </div>
          ))}
        </CardContent>
      </Card>
    </div>
  )
}
