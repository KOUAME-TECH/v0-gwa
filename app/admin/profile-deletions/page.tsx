"use client"

import { useCallback, useEffect, useState } from "react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { DELETION_REASON_CODES, DELETION_REASON_LABELS, type DeletionReasonCode } from "@/lib/admin/profile-deletion"

type RequestRow = {
  id: string
  target_user_id: string
  status: "pending" | "approved"
  initiated_at: string
  reason_code: DeletionReasonCode
  grace_until: string | null
  attempt_count: number | null
  last_error: string | null
  can_decide: boolean
  target: { full_name: string | null; user_type: string | null } | null
}

/**
 * Validation des purges de faux profils (super_admin | finance_admin).
 * Page hors section Utilisateurs : le responsable financier approuve sans
 * administrer les comptes. Inerte (message) tant que profile_deletion est éteint
 * ou que la migration 093 n'est pas appliquée.
 */
export default function ProfileDeletionRequestsPage() {
  const [rows, setRows] = useState<RequestRow[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [pending, setPending] = useState<string | null>(null)
  const [rejectReason, setRejectReason] = useState<Record<string, string>>({})

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const res = await fetch("/api/admin/profile-deletion-requests", { credentials: "include" })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || "Chargement impossible")
      setRows(data.requests || [])
    } catch (e) {
      setError(e instanceof Error ? e.message : "Chargement impossible")
      setRows([])
    }
    setLoading(false)
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const decide = async (row: RequestRow, action: "approve_hard_delete" | "reject_hard_delete") => {
    setPending(row.id)
    setError(null)
    setNotice(null)
    try {
      const body =
        action === "approve_hard_delete"
          ? { action, requestId: row.id }
          : { action, requestId: row.id, reason_code: rejectReason[row.id] || "" }
      const res = await fetch("/api/admin/profile-deletion-requests", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        setError(data.retryable ? `${data.error} (réessayable)` : data.error || "Action impossible")
      } else {
        setNotice(data.message || "Fait.")
      }
    } catch {
      setError("Connexion impossible. Réessayez.")
    }
    setPending(null)
    void load()
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold">Purges de profils à valider</h1>
        <p className="text-muted-foreground">
          Double validation : l&apos;approbateur doit être distinct de l&apos;initiateur. La purge supprime le compte
          et le profil après le délai de grâce, sans blocage ni gel, et seulement sans écriture comptable.
        </p>
      </div>
      {error ? (
        <div className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive" role="alert">
          {error}
        </div>
      ) : null}
      {notice ? (
        <div className="rounded-md border border-[#2F7D32]/30 bg-[#2F7D32]/5 p-3 text-sm" role="status">
          {notice}
        </div>
      ) : null}
      <Card>
        <CardHeader>
          <CardTitle>Demandes en cours</CardTitle>
          <CardDescription>{loading ? "Chargement…" : `${rows.length} demande(s)`}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {!loading && rows.length === 0 ? <p className="text-sm text-muted-foreground">Aucune demande.</p> : null}
          {rows.map((row) => (
            <div key={row.id} className="space-y-3 rounded-lg border p-4">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{row.target?.full_name || "Profil"}</span>
                {row.target?.user_type ? <Badge variant="outline">{row.target.user_type}</Badge> : null}
                <Badge variant={row.status === "approved" ? "destructive" : "secondary"}>
                  {row.status === "approved" ? "Approuvée, exécution à reprendre" : "En attente"}
                </Badge>
                {row.last_error ? <Badge variant="outline">Dernière erreur : {row.last_error}</Badge> : null}
              </div>
              <p className="text-sm text-muted-foreground">
                Motif : {DELETION_REASON_LABELS[row.reason_code] ?? row.reason_code}
                {row.grace_until ? ` · purge possible à partir du ${row.grace_until.slice(0, 10)}` : ""}
              </p>
              {row.can_decide ? (
                <div className="space-y-2">
                  <select
                    className="w-full rounded-md border bg-background p-2 text-sm"
                    aria-label="Motif du refus"
                    value={rejectReason[row.id] || ""}
                    onChange={(e) => setRejectReason((m) => ({ ...m, [row.id]: e.target.value }))}
                  >
                    <option value="">Motif du refus…</option>
                    {DELETION_REASON_CODES.map((code) => (
                      <option key={code} value={code}>
                        {DELETION_REASON_LABELS[code]}
                      </option>
                    ))}
                  </select>
                  <div className="flex gap-2">
                    <Button variant="destructive" disabled={pending === row.id} onClick={() => void decide(row, "approve_hard_delete")}>
                      {row.status === "approved" ? "Reprendre la purge" : "Approuver la purge"}
                    </Button>
                    <Button
                      variant="outline"
                      disabled={pending === row.id || !rejectReason[row.id]}
                      onClick={() => void decide(row, "reject_hard_delete")}
                    >
                      Refuser
                    </Button>
                  </div>
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">Vous avez initié cette demande : un autre administrateur doit décider.</p>
              )}
            </div>
          ))}
        </CardContent>
      </Card>
    </div>
  )
}
