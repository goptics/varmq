import { JobCell, parseStoredJob } from "./job/job.ts"
import { JobParseError } from "./errors.ts"
import type { Cursor } from "./storage/log.ts"
import type { IPersistentQueue, PendingItem } from "./storage/interfaces.ts"
import type { Strategy } from "./types.ts"
import { asError } from "./utils/error.ts"
import { canPause, isQueuePaused } from "./queue-pause.ts"
import { PurgeState, maxBatch, purgeStateFor } from "./dispatch-batch.ts"
import type { MemQueueInspector } from "./inspection/memory.ts"

/** What the dispatcher pulls jobs from: every bound queue and topic subscription is wrapped in one. */
export interface Source {
  /** How many jobs the source can hand out right now (a hint for async storages). */
  readonly len: number
  /** The exact waiting count, reading the storage when its hint may be stale. */
  exactLen(): Promise<number>
  /** The next ready job, or null when nothing is waiting. */
  next(): JobCell | null
  nextAsync(): Promise<JobCell | null>
  /**
   * Most jobs the scheduler may hand one slot per dispatch. Acknowledging
   * storage returns 1 so a slot never prefetches messages other consumers
   * could take; priority storage returns 1 so a late high-priority add is not
   * stuck behind a batch. Omitted means no batching.
   */
  readonly maxBatch?: number
  /** Purge counter batches from this source are stamped with; null or absent when it never batches. */
  readonly purgeState?: PurgeState | null
  /** The pause of the queue behind the source; null when it cannot pause. */
  readonly hold?: object | null
}

// storage -> inspector of the first handle that push()ed into it. Per storage, not per
// source: any handle bound to the storage may dequeue a bare payload.
// ponytail: one counter per storage; a second pushing handle's runs count on the first one's
// inspector (totals stay right). Per-payload owner needs a wrapper object per push.
const rawStores = new WeakMap<object, MemQueueInspector | null>()

/** Marks a storage as holding bare push() payloads. @internal */
export function acceptRaw(storage: object, counter: MemQueueInspector | null): void {
  if (!rawStores.has(storage)) rawStores.set(storage, counter)
}

/** Reads any in-memory storage. */
export class QueueSource implements Source {
  private _storage: { len(): number; dequeue(): unknown }
  private reportError: (error: Error) => void
  private rawOk = false
  private counter: MemQueueInspector | null = null

  readonly maxBatch: number
  readonly purgeState: PurgeState | null
  readonly hold: object | null

  constructor(storage: { len(): number; dequeue(): unknown }, reportError: (error: Error) => void, batch: number = maxBatch) {
    this._storage = storage
    this.reportError = reportError
    this.maxBatch = batch
    this.purgeState = batch > 1 ? purgeStateFor(storage) : null
    this.hold = canPause(storage) ? storage : null
  }

  /** The storage this source reads: how inspection matches it to a queue id. @internal */
  get storage(): object {
    return this._storage
  }

  get len(): number {
    // a paused queue's jobs are not the worker's pending
    if (isQueuePaused(this._storage)) return 0
    try {
      return this._storage.len()
    } catch (error) {
      // a throwing custom len must not break dispatch, waits or inspection
      this.reportError(asError(error))
      return 0
    }
  }

  exactLen(): Promise<number> {
    return Promise.resolve(this.len)
  }

  next(): JobCell | null {
    if (isQueuePaused(this._storage)) return null
    let item: unknown
    try {
      item = this._storage.dequeue()
    } catch (error) {
      // report a throwing dequeue; never throw out of add() or a lifecycle call
      this.reportError(asError(error))
      return null
    }
    if (item === null || item === undefined) return null
    if (item instanceof JobCell) return item
    if (this.rawOk || this.loadRaw()) {
      // a push()ed payload: its cell is made at dispatch, so a queued payload holds no job object
      const cell = new JobCell(item, "")
      cell.countedBy(this.counter)
      cell.markQueued()
      return cell
    }
    this.reportError(new Error("failed to cast job: storage returned something that is not a job"))
    return null
  }

  private loadRaw(): boolean {
    if (!rawStores.has(this._storage)) return false
    this.rawOk = true
    this.counter = rawStores.get(this._storage) ?? null
    return true
  }

  nextAsync(): Promise<JobCell | null> {
    return Promise.resolve(this.next())
  }
}

/** Reads one subscription's cursor on a topic log; creates a job per payload for its worker. */
export class TopicSource<T> implements Source {
  private cursor: Cursor<T>
  private createJob: (data: T) => JobCell
  readonly maxBatch = maxBatch
  readonly purgeState = new PurgeState()
  readonly hold = null

  constructor(cursor: Cursor<T>, createJob: (data: T) => JobCell) {
    this.cursor = cursor
    this.createJob = createJob
  }

  get len(): number {
    return this.cursor.len
  }

  exactLen(): Promise<number> {
    return Promise.resolve(this.len)
  }

  next(): JobCell | null {
    const data = this.cursor.dequeue()
    if (data === null) return null
    return this.createJob(data)
  }

  nextAsync(): Promise<JobCell | null> {
    return Promise.resolve(this.next())
  }
}

/** Resync period in ms for a dry persistent source, to find items no local add announced. */
export const persistentResyncMs = 100

const neverDry = Number.MAX_SAFE_INTEGER

// cap on malformed payloads one pop skips, so a poison queue cannot spin
const malformedPerPop = 64

/**
 * Reads acknowledgeable storage: each job carries its storage and ack id, and
 * closing the job settles it. The length is a ready hint, not a gate: a
 * source never seen empty stays ready, an add or wake-up pokes it, an empty
 * pop marks it dry, and a dry source resyncs periodically. Pokes are read
 * before each storage call, so an add during a read still leaves it ready.
 */
export class AckSource implements Source {
  private _storage: IPersistentQueue
  private reportError: (error: Error) => void
  private wake: () => void
  private cachedLen = 0
  private pokes = 0
  private dryAt = 0 // start dry: the bind-time refresh wakes us if storage held items
  private resyncing = false
  private stopped = false
  private timer: ReturnType<typeof setTimeout> | null = null
  // a popped message stays unacked until its job is done; a batch would hide messages from other consumers
  readonly maxBatch = 1

  constructor(storage: IPersistentQueue, reportError: (error: Error) => void, wake: () => void = () => {}) {
    this._storage = storage
    this.reportError = reportError
    this.wake = wake
  }

  /** The storage this source reads: how inspection matches it to a queue id. @internal */
  get storage(): object {
    return this._storage
  }

  get len(): number {
    if (isQueuePaused(this._storage)) return 0
    if (this.dryAt === this.pokes) return this.cachedLen
    return Math.max(1, this.cachedLen)
  }

  /** Reads the storage's exact length; a failed read is reported and falls back to the hint. */
  async exactLen(): Promise<number> {
    if (isQueuePaused(this._storage)) return 0
    try {
      return Math.max(0, await this._storage.len())
    } catch (error) {
      this.reportError(asError(error))
      return this.len
    }
  }

  /** Re-reads the storage length; wakes the worker when work exists. */
  async refreshLen(): Promise<void> {
    const pokes = this.pokes
    let stored: number
    try {
      stored = Math.max(0, await this._storage.len())
    } catch (error) {
      this.reportError(asError(error))
      this.armResync()
      return
    }

    this.cachedLen = stored
    if (stored > 0) {
      this.dryAt = neverDry
      this.wake()
      return
    }
    if (this.pokes === pokes) this.dryAt = pokes
    this.armResync()
  }

  bump(): void {
    this.pokes++
    this.cachedLen++
  }

  reset(): void {
    this.cachedLen = 0
    this.dryAt = this.pokes
    this.armResync()
  }

  async nextAsync(): Promise<JobCell | null> {
    // paused: no storage call, keep the hint for the resume
    if (isQueuePaused(this._storage)) return null
    const pokes = this.pokes

    for (let skipped = 0; skipped < malformedPerPop; skipped++) {
      let item: PendingItem | null
      try {
        item = await this._storage.dequeue()
      } catch (error) {
        // stop asking until a poke or the resync retries
        this.reportError(asError(error))
        this.cachedLen = 0
        this.dryAt = this.pokes
        this.armResync()
        return null
      }

      if (item === null) {
        this.cachedLen = 0
        this.dryAt = pokes
        this.armResync()
        return null
      }
      // the hint counts confirmed adds; at zero the source stops asking until
      // a poke or resync, and a poke consumed by this pop is not work left behind
      this.cachedLen = Math.max(0, this.cachedLen - 1)
      if (this.cachedLen === 0) {
        this.dryAt = this.pokes
        this.armResync()
      } else {
        this.dryAt = neverDry
      }

      let cell: JobCell
      try {
        cell = parseStoredJob(item.payload)
      } catch (error) {
        // left unacked for the adapter's retry or visibility timeout; keep looking so a poison payload does not block the rest
        this.reportError(new JobParseError(error))
        continue
      }

      if (cell.isClosed) return cell // the dispatcher skips it; never ack a job the user closed

      cell.setAck(this._storage, item.ackId)
      return cell
    }

    // wall of malformed payloads: yield and let the resync retry
    this.cachedLen = 0
    this.dryAt = pokes
    this.armResync()
    return null
  }

  next(): JobCell | null {
    return null
  }

  /** True when the storage pops many items per call: a lone such source is served by credit dispatch. */
  get supportsBatch(): boolean {
    return typeof this._storage.dequeueBatchWithAckIds === "function"
  }

  /**
   * One storage call that pops up to `want` items for credit dispatch.
   * Unparseable items are reported and left pending; closed jobs are skipped.
   * Every returned job must run: they are unacknowledged in storage.
   */
  async nextBatchAsync(want: number): Promise<JobCell[]> {
    if (isQueuePaused(this._storage)) return []
    const pokes = this.pokes // read before the call so a poke in flight keeps the hint ready
    let items: PendingItem[]
    let remaining: number
    try {
      const popped = await this._storage.dequeueBatchWithAckIds!(want)
      items = popped.items.slice(0, want)
      if (popped.items.length > want) {
        // extras are neither run nor acked; the adapter's retry or visibility timeout decides
        this.reportError(
          new Error(
            `dequeueBatchWithAckIds returned ${popped.items.length} items, asked for ${want}: the extra items are left unacknowledged`,
          ),
        )
      }
      remaining = items.length === 0 ? 0 : Math.max(0, popped.remaining)
    } catch (error) {
      this.reportError(asError(error))
      this.cachedLen = 0
      this.dryAt = this.pokes
      this.armResync()
      return []
    }

    this.cachedLen = remaining
    if (items.length < want || remaining === 0) {
      // a short pop ran the storage dry
      this.dryAt = pokes
      this.armResync()
    } else {
      this.dryAt = neverDry
    }

    const cells: JobCell[] = []
    for (const item of items) {
      let cell: JobCell
      try {
        cell = parseStoredJob(item.payload)
      } catch (error) {
        // left unacked for the adapter's retry or visibility timeout
        this.reportError(new JobParseError(error))
        continue
      }
      if (cell.isClosed) continue // never touch a job the user closed
      cell.setAck(this._storage, item.ackId)
      cells.push(cell)
    }
    return cells
  }

  /** Marks the source dry after pops that yielded no runnable job, so poison storage cannot spin. */
  markDry(): void {
    this.cachedLen = 0
    this.dryAt = this.pokes
    this.armResync()
  }

  /** Ends the resync for good; a stopped source never polls or reports again. Called on facade close. */
  stop(): void {
    this.stopped = true
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.resyncing = false
  }

  private armResync(): void {
    if (this.stopped || this.resyncing) return
    this.resyncing = true
    this.timer = setTimeout(() => {
      this.resyncing = false
      this.timer = null
      void this.resync()
    }, persistentResyncMs)
    ;(this.timer as { unref?: () => void }).unref?.()
  }

  private async resync(): Promise<void> {
    const pokes = this.pokes
    let stored: number
    try {
      stored = Math.max(0, await this._storage.len())
    } catch (error) {
      this.reportError(asError(error))
      this.armResync()
      return
    }
    if (this.stopped) return // closed during the read

    if (stored > 0 && isQueuePaused(this._storage)) {
      // items wait behind a pause; keep polling so a resume without a PauseNotifier is seen
      this.armResync()
      return
    }
    if (stored > 0) {
      this.cachedLen = stored
      this.dryAt = neverDry
      this.wake()
      return
    }

    this.cachedLen = 0
    this.dryAt = pokes
    if (this.pokes !== pokes) {
      // work was announced during the read: look again
      this.wake()
      return
    }
    this.armResync()
  }
}

interface Registered {
  source: Source
  priority: number
}

/** Picks which bound source the next job comes from. Sources sort by priority (lower first, ties keep bind order); the strategy picks among them. */
export class SourceManager {
  private entries: Registered[] = []
  private roundRobinIndex = 0
  private strategy: Strategy

  constructor(strategy: Strategy) {
    this.strategy = strategy
  }

  get count(): number {
    return this.entries.length
  }

  /** Most jobs one slot may take per dispatch: a lone source's own value, else 1. */
  get maxBatch(): number {
    return this.entries.length === 1 ? (this.entries[0]!.source.maxBatch ?? 1) : 1
  }

  get purgeState(): PurgeState | null {
    return this.entries.length === 1 ? (this.entries[0]!.source.purgeState ?? null) : null
  }

  get hold(): object | null {
    return this.entries.length === 1 ? (this.entries[0]!.source.hold ?? null) : null
  }

  /** The lone source when it is batch-acknowledgeable storage (credit dispatch), else null. */
  get creditSource(): AckSource | null {
    if (this.entries.length !== 1) return null
    const source = this.entries[0]!.source
    return source instanceof AckSource && source.supportsBatch ? source : null
  }

  each(fn: (source: Source, priority: number) => void): void {
    for (const entry of this.entries) fn(entry.source, entry.priority)
  }

  get len(): number {
    let total = 0
    for (const entry of this.entries) total += entry.source.len
    return total
  }

  async exactLen(): Promise<number> {
    const lengths = await Promise.all(this.entries.map((entry) => entry.source.exactLen()))
    return lengths.reduce((total, length) => total + length, 0)
  }

  get isSync(): boolean {
    return !this.entries.some((entry) => entry.source instanceof AckSource)
  }

  add(source: Source, priority: number): void {
    let insertAt = this.entries.length
    for (let i = 0; i < this.entries.length; i++) {
      if (priority < this.entries[i]!.priority) {
        insertAt = i
        break
      }
    }
    this.entries.splice(insertAt, 0, { source, priority })
  }

  remove(source: Source): void {
    const index = this.entries.findIndex((entry) => entry.source === source)
    if (index < 0) return
    this.entries.splice(index, 1)
    if (this.roundRobinIndex >= index) this.roundRobinIndex = 0
  }

  next(): JobCell | null {
    // single source: skip the Set and strategy switch
    if (this.entries.length === 1) {
      const only = this.entries[0]!.source
      return only.len > 0 ? only.next() : null
    }
    // len hints can be stale: try every ready source once so one bad hint cannot hide another's job
    const tried = new Set<Source>()
    for (;;) {
      const source = this.pick(tried)
      if (!source) return null
      const job = source.next()
      if (job !== null) return job
      tried.add(source)
    }
  }

  async nextAsync(): Promise<JobCell | null> {
    if (this.entries.length === 1) {
      const only = this.entries[0]!.source
      return only.len > 0 ? only.nextAsync() : null
    }
    const tried = new Set<Source>()
    for (;;) {
      const source = this.pick(tried)
      if (!source) return null
      const job = await source.nextAsync()
      if (job !== null) return job
      tried.add(source)
    }
  }

  private pick(excluded?: Set<Source>): Source | null {
    switch (this.strategy) {
      case "round-robin":
        return this.pickRoundRobin(excluded)
      case "max-len":
        return this.pickMaxLen(excluded)
      case "min-len":
        return this.pickMinLen(excluded)
      default:
        return this.pickPriority(excluded)
    }
  }

  private pickPriority(excluded?: Set<Source>): Source | null {
    for (const entry of this.entries) {
      if (excluded?.has(entry.source)) continue
      if (entry.source.len > 0) return entry.source
    }
    return null
  }

  private pickRoundRobin(excluded?: Set<Source>): Source | null {
    const count = this.entries.length
    for (let i = 0; i < count; i++) {
      const entry = this.entries[this.roundRobinIndex]!
      this.roundRobinIndex = (this.roundRobinIndex + 1) % count
      if (excluded?.has(entry.source)) continue
      if (entry.source.len > 0) return entry.source
    }
    return null
  }

  private pickMaxLen(excluded?: Set<Source>): Source | null {
    let best: Registered | null = null
    for (const entry of this.entries) {
      if (excluded?.has(entry.source)) continue
      if (best === null || entry.source.len > best.source.len) best = entry
    }
    return best && best.source.len > 0 ? best.source : null
  }

  private pickMinLen(excluded?: Set<Source>): Source | null {
    let best: Registered | null = null
    for (const entry of this.entries) {
      if (excluded?.has(entry.source)) continue
      const len = entry.source.len
      if (!(len > 0)) continue
      if (best === null || len < best.source.len) best = entry
    }
    return best?.source ?? null
  }
}
