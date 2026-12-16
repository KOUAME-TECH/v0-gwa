"use client"

import { Button } from "@/components/ui/button"

/** B3 (#108) — erreur de chargement admin : message, request_id et bouton « Réessayer ». */
export function AdminLoadError({ message, requestId, onRetry }: { message: string; requestId?: string | null; onRetry: () => void }) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-3 rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm">
      <span>{message}</span>
      {requestId ? <span className="text-xs text-muted-foreground">Réf. {requestId}</span> : null}
      <Button variant="outline" size="sm" className="min-h-9" onClick={onRetry}>
        Réessayer
      </Button>
    </div>
  )
}
