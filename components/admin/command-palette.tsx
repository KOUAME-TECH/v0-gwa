"use client"

import { useEffect, useId, useMemo, useRef, useState } from "react"
import { useRouter } from "next/navigation"
import { Search } from "lucide-react"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import type { AdminRole } from "@/lib/auth/admin-permissions"
import { paletteEntries } from "@/lib/admin/nav-groups"
import { cn } from "@/lib/utils"

/**
 * B4 (#109) — palette Cmd/Ctrl+K (drapeau admin_nav_v2). N'affiche que les écrans autorisés au rôle.
 * Clavier : ↑/↓ pour choisir, Entrée pour ouvrir, Échap pour fermer. Combobox ARIA + listbox.
 */
export function AdminCommandPalette({ role }: { role: AdminRole }) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")
  const [active, setActive] = useState(0)
  const router = useRouter()
  const listId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const entries = useMemo(() => paletteEntries(role, query), [role, query])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault()
        setOpen((v) => !v)
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])

  useEffect(() => {
    if (!open) {
      setQuery("")
      setActive(0)
    }
  }, [open])

  useEffect(() => setActive(0), [query])

  const go = (href: string) => {
    setOpen(false)
    router.push(href)
  }

  const onInputKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault()
      setActive((i) => (entries.length ? (i + 1) % entries.length : 0))
    } else if (e.key === "ArrowUp") {
      e.preventDefault()
      setActive((i) => (entries.length ? (i - 1 + entries.length) % entries.length : 0))
    } else if (e.key === "Enter" && entries[active]) {
      e.preventDefault()
      go(entries[active].href)
    }
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="hidden sm:inline-flex min-h-10 items-center gap-2 rounded-md border bg-background px-3 text-sm text-muted-foreground hover:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1F5C2E]"
        aria-keyshortcuts="Control+K Meta+K"
      >
        <Search className="h-4 w-4" aria-hidden="true" />
        Rechercher un écran
        <kbd className="rounded border px-1.5 text-xs">Ctrl K</kbd>
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="p-0 gap-0 max-w-lg" onOpenAutoFocus={(e) => { e.preventDefault(); inputRef.current?.focus() }}>
          <DialogTitle className="sr-only">Aller à un écran du back-office</DialogTitle>
          <DialogDescription className="sr-only">
            Tapez pour filtrer, flèches pour choisir, Entrée pour ouvrir.
          </DialogDescription>
          <div className="flex items-center gap-2 border-b px-3">
            <Search className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
            <input
              ref={inputRef}
              role="combobox"
              aria-expanded="true"
              aria-controls={listId}
              aria-activedescendant={entries[active] ? `${listId}-${active}` : undefined}
              aria-label="Rechercher un écran"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={onInputKey}
              placeholder="Rechercher un écran…"
              className="h-12 w-full bg-transparent text-sm outline-none"
            />
          </div>
          <ul id={listId} role="listbox" aria-label="Écrans" className="max-h-80 overflow-y-auto p-2">
            {entries.length === 0 ? (
              <li className="px-3 py-6 text-center text-sm text-muted-foreground" role="presentation">
                Aucun écran trouvé
              </li>
            ) : (
              entries.map((e, i) => (
                <li
                  key={e.href}
                  id={`${listId}-${i}`}
                  role="option"
                  aria-selected={i === active}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => go(e.href)}
                  className={cn(
                    "flex min-h-10 cursor-pointer items-center justify-between rounded-md px-3 text-sm",
                    i === active ? "bg-[#2F7D32] text-white" : "text-foreground",
                  )}
                >
                  <span>{e.label}</span>
                  <span className={cn("text-xs", i === active ? "text-white/90" : "text-muted-foreground")}>{e.group}</span>
                </li>
              ))
            )}
          </ul>
        </DialogContent>
      </Dialog>
    </>
  )
}
