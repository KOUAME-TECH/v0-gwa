"use client"

import { cn } from "@/lib/utils"
import { LOCALES } from "@/lib/i18n/dictionaries"
import { useI18n } from "@/components/i18n/i18n-provider"

/** Sélecteur FR / EN : deux boutons de 44 px, état annoncé (aria-pressed). */
export function LanguageSwitcher({ className }: { className?: string }) {
  const { locale, setLocale, t } = useI18n()
  return (
    <div role="group" aria-label={t("lang.label")} className={cn("inline-flex items-center gap-1", className)}>
      {LOCALES.map((code) => (
        <button
          key={code}
          type="button"
          lang={code}
          onClick={() => setLocale(code)}
          aria-pressed={locale === code}
          aria-label={t(code === "fr" ? "lang.fr" : "lang.en")}
          className={cn(
            "inline-flex min-h-11 min-w-11 items-center justify-center rounded-full px-3 text-sm font-semibold transition-colors",
            locale === code
              ? "bg-[#1F5C2E] text-white"
              : "bg-white text-[#1F5C2E] ring-1 ring-[#1F5C2E]/20 hover:bg-[#1F5C2E]/5",
          )}
        >
          {code.toUpperCase()}
        </button>
      ))}
    </div>
  )
}
