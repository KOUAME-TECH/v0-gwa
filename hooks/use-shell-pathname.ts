"use client"

import { usePathname } from "next/navigation"
import { normalizeShellPathname } from "@/lib/navigation/shell-routes"

/** usePathname() identique côté serveur et navigateur, y compris pour l'accueil régénéré par l'ISR (« /index » → « / »). */
export function useShellPathname() {
  return normalizeShellPathname(usePathname())
}
