import { getFeatureFlag } from "@/lib/feature-flags/server"
import { BACKOFFICE_FLAGS, type BackofficeFlags } from "@/lib/feature-flags/backoffice"

/** Lecture serveur des 6 drapeaux du lot B (fail-closed, cache 30 s de core.ts). */
export async function getBackofficeFlags(): Promise<BackofficeFlags> {
  const values = await Promise.all(BACKOFFICE_FLAGS.map((k) => getFeatureFlag(k).catch(() => false)))
  return Object.fromEntries(BACKOFFICE_FLAGS.map((k, i) => [k, values[i] === true])) as BackofficeFlags
}
