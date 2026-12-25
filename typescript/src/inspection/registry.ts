import { workflowStores } from "../workflow/store.ts"
import type { WorkflowStore } from "../workflow/store.ts"
import type { QueueInspector } from "./types.ts"

/** One source a worker pulls from (GET /workers/{name} sources[]). */
export interface WorkerSourceInfo {
  /** The /queues id; "" for a topic subscription or storage with none. */
  queueId: string
  /** "queue" or "topic". */
  kind: string
  /** The bind priority; left out when it is the default (the lowest). */
  priority?: number
}

/** What the registry, instance reports and the REST handler read from a worker. */
export interface RegisteredWorker {
  readonly name: string
  readonly status: string
  readonly numConcurrency: number
  readonly numProcessing: number
  /** Jobs waiting in the bound queues (GET /workers num_pending). */
  readonly numPending?: number
  readonly numIdleWorkers: number
  readonly metrics: { readonly completed: number; readonly successful: number; readonly failed: number }
  /** Queue ids of bound QueueInspectors, sorted. Absent on a plain worker. */
  boundQueueIds?(): string[]
  /** boundQueueIds plus the in-memory queue ids: GET /workers queue_ids. */
  listedQueueIds?(): string[]
  /** Drops the worker's in-memory queues from queueRegistry. @internal */
  dropMemQueues?(): void
  /** Lifecycle actions of PATCH /workers/{name}/actions/{action}; an entry without one answers 500. */
  start?(): void
  stop?(): void
  pause?(): void
  resume?(): void
  restart?(): Promise<void>
  tunePool?(concurrency: number): void
  /** Sources in pick-list order and the strategy name (GET /workers/{name}); absent: unknown. */
  boundSources?(): WorkerSourceInfo[]
  strategyName?(): string
}

/** Named workers by name, from start until their stopped retention ends. */
export const workerRegistry = new Map<string, RegisteredWorker>()

// By id, so a queue bound to several workers is listed once. Storage entries are never removed;
// in-memory queues leave with their worker.
export const queueRegistry = new Map<string, QueueInspector>()

/** Lists q under /queues if it is a QueueInspector with an id. */
export function registerQueue(q: unknown): void {
  if (isQueueInspector(q) && q.queueId() !== "") queueRegistry.set(q.queueId(), q)
}

/** Whether storage inspects itself: queueId, queueStats and jobs. */
export function isQueueInspector(q: unknown): q is QueueInspector {
  const s = q as Partial<QueueInspector> | null
  return (
    typeof s === "object" &&
    s !== null &&
    typeof s.queueId === "function" &&
    typeof s.queueStats === "function" &&
    typeof s.jobs === "function"
  )
}

// In-memory workflow stores are held weakly: dropping a store frees it.
// Durable stores live in the scope registry (workflow/store.ts).
const memWorkflows = new Map<number, WeakRef<WorkflowStore>>()
let memSet = new WeakSet<object>()
let memSeq = 0
const forget = new FinalizationRegistry<number>((key) => void memWorkflows.delete(key))

/** Serves m under /workflows. Idempotent per store. */
export function registerMemWorkflowStore(m: WorkflowStore): void {
  if (memSet.has(m)) return
  const key = ++memSeq
  memSet.add(m)
  memWorkflows.set(key, new WeakRef(m))
  forget.register(m, key)
}

/** Every registered durable store plus the in-memory ones still alive. In-memory stores are listed once even when also in the scope registry. */
export function listWorkflowStores(): WorkflowStore[] {
  const out: WorkflowStore[] = workflowStores().filter((s) => !memSet.has(s))
  for (const [key, ref] of memWorkflows) {
    const m = ref.deref()
    if (m) out.push(m)
    else memWorkflows.delete(key)
  }
  return out
}

/** Forgets every in-memory workflow store. Tests only: the registry holds them weakly, so GC is unreliable. @internal */
export function clearMemWorkflowStores(): void {
  memWorkflows.clear()
  memSet = new WeakSet()
}
