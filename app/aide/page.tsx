"use client"

import Link from "next/link"
import { YellyAideButton } from "@/components/yelly/yelly-aide-button"
import { WHATSAPP_LINK } from "@/lib/contact"
import { MessageCircle, HelpCircle } from "lucide-react"
import { useI18n } from "@/components/i18n/i18n-provider"
import { LanguageSwitcher } from "@/components/i18n/language-switcher"
import type { MessageKey } from "@/lib/i18n/dictionaries"

// Score SCG de 0 à 1000 : les textes (aide.a3, aide.a4) sont dans lib/i18n/dictionaries.ts.
const FAQ: { q: MessageKey; a: MessageKey }[] = [
  { q: "aide.q1", a: "aide.a1" },
  { q: "aide.q2", a: "aide.a2" },
  { q: "aide.q3", a: "aide.a3" },
  { q: "aide.q4", a: "aide.a4" },
  { q: "aide.q5", a: "aide.a5" },
  { q: "aide.q6", a: "aide.a6" },
]

export default function AidePage() {
  const { t } = useI18n()
  return (
    <div className="min-h-screen bg-gradient-to-b from-[#FFF6E5] to-white pb-24 px-4 pt-6">
      <header className="mb-6">
        <div className="flex items-start justify-between gap-3">
          <p className="text-sm font-medium text-[#C27D10] flex items-center gap-1.5">
            <HelpCircle className="h-4 w-4" aria-hidden />
            {t("aide.kicker")}
          </p>
          <LanguageSwitcher />
        </div>
        <h1 className="text-2xl font-bold text-[#1F5C2E]">{t("aide.h1")}</h1>
        <p className="mt-1 text-sm text-[#6B7280]">
          {t("aide.intro")}
        </p>
      </header>

      <div className="mb-6 flex flex-wrap gap-2">
        <YellyAideButton source="aide_page" />
        <a
          href={`${WHATSAPP_LINK}?text=${encodeURIComponent(t("aide.whatsappText"))}`}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex min-h-11 items-center gap-2 rounded-full bg-[#25D366] px-4 py-2 text-sm font-semibold text-white"
        >
          <MessageCircle className="h-4 w-4" aria-hidden />
          WhatsApp
        </a>
      </div>

      <ul className="space-y-3">
        {FAQ.map((item) => (
          <li
            key={item.q}
            className="rounded-2xl bg-white p-4 ring-1 ring-[#1F5C2E]/10"
          >
            <h2 className="text-base font-semibold text-[#1a1a1a]">{t(item.q)}</h2>
            <p className="mt-1.5 text-sm leading-relaxed text-[#4B5563]">{t(item.a)}</p>
          </li>
        ))}
      </ul>

      <p className="mt-8 text-center text-sm text-[#6B7280]">
        <Link href="/profil" className="inline-flex min-h-11 items-center font-medium text-[#1F5C2E] underline">
          {t("aide.backProfile")}
        </Link>
        {" · "}
        <Link href="/contact" className="inline-flex min-h-11 items-center font-medium text-[#1F5C2E] underline">
          {t("aide.contact")}
        </Link>
      </p>
    </div>
  )
}
