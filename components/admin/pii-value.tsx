"use client"

import { useState } from "react"
import type { PiiField, PiiTargetType } from "@/lib/admin/pii"

/**
 * B2 (#107) — affiche une donnée personnelle masquée avec un bouton « Afficher ».
 * Non masquée (drapeau admin_pii_masking éteint) : rend la valeur telle quelle, sans balisage ajouté.
 * La révélation passe par POST /api/admin/pii/reveal, qui journalise PII_VIEWED avant de répondre.
 * La valeur révélée reste en mémoire du composant (jamais dans la console ni le stockage local).
 */
export function PiiValue({
  value,
  masked,
  targetType,
  targetId,
  field,
}: {
  value: string | null | undefined
  masked: boolean
  targetType: PiiTargetType
  targetId: string | null | undefined
  field: PiiField
}) {
  const [revealed, setRevealed] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  if (!masked) return <>{value}</>

  const label = field === "email" ? "l’e-mail" : "le téléphone"

  async function reveal() {
    if (!targetId) return
    setBusy(true)
    setError(null)
    try {
      const res = await fetch("/api/admin/pii/reveal", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ target_type: targetType, target_id: targetId, field }),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) {
        setError(typeof body?.error === "string" ? body.error : "Affichage impossible")
      } else {
        setRevealed(typeof body?.value === "string" ? body.value : "—")
      }
    } catch {
      setError("Affichage impossible")
    }
    setBusy(false)
  }

  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      <span>{revealed ?? value ?? "—"}</span>
      {revealed === null && value ? (
        <button
          type="button"
          onClick={() => void reveal()}
          disabled={busy}
          aria-label={`Afficher ${label} (consultation journalisée)`}
          className="min-h-6 min-w-6 rounded px-1 text-xs font-medium text-[#1F5C2E] underline underline-offset-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1F5C2E] disabled:opacity-60"
        >
          {busy ? "…" : "Afficher"}
        </button>
      ) : null}
      {error ? (
        <span role="alert" className="text-xs text-destructive">
          {error}
        </span>
      ) : null}
    </span>
  )
}
