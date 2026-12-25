import { existsSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Deferred } from "../src/utils/deferred.ts"
import { JobEndedError } from "../src/errors.ts"
import type { IPersistentPriorityQueue, IPersistentQueue } from "../src/storage/interfaces.ts"
import type {
  CancelAcknowledgeable,
  CancelNotifier,
  JobCanceller,
  JobOutcome,
  OutcomeState,
  OutcomeSubscriber,
  PauseNotifier,
  QueuePauser,
} from "../src/storage/contract-types.ts"

/** The directory holding package.json, found by walking up from this file. */
export function projectRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url))
  for (; !existsSync(path.join(dir, "package.json")); dir = path.dirname(dir)) {
    if (dir === path.dirname(dir)) throw new Error("package.json not found above " + dir)
  }
  return dir
}

/** Flushes every pending microtask: handlers start on microtasks after add(). */
export function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Polls predicate until it holds, or rejects after timeoutMs. */
export async function eventually(
  predicate: () => boolean,
  timeoutMs = 3000,
  stepMs = 5,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (predicate()) return
    if (Date.now() >= deadline) throw new Error(`condition not met within ${timeoutMs}ms`)
    await sleep(stepMs)
  }
}

/**
 * An AbortSignal that aborts with a TimeoutError after ms. Unlike
 * AbortSignal.timeout its timer keeps the event loop alive, so a test that
 * awaits only this signal is not cut off; clear() drops the timer.
 */
export function abortAfter(ms: number): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), ms)
  return { signal: controller.signal, clear: () => clearTimeout(timer) }
}

export { Deferred }

/**
 * An in-memory IPersistentQueue mock: items wait in a list, dequeued items
 * sit in `pending` under their ack id until acknowledged. Optionally
 * deduplicates by id (a never-expiring window, like a strict redisq).
 */
export class MockPersistentQueue implements IPersistentQueue {
  items: Array<{ payload: string; id: string }> = []
  pending = new Map<string, string>()
  /** ackId -> rejection reason, for adapters that settled a job as failed. */
  rejected = new Map<string, string>()
  seenIds = new Set<string>()
  dedupById = false
  closed = false
  failAcks = false
  failRejects = false
  #seq = 0

  enqueue(payload: string, id: string): Promise<boolean> {
    if (this.closed) return Promise.resolve(false)
    if (this.dedupById && id !== "" && this.seenIds.has(id)) return Promise.resolve(false)
    if (this.dedupById && id !== "") this.seenIds.add(id)
    this.items.push({ payload, id })
    return Promise.resolve(true)
  }

  dequeue(): Promise<{ payload: string; ackId: string } | null> {
    const item = this.items.shift()
    if (!item) return Promise.resolve(null)
    const ackId = `ack-${this.#seq++}`
    this.pending.set(ackId, item.payload)
    return Promise.resolve({ payload: item.payload, ackId })
  }

  acknowledge(ackId: string): Promise<boolean> {
    if (this.failAcks) return Promise.resolve(false)
    this.pending.delete(ackId) // unknown or settled: success, no effect
    return Promise.resolve(true)
  }

  reject(ackId: string, reason: string): Promise<boolean> {
    if (this.failRejects) return Promise.resolve(false)
    if (!this.pending.has(ackId)) return Promise.resolve(true) // unknown or settled
    this.pending.delete(ackId)
    this.rejected.set(ackId, reason)
    return Promise.resolve(true)
  }

  /** Models an adapter's visibility timeout: the pending payload returns to the front. */
  redeliver(ackId: string): boolean {
    const payload = this.pending.get(ackId)
    if (payload === undefined) return false
    this.pending.delete(ackId)
    this.items.unshift({ payload, id: "" })
    return true
  }

  len(): Promise<number> {
    return Promise.resolve(this.items.length + this.pending.size)
  }

  purge(): Promise<void> {
    this.items = []
    this.pending.clear()
    this.rejected.clear()
    return Promise.resolve()
  }

  close(): Promise<void> {
    this.closed = true
    return Promise.resolve()
  }
}

export class MockDistributedQueue extends MockPersistentQueue implements IPersistentQueue {
  #listeners: Array<(action: string) => void> = []

  subscribe(listener: (action: string) => void): void {
    this.#listeners.push(listener)
  }

  override enqueue(payload: string, id: string): Promise<boolean> {
    const ok = super.enqueue(payload, id)
    void ok.then((accepted) => {
      if (accepted) for (const listener of this.#listeners) listener("enqueued")
    })
    return ok
  }
}

/** Fails the first n acknowledge calls, then succeeds (ack retry paths). */
export class FlakyAckQueue extends MockPersistentQueue {
  #failuresLeft: number

  constructor(failures: number) {
    super()
    this.#failuresLeft = failures
  }

  override acknowledge(ackId: string): Promise<boolean> {
    if (this.#failuresLeft > 0) {
      this.#failuresLeft--
      return Promise.resolve(false)
    }
    return super.acknowledge(ackId)
  }
}

/**
 * A persistent fake with result acknowledgement support: acknowledgeResult
 * settles the pending item and keeps its result JSON, unless refused.
 */
export class ResultPersistentQueue extends MockPersistentQueue {
  /** ackId -> the result JSON the worker settled it with. */
  results = new Map<string, string>()
  failResultAcks = false

  acknowledgeResult(ackId: string, resultJson: string): Promise<boolean> {
    if (this.failResultAcks) return Promise.resolve(false)
    if (!this.pending.has(ackId)) return Promise.resolve(true) // unknown or settled
    this.pending.delete(ackId)
    this.results.set(ackId, resultJson)
    return Promise.resolve(true)
  }
}

export type MockPriority = IPersistentPriorityQueue

/** Priority variant of the mock: keeps a heap ordered by priority. */
export class MockPersistentPriorityQueue extends MockPersistentQueue implements IPersistentPriorityQueue {
  #priorityItems: Array<{ payload: string; id: string; priority: number; seq: number }> = []
  #seq = 0

  override enqueue(): Promise<boolean> {
    throw new Error("use enqueueWithPriority on the priority mock")
  }

  enqueueWithPriority(payload: string, priority: number, id: string): Promise<boolean> {
    if (this.closed) return Promise.resolve(false)
    this.#priorityItems.push({ payload, id, priority, seq: this.#seq++ })
    this.#priorityItems.sort((a, b) => a.priority - b.priority || a.seq - b.seq)
    return Promise.resolve(true)
  }

  override dequeue(): Promise<{ payload: string; ackId: string } | null> {
    const item = this.#priorityItems.shift()
    if (!item) return Promise.resolve(null)
    const ackId = `ack-${this.#seq++}`
    this.pending.set(ackId, item.payload)
    return Promise.resolve({ payload: item.payload, ackId })
  }

  override redeliver(ackId: string): boolean {
    const payload = this.pending.get(ackId)
    if (payload === undefined) return false
    this.pending.delete(ackId)
    this.#priorityItems.push({ payload, id: "", priority: 0, seq: this.#seq++ })
    this.#priorityItems.sort((a, b) => a.priority - b.priority || a.seq - b.seq)
    return true
  }

  override len(): Promise<number> {
    return Promise.resolve(this.#priorityItems.length + this.pending.size)
  }

  override purge(): Promise<void> {
    this.#priorityItems = []
    this.pending.clear()
    this.rejected.clear()
    return Promise.resolve()
  }
}

interface Watch {
  active: boolean
  fire: (outcome: JobOutcome) => void
}

function payloadId(payload: string): string {
  try {
    return (JSON.parse(payload) as { id?: string }).id ?? ""
  } catch {
    return ""
  }
}

/**
 * Shared storage in one process, like redisq: FIFO or priority items as JSON,
 * ack ids, notifications, kept outcome records and outcome watches. An
 * enqueue clears the id's ended record (spec 6.13 re-add) unless
 * `clearOnEnqueue` is off. `events` logs the watch protocol so tests can
 * assert its order: `enqueue:<id>`, `subscribe:<id>`, `catchUp:<id>`,
 * `watch:<id>`.
 */
export class SharedStore extends MockPersistentQueue implements IDistributedQueueLike, OutcomeSubscriber {
  events: string[] = []
  outcomes = new Map<string, JobOutcome>()
  clearOnEnqueue = true
  watches = new Map<string, Set<Watch>>()
  #prios = new Map<object, number>()
  #listeners: Array<(action: string) => void> = []
  #jobIds = new Map<string, string>() // ack id -> job id
  #ackSeq = 0

  subscribe(listener: (action: string) => void): void {
    this.#listeners.push(listener)
  }

  override enqueue(payload: string, id: string): Promise<boolean> {
    return this.enqueueWithPriority(payload, 0, id)
  }

  enqueueWithPriority(payload: string, priority: number, id: string): Promise<boolean> {
    if (this.closed) return Promise.resolve(false)
    if (this.dedupById && id !== "" && this.seenIds.has(id)) return Promise.resolve(false)
    if (this.dedupById && id !== "") this.seenIds.add(id)
    const jobId = payloadId(payload)
    this.events.push(`enqueue:${jobId}`)
    this.onEnqueue(jobId)
    const item = { payload, id }
    this.#prios.set(item, priority)
    let at = this.items.length
    while (at > 0 && (this.#prios.get(this.items[at - 1]!) ?? 0) > priority) at--
    this.items.splice(at, 0, item)
    for (const listener of this.#listeners) listener("enqueued")
    return Promise.resolve(true)
  }

  /** Hook for subclasses: the push of a job id, before the item lands. */
  protected onEnqueue(jobId: string): void {
    if (this.clearOnEnqueue) this.outcomes.delete(jobId)
  }

  override dequeue(): Promise<{ payload: string; ackId: string } | null> {
    const item = this.items.shift()
    if (!item) return Promise.resolve(null)
    const ackId = `ack-${this.#ackSeq++}`
    this.pending.set(ackId, item.payload)
    this.#jobIds.set(ackId, payloadId(item.payload))
    return Promise.resolve({ payload: item.payload, ackId })
  }

  /** Settles a pending item with an outcome record and fires the id's watches. Unknown or settled ack id: true, no effect. */
  protected finish(ackId: string, state: OutcomeState, reason: string, result?: unknown): boolean {
    if (!this.pending.delete(ackId)) return true
    const id = this.#jobIds.get(ackId) ?? ""
    this.#jobIds.delete(ackId)
    if (state === "failed") this.rejected.set(ackId, reason)
    if (id === "") return true
    const outcome: JobOutcome = { id, state, ...(reason ? { error: reason } : {}), ...(result !== undefined ? { result } : {}) }
    this.outcomes.set(id, outcome)
    const fired = this.watches.get(id)
    this.watches.delete(id)
    for (const watch of fired ?? []) if (watch.active) watch.fire(outcome)
    return true
  }

  override acknowledge(ackId: string): Promise<boolean> {
    if (this.failAcks) return Promise.resolve(false)
    return Promise.resolve(this.finish(ackId, "completed", ""))
  }

  override reject(ackId: string, reason: string): Promise<boolean> {
    if (this.failRejects) return Promise.resolve(false)
    return Promise.resolve(this.finish(ackId, "failed", reason))
  }

  /** Keeps the decoded result with the record; set to undefined on an instance to hide it. Invalid JSON: false, no change. */
  acknowledgeResult(ackId: string, resultJson: string): Promise<boolean> {
    let result: unknown
    try {
      result = JSON.parse(resultJson)
    } catch {
      return Promise.resolve(false)
    }
    return Promise.resolve(this.finish(ackId, "completed", "", result))
  }

  watchOutcome(id: string, fn: (outcome: JobOutcome) => void): () => void {
    this.events.push(`watch:${id}`)
    const watch = this.#addWatch(id, fn)
    this.#catchUp(id, watch)
    return () => {
      watch.active = false
    }
  }

  subscribeOutcome(id: string, fn: (outcome: JobOutcome) => void): { catchUp: () => void; cancel: () => void } {
    this.events.push(`subscribe:${id}`)
    const watch = this.#addWatch(id, fn)
    return {
      catchUp: () => {
        this.events.push(`catchUp:${id}`)
        this.#catchUp(id, watch)
      },
      cancel: () => {
        watch.active = false
      },
    }
  }

  /** How many live watches storage still holds (a refused add must leave none). */
  get watchCount(): number {
    let count = 0
    for (const set of this.watches.values()) for (const watch of set) if (watch.active) count++
    return count
  }

  #addWatch(id: string, fn: (outcome: JobOutcome) => void): Watch {
    let fired = false
    const watch: Watch = {
      active: true,
      fire: (outcome) => {
        if (fired) return
        fired = true
        fn(outcome)
      },
    }
    let set = this.watches.get(id)
    if (!set) this.watches.set(id, (set = new Set()))
    set.add(watch)
    return watch
  }

  #catchUp(id: string, watch: Watch): void {
    const outcome = this.outcomes.get(id)
    if (outcome && watch.active) watch.fire(outcome)
  }
}

/** The shape SharedStore adds over a plain persistent queue: wake-up notifications. */
export interface IDistributedQueueLike extends IPersistentQueue {
  subscribe(listener: (action: string) => void): void
}

/**
 * SharedStore with cancel by id, as redisq does it: a mark that drops a
 * waiting job at pop, a notice to consumers, a cancelled finish. A re-add
 * clears the id's mark and outcome.
 */
export class CancelStore extends SharedStore implements JobCanceller, CancelNotifier, CancelAcknowledgeable {
  marked = new Set<string>()
  #hooks = new Set<(id: string) => void>()

  cancelJob(id: string): Promise<void> {
    if (this.outcomes.has(id)) return Promise.reject(new JobEndedError())
    this.marked.add(id)
    for (const hook of [...this.#hooks]) hook(id)
    return Promise.resolve()
  }

  onCancel(fn: (id: string) => void): () => void {
    this.#hooks.add(fn)
    return () => {
      this.#hooks.delete(fn)
    }
  }

  protected override onEnqueue(jobId: string): void {
    super.onEnqueue(jobId)
    this.marked.delete(jobId)
  }

  override async dequeue(): Promise<{ payload: string; ackId: string } | null> {
    for (;;) {
      const got = await super.dequeue()
      if (!got) return null
      const id = payloadId(got.payload)
      if (!this.marked.delete(id)) return got
      this.finish(got.ackId, "cancelled", "cancelled")
    }
  }

  acknowledgeCancelled(ackId: string, reason: string): Promise<boolean> {
    return Promise.resolve(this.finish(ackId, "cancelled", reason))
  }
}

/** SharedStore with a durable queue pause and change notifications, as redisq does it. */
export class PausableStore extends SharedStore implements QueuePauser, PauseNotifier {
  #paused = false
  #hooks = new Set<(paused: boolean) => void>()
  /** Dequeue calls the storage refused for the pause. */
  refusals = 0
  /** Dequeue calls made, refused or not. */
  dequeues = 0

  /** Pause-change hooks registered right now (bound workers). */
  get hookCount(): number {
    return this.#hooks.size
  }

  pause(): void {
    this.#set(true)
  }

  resume(): void {
    this.#set(false)
  }

  paused(): boolean {
    return this.#paused
  }

  onPauseChange(fn: (paused: boolean) => void): () => void {
    this.#hooks.add(fn)
    return () => {
      this.#hooks.delete(fn)
    }
  }

  #set(paused: boolean): void {
    if (this.#paused === paused) return
    this.#paused = paused
    for (const hook of [...this.#hooks]) hook(paused)
  }

  override dequeue(): Promise<{ payload: string; ackId: string } | null> {
    this.dequeues++
    if (this.#paused) {
      this.refusals++
      return Promise.resolve(null)
    }
    return super.dequeue()
  }
}
