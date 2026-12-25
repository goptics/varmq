import { JobEndedError } from "@goptics/varmq"
import type {
  CancelAcknowledgeable,
  CancelNotifier,
  IDistributedPriorityQueue,
  JobCanceller,
  JobOutcome,
  OutcomeState,
  OutcomeSubscriber,
  PauseNotifier,
  PendingItem,
  QueuePauser,
  ResultAcknowledgeable,
} from "@goptics/varmq"

interface Watch {
  active: boolean
  fire: (outcome: JobOutcome) => void
}

/**
 * In-memory stand-in for shared storage (Redis, SQLite, ...), a reference for the
 * contracts in docs/persistence.md. No batch pops, capacity, queue identity or
 * instance records. A dequeued item sits in `pending` under an ack id until settled.
 * One process, no persistence.
 */
export class FakeStore
  implements
    IDistributedPriorityQueue,
    ResultAcknowledgeable,
    OutcomeSubscriber,
    JobCanceller,
    CancelNotifier,
    CancelAcknowledgeable,
    QueuePauser,
    PauseNotifier
{
  waiting: Array<{ payload: string; priority: number }> = []
  pending = new Map<string, string>() // ackId -> payload
  outcomes = new Map<string, JobOutcome>() // job id -> how it ended
  #seenIds = new Set<string>()
  #listeners: Array<(action: string) => void> = []
  #watches = new Map<string, Set<Watch>>()
  #cancelHooks = new Set<(id: string) => void>()
  #pauseHooks = new Set<(paused: boolean) => void>()
  #marked = new Set<string>()
  #jobIds = new Map<string, string>() // ackId -> job id
  #isPaused = false
  #closed = false
  #seq = 0

  // `id` is the dedup id: empty unless the caller gave the job an id.
  enqueue(payload: string, id: string): Promise<boolean> {
    return this.enqueueWithPriority(payload, 0, id)
  }

  enqueueWithPriority(payload: string, priority: number, id: string): Promise<boolean> {
    if (this.#closed) return Promise.resolve(false)
    if (id !== "") {
      if (this.#seenIds.has(id)) return Promise.resolve(false)
      this.#seenIds.add(id)
    }
    const jobId = (JSON.parse(payload) as { id: string }).id
    this.outcomes.delete(jobId) // a re-add starts a new run
    this.#marked.delete(jobId)
    let at = this.waiting.length
    while (at > 0 && this.waiting[at - 1]!.priority > priority) at--
    this.waiting.splice(at, 0, { payload, priority })
    for (const listener of this.#listeners) listener("enqueued")
    return Promise.resolve(true)
  }

  async dequeue(): Promise<PendingItem | null> {
    while (!this.#isPaused) {
      const item = this.waiting.shift()
      if (!item) return null
      const ackId = `ack-${this.#seq++}`
      const jobId = (JSON.parse(item.payload) as { id: string }).id
      this.pending.set(ackId, item.payload)
      this.#jobIds.set(ackId, jobId)
      // A job cancelled while it waited is settled here and never handed out.
      if (!this.#marked.delete(jobId)) return { payload: item.payload, ackId }
      this.#finish(ackId, "cancelled", "cancelled")
    }
    return null
  }

  acknowledge(ackId: string): Promise<boolean> {
    return Promise.resolve(this.#finish(ackId, "completed", ""))
  }

  // Settles for good; never requeues.
  reject(ackId: string, reason: string): Promise<boolean> {
    return Promise.resolve(this.#finish(ackId, "failed", reason))
  }

  // An honest len counts every item not finished: waiting plus pending.
  len(): Promise<number> {
    return Promise.resolve(this.waiting.length + this.pending.size)
  }

  purge(): Promise<void> {
    this.waiting = []
    this.pending.clear()
    return Promise.resolve()
  }

  close(): Promise<void> {
    this.#closed = true
    return Promise.resolve()
  }

  // The adapter must announce every arrival, its own and other processes'.
  subscribe(listener: (action: string) => void): void {
    this.#listeners.push(listener)
  }

  // The outcome carries the decoded value; invalid JSON changes nothing (spec 6.13).
  acknowledgeResult(ackId: string, resultJson: string): Promise<boolean> {
    let result: unknown
    try {
      result = JSON.parse(resultJson)
    } catch {
      return Promise.resolve(false)
    }
    return Promise.resolve(this.#finish(ackId, "completed", "", result))
  }

  watchOutcome(id: string, fn: (outcome: JobOutcome) => void): () => void {
    const watch = this.#addWatch(id, fn)
    this.#catchUp(id, watch)
    return () => {
      watch.active = false
    }
  }

  // Subscribe before the enqueue, then catchUp after it: no outcome is missed.
  subscribeOutcome(id: string, fn: (outcome: JobOutcome) => void): { catchUp: () => void; cancel: () => void } {
    const watch = this.#addWatch(id, fn)
    return {
      catchUp: () => this.#catchUp(id, watch),
      cancel: () => {
        watch.active = false
      },
    }
  }

  cancelJob(id: string): Promise<void> {
    if (this.outcomes.has(id)) return Promise.reject(new JobEndedError())
    this.#marked.add(id)
    for (const hook of [...this.#cancelHooks]) hook(id)
    return Promise.resolve()
  }

  onCancel(fn: (jobId: string) => void): () => void {
    this.#cancelHooks.add(fn)
    return () => {
      this.#cancelHooks.delete(fn)
    }
  }

  acknowledgeCancelled(ackId: string, reason: string): Promise<boolean> {
    return Promise.resolve(this.#finish(ackId, "cancelled", reason))
  }

  pause(): void {
    this.#setPaused(true)
  }

  resume(): void {
    this.#setPaused(false)
  }

  paused(): boolean {
    return this.#isPaused
  }

  onPauseChange(fn: (paused: boolean) => void): () => void {
    this.#pauseHooks.add(fn)
    return () => {
      this.#pauseHooks.delete(fn)
    }
  }

  #setPaused(paused: boolean): void {
    if (this.#isPaused === paused) return
    this.#isPaused = paused
    for (const hook of [...this.#pauseHooks]) hook(paused)
    if (!paused) for (const listener of this.#listeners) listener("enqueued")
  }

  // An unknown or already-settled ack id is success with no effect (late ack after a requeue).
  #finish(ackId: string, state: OutcomeState, reason: string, result?: unknown): boolean {
    if (!this.pending.delete(ackId)) return true
    const id = this.#jobIds.get(ackId) ?? ""
    this.#jobIds.delete(ackId)
    const outcome: JobOutcome = { id, state, ...(reason ? { error: reason } : {}), ...(result !== undefined ? { result } : {}) }
    this.outcomes.set(id, outcome)
    const fired = this.#watches.get(id)
    this.#watches.delete(id)
    for (const watch of fired ?? []) watch.fire(outcome)
    return true
  }

  #addWatch(id: string, fn: (outcome: JobOutcome) => void): Watch {
    let fired = false
    const watch: Watch = {
      active: true,
      fire: (outcome) => {
        if (fired || !watch.active) return
        fired = true
        fn(outcome)
      },
    }
    let set = this.#watches.get(id)
    if (!set) this.#watches.set(id, (set = new Set()))
    set.add(watch)
    return watch
  }

  #catchUp(id: string, watch: Watch): void {
    const outcome = this.outcomes.get(id)
    if (outcome) watch.fire(outcome)
  }
}
