"use client"

import { useEffect, useState } from "react"
import Link from "next/link"
import { WifiOff, Wifi, FilePenLine, ShoppingBag } from "lucide-react"
import { toast } from "sonner"
import { loadOfflineDraft } from "@/lib/offline/drafts"
import { loadCatalogCache } from "@/lib/offline/catalog-cache"
import { listPublishQueue } from "@/lib/offline/publish-queue"
import { flushPublishQueue } from "@/lib/offline/sync"
import { createClient } from "@/lib/supabase/client"
import { cn } from "@/lib/utils"
import { useI18n } from "@/components/i18n/i18n-provider"

type Status = "online" | "offline" | "restored"

export function OfflineBanner({ offsetForDesktopNav = false }: { offsetForDesktopNav?: boolean }) {
  const { t } = useI18n()
  const [status, setStatus] = useState<Status>("online")
  const [draftHint, setDraftHint] = useState(false)
  const [catalogHint, setCatalogHint] = useState(false)
  const [queueCount, setQueueCount] = useState(0)

  useEffect(() => {
    const refreshHints = async () => {
      try {
        const cache = loadCatalogCache()
        setCatalogHint(!!cache?.products?.length)

        const supabase = createClient()
        const {
          data: { user },
        } = await supabase.auth.getUser()
        if (!user) {
          setDraftHint(false)
          setQueueCount(0)
          return
        }
        const [product, post, queue] = await Promise.all([
          loadOfflineDraft(user.id, "product"),
          loadOfflineDraft(user.id, "post"),
          listPublishQueue(user.id),
        ])
        setDraftHint(!!(product || post))
        setQueueCount(queue.length)
      } catch {
        // ignore
      }
    }

    if (typeof navigator !== "undefined" && !navigator.onLine) {
      setStatus("offline")
      void refreshHints()
    }

    const goOff = () => {
      setStatus("offline")
      void refreshHints()
    }

    const goOn = async () => {
      setStatus("restored")
      const result = await flushPublishQueue()
      await refreshHints()
      if (result.flushed > 0) {
        toast.success(`${result.flushed} publication(s) synchronisée(s)`)
      }
      window.dispatchEvent(new CustomEvent("gwa:online-sync", { detail: result }))
      window.setTimeout(() => {
        setStatus("online")
        setDraftHint(false)
      }, 4500)
    }

    window.addEventListener("offline", goOff)
    window.addEventListener("online", goOn)
    return () => {
      window.removeEventListener("offline", goOff)
      window.removeEventListener("online", goOn)
    }
  }, [])

  if (status === "online") return null

  return (
    <div
      className={cn(
        "fixed left-0 right-0 z-[100] flex flex-wrap items-center justify-center gap-x-3 gap-y-1 px-4 py-2 text-xs font-semibold shadow-sm animate-slideUp",
        offsetForDesktopNav ? "top-0 lg:top-16" : "top-0",
        status === "offline"
          ? "bg-[#92400E] text-white"
          : "bg-[#166534] text-white",
      )}
      role="status"
      aria-live="polite"
    >
      {status === "offline" ? (
        <>
          <span className="flex basis-full flex-col items-center text-center">
            <span className="inline-flex items-center gap-1.5 text-sm">
              <WifiOff className="h-4 w-4" aria-hidden />
              {t("offline.title")}
              {queueCount > 0 ? ` · ${t("offline.queue", { count: queueCount })}` : ""}
            </span>
            <span className="text-xs font-normal opacity-95">{t("offline.body")}</span>
          </span>
          {catalogHint && (
            <Link
              href="/marketplace"
              className="inline-flex min-h-11 items-center gap-1 rounded-full bg-white/25 px-3 py-2 underline-offset-2 hover:underline"
            >
              <ShoppingBag className="h-4 w-4" aria-hidden />
              {t("offline.shop")}
            </Link>
          )}
          <Link
            href="/"
            className="inline-flex min-h-11 items-center gap-1 rounded-full bg-white/25 px-3 py-2 underline-offset-2 hover:underline"
          >
            {t("offline.feed")}
          </Link>
          {(draftHint || queueCount > 0) && (
            <Link
              href="/publier"
              className="inline-flex min-h-11 items-center gap-1 rounded-full bg-white/25 px-3 py-2 underline-offset-2 hover:underline"
            >
              <FilePenLine className="h-4 w-4" aria-hidden />
              {t("offline.publish")}
            </Link>
          )}
        </>
      ) : (
        <span className="inline-flex items-center gap-1.5 text-sm">
          <Wifi className="h-4 w-4" aria-hidden />
          {queueCount > 0
            ? t("offline.syncing", { count: queueCount })
            : t("offline.restored")}
        </span>
      )}
    </div>
  )
}
