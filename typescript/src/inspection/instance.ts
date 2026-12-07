import { hostname } from "node:os"
import { workerRegistry } from "./registry.ts"
import type { InstanceRecord, InstanceRegistry, InstanceWorker } from "./types.ts"

// Kept equal to package.json (a test checks).
const version = "0.1.0"

let instanceId = hostname()

/**
 * This process's id in every instance record and in the scope of in-memory workflows. Defaults to
 * the hostname. Set it before building storage that reports: reports read it once, at start.
 */
export const getInstanceId = (): string => instanceId
export const setInstanceId = (id: string): void => {
  instanceId = id
}

/** Unix ms when this process loaded varmq. */
export const processStart = Date.now()

const host = hostname()

/** The varmq version of this build. */
export const varmqVersion = (): string => version

/** Builds this process's record from workerRegistry. The reporter fills intervalMs; storage fills owners, beatAt, lost. */
export function instanceRecord(): InstanceRecord {
  const workers: InstanceWorker[] = []
  for (const w of workerRegistry.values()) {
    workers.push({
      name: w.name,
      status: w.status,
      concurrency: w.numConcurrency,
      numProcessing: w.numProcessing,
      numIdleWorkers: w.numIdleWorkers,
      completed: w.metrics.completed,
      successful: w.metrics.successful,
      failed: w.metrics.failed,
      queueIds: w.boundQueueIds?.() ?? [],
    })
  }
  workers.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  return { id: instanceId, host, pid: process.pid, version, startedAt: processStart, intervalMs: 0, workers }
}

/**
 * r as the JSON storage keeps (spec redis-storage.md 8.2): snake_case keys in Go's
 * contract.InstanceRecord order, owners only when non-empty, never beat_at or lost.
 * workers and queue_ids are arrays, never null.
 */
export function encodeInstanceRecord(r: InstanceRecord): string {
  const o: Record<string, unknown> = {
    id: r.id,
    host: r.host,
    pid: r.pid,
    version: r.version,
    started_at: r.startedAt,
    interval_ms: r.intervalMs,
    workers: (r.workers ?? []).map((w) => ({
      name: w.name,
      status: w.status,
      concurrency: w.concurrency,
      num_processing: w.numProcessing,
      num_idle_workers: w.numIdleWorkers,
      completed: w.completed,
      successful: w.successful,
      failed: w.failed,
      queue_ids: w.queueIds ?? [],
    })),
  }
  if (r.owners && r.owners.length > 0) o.owners = r.owners
  return JSON.stringify(o)
}

type JsonObject = Record<string, unknown>
const isObject = (v: unknown): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v)
const str = (v: unknown): string => (typeof v === "string" ? v : "")
// Go decodes into int/int64: absent or null is 0, a non-integer fails the record.
const int = (v: unknown, field: string): number => {
  if (v == null) return 0
  if (typeof v !== "number" || !Number.isInteger(v)) throw new Error(`varmq: instance record: ${field} is not an integer`)
  return v
}
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : [])

/**
 * Parses a stored instance record (snake_case, as encodeInstanceRecord writes). Throws on
 * invalid JSON, a non-object, or an integer field that is not an integer: Go's decode fails
 * there and its Instances() skips the record, so a caller listing records skips it too.
 * Unknown fields are ignored; a missing or null integer reads 0 (absent counters of a 1.1.0
 * writer), a missing or mistyped string "", null arrays []. beat_at and lost are not read:
 * the reader sets them from the storage clock.
 */
export function decodeInstanceRecord(json: string): InstanceRecord {
  const o: unknown = JSON.parse(json)
  if (!isObject(o)) throw new Error("varmq: instance record is not a JSON object")
  const workers: InstanceWorker[] = (Array.isArray(o.workers) ? o.workers : []).filter(isObject).map((w) => ({
    name: str(w.name),
    status: str(w.status),
    concurrency: int(w.concurrency, "concurrency"),
    numProcessing: int(w.num_processing, "num_processing"),
    numIdleWorkers: int(w.num_idle_workers, "num_idle_workers"),
    completed: int(w.completed, "completed"),
    successful: int(w.successful, "successful"),
    failed: int(w.failed, "failed"),
    queueIds: strs(w.queue_ids),
  }))
  const r: InstanceRecord = {
    id: str(o.id),
    host: str(o.host),
    pid: int(o.pid, "pid"),
    version: str(o.version),
    startedAt: int(o.started_at, "started_at"),
    intervalMs: int(o.interval_ms, "interval_ms"),
    workers,
  }
  const owners = strs(o.owners)
  if (owners.length > 0) r.owners = owners
  return r
}

let source: (() => InstanceRecord) | null = instanceRecord

/** Replaces what instanceSnapshot describes; null means no source. Returns the previous one so a test can restore it. */
export function setInstanceSource(f: (() => InstanceRecord) | null): (() => InstanceRecord) | null {
  const old = source
  source = f
  return old
}

/** Describes this process now, or undefined when there is no source. */
export function instanceSnapshot(): InstanceRecord | undefined {
  return source?.()
}

const wakers = new Set<() => void>()

/**
 * Tells running reporters a worker's lifecycle changed: they report at once instead of at the next
 * tick. Changes that land while a report is written go out together in the next one.
 */
export function instanceChanged(): void {
  for (const wake of [...wakers]) wake()
}

function scheduleInterval(fn: () => void, ms: number): () => void {
  const t = setInterval(fn, ms)
  ;(t as { unref?: () => void }).unref?.()
  return () => clearInterval(t)
}

export interface ReportInstancesOptions {
  /** Aborting it ends the reports and removes the record. */
  signal?: AbortSignal
  /** The heartbeat: calls fn every ms, returns the cancel. Default: an unref'd setInterval. Tests inject a manual one. */
  schedule?: (fn: () => void, ms: number) => () => void
}

const removeTimeoutMs = 5000

/**
 * Writes instanceSnapshot to `registry` at start, then every `intervalMs` and at once after each
 * instanceChanged. Resolves after the signal aborts and the record is removed. With no source it
 * resolves at once.
 *
 * The id is read once, at start. Rejects on an interval outside 1s..60s, an empty id, or a failing
 * final remove; failed reports are ignored (observers show the process as lost when they stop).
 */
export async function reportInstances(
  registry: InstanceRegistry,
  intervalMs: number,
  options: ReportInstancesOptions = {},
): Promise<void> {
  if (!(intervalMs >= 1000 && intervalMs <= 60_000)) {
    throw new Error("varmq: instance report interval must be from 1s to 60s")
  }
  const first = instanceSnapshot()
  if (!first) return
  const id = first.id
  if (id === "") throw new Error("varmq: instance reports need a non-empty Instance ID")

  const { signal } = options
  let woken = false
  let wake: (() => void) | null = null
  const poke = (): void => {
    woken = true
    wake?.()
  }
  wakers.add(poke)
  const cancelBeat = (options.schedule ?? scheduleInterval)(poke, intervalMs)
  signal?.addEventListener("abort", poke, { once: true })

  try {
    let r: InstanceRecord | undefined = first
    for (;;) {
      if (r) {
        try {
          await registry.reportInstance({ ...r, id, intervalMs }, signal)
        } catch {
          // no error hook: the next tick retries
        }
      }
      // Changes during the report are in `woken`: one more report, not several.
      if (!woken && !signal?.aborted) await new Promise<void>((resolve) => (wake = resolve))
      wake = null
      if (signal?.aborted) break
      woken = false
      r = instanceSnapshot()
    }
  } finally {
    wakers.delete(poke)
    cancelBeat()
    signal?.removeEventListener("abort", poke)
  }
  await registry.removeInstance(id, AbortSignal.timeout(removeTimeoutMs))
}
