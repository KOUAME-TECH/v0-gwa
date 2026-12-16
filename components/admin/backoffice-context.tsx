"use client"

import { createContext, useContext } from "react"
import { allBackofficeFlagsOff, type BackofficeFlags } from "@/lib/feature-flags/backoffice"

/** Drapeaux du lot B fournis par le layout admin (lus via /api/auth/admin-status). Défaut : tous éteints. */
const BackofficeFlagsContext = createContext<BackofficeFlags>(allBackofficeFlagsOff())

export const BackofficeFlagsProvider = BackofficeFlagsContext.Provider

export function useBackofficeFlags(): BackofficeFlags {
  return useContext(BackofficeFlagsContext)
}
