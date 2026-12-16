/**
 * B3 (#108) — sondes réelles du tableau de bord (drapeau admin_sla).
 * Aucune sonde n'appelle un prestataire de paiement ni de SMS ; aucune n'expose de secret.
 * Historique en mémoire par instance serveur (dernier succès, p95 sur les 50 derniers essais) :
 * il repart de zéro à chaque démarrage d'instance (limite documentée).
 */
export type ProbeState = "ok" | "degraded" | "down"

export interface ProbeSample {
  at: number
  ok: boolean
  latencyMs: number
}

export interface ProbeSummary {
  name: string
  state: ProbeState
  lastLatencyMs: number | null
  p95Ms: number | null
  lastSuccessAt: string | null
  samples: number
}

export const PROBE_DEGRADED_MS = 1500
export const PROBE_TIMEOUT_MS = 5000
const MAX_SAMPLES = 50

export function p95(values: number[]): number | null {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1)
  return Math.round(sorted[idx])
}

export function classifyProbe(sample: ProbeSample | null | undefined, degradedMs = PROBE_DEGRADED_MS): ProbeState {
  if (!sample || !sample.ok) return "down"
  return sample.latencyMs > degradedMs ? "degraded" : "ok"
}

const history = new Map<string, ProbeSample[]>()

export function resetProbeHistory() {
  history.clear()
}

export function recordProbe(name: string, sample: ProbeSample) {
  const list = history.get(name) ?? []
  list.push(sample)
  while (list.length > MAX_SAMPLES) list.shift()
  history.set(name, list)
}

export function summarizeProbe(name: string): ProbeSummary {
  const list = history.get(name) ?? []
  const last = list[list.length - 1] ?? null
  const lastOk = [...list].reverse().find((s) => s.ok) ?? null
  return {
    name,
    state: classifyProbe(last),
    lastLatencyMs: last ? Math.round(last.latencyMs) : null,
    p95Ms: p95(list.filter((s) => s.ok).map((s) => s.latencyMs)),
    lastSuccessAt: lastOk ? new Date(lastOk.at).toISOString() : null,
    samples: list.length,
  }
}

/** Exécute une sonde avec délai maximal ; toute exception ou dépassement = échec. */
export async function runProbe(
  name: string,
  fn: (signal: AbortSignal) => Promise<boolean>,
  opts: { now?: () => number; timeoutMs?: number } = {},
): Promise<ProbeSummary> {
  const now = opts.now ?? (() => Date.now())
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? PROBE_TIMEOUT_MS)
  const start = now()
  let ok = false
  try {
    ok = await fn(controller.signal)
  } catch {
    ok = false
  } finally {
    clearTimeout(timer)
  }
  recordProbe(name, { at: start, ok: ok && !controller.signal.aborted, latencyMs: now() - start })
  return summarizeProbe(name)
}
