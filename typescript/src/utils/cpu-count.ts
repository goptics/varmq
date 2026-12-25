let cached: number | undefined

/** Logical core count, used when concurrency is below 1. Returns 1 when the runtime exposes none. */
export function cpuCount(): number {
  if (cached !== undefined) return cached

  const g = globalThis as Record<string, unknown>
  const nav = g.navigator as { hardwareConcurrency?: number } | undefined
  if (typeof nav?.hardwareConcurrency === "number" && nav.hardwareConcurrency > 0) {
    cached = nav.hardwareConcurrency
  } else {
    const proc = g.process as { availableParallelism?: () => number } | undefined
    if (typeof proc?.availableParallelism === "function") {
      cached = Math.max(1, proc.availableParallelism())
    } else {
      cached = 1
    }
  }

  return cached
}
