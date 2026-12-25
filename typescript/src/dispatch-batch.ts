import type { JobCell } from "./job/job.ts"
import { isQueuePaused } from "./queue-pause.ts"

/** Caps how many jobs one dispatch hands a slot. */
export const maxBatch = 32

/** Caps the jobs one credit pass pops from batch-acknowledgeable storage. */
export const maxCredit = 64

/** Target spacing between hand-offs in ns; faster slots get larger batches. Matches Go for batch-size parity. */
export const handoffGap = 32_000

/** One slot's share when the backlog is split over `shares` slots: at least 1, at most maxBatch. */
export function batchSize(pending: number, shares: number): number {
  return Math.max(1, Math.min(Math.floor(pending / Math.max(shares, 1)), maxBatch))
}

/**
 * Jobs a batch needs so `alive` slots, each finishing a job every `jobNanos`,
 * return for hand-offs no more often than once per handoffGap. 1 until a
 * batch has been measured.
 */
export function batchBudget(jobNanos: number, alive: number): number {
  if (jobNanos <= 0) return 1
  const need = Math.ceil((Math.max(alive, 1) * handoffGap) / jobNanos)
  return Math.max(1, Math.min(need, maxBatch))
}

/** What a purge calls on a worker that may hold jobs taken from a storage. */
export interface ParkHook {
  /** Closes the jobs this worker parked from `state`'s storage. */
  drop(state: PurgeState): void
}

/**
 * The purge counter of one storage: every batch taken from it
 * is stamped with the counter, and a job from a batch older than it is closed
 * instead of run. The workers that may hold its jobs register a hook, held
 * weakly so binding a queue never keeps a discarded worker alive.
 */
export class PurgeState {
  gen = 0
  private _hooks: Array<WeakRef<ParkHook>> = []

  /** Registers a worker's hook once. */
  register(hook: ParkHook): void {
    for (const ref of this._hooks) if (ref.deref() === hook) return
    this._hooks.push(new WeakRef(hook))
  }

  /** Live registered hooks; dead ones are forgotten. */
  get hooks(): number {
    return this.live().length
  }

  /** Stales every batch taken so far, then closes the parked jobs of every live worker. */
  purge(): void {
    this.gen++
    for (const hook of this.live()) hook.drop(this)
  }

  private live(): ParkHook[] {
    const live: ParkHook[] = []
    this._hooks = this._hooks.filter((ref) => {
      const hook = ref.deref()
      if (hook === undefined) return false
      live.push(hook)
      return true
    })
    return live
  }
}

const states = new WeakMap<object, PurgeState>()

/** The state shared by every worker bound to `storage`, so a purge reaches all their jobs. */
export function purgeStateFor(storage: object): PurgeState {
  let state = states.get(storage)
  if (!state) states.set(storage, (state = new PurgeState()))
  return state
}

/**
 * What a batch records when it is taken. `epoch` is the purge counter at that
 * time. `seq` numbers the batch's first job in dispatch order across slots.
 * `hold` is the queue's pause: the rest of a batch of a paused queue waits.
 */
export interface Stamp {
  state: PurgeState | null
  epoch: number
  seq: number
  hold: object | null
}

/** True once the batch's storage was purged after the batch was taken. */
export function isStale(stamp: Stamp): boolean {
  return stamp.state !== null && stamp.state.gen !== stamp.epoch
}

/** True while the batch's queue is paused. */
export function isHeld(stamp: Stamp): boolean {
  return stamp.hold !== null && isQueuePaused(stamp.hold)
}

/** Closes a job a purge reached: its inspector stops counting it as processing. */
export function closePurged(job: JobCell): void {
  const closed = job.closeInternal()
  // in-memory jobs close synchronously; an ack job never sits in a batch
  if (closed instanceof Promise) closed.catch(() => {})
  job.counter?.taken(-1)
}

interface ParkedBatch {
  jobs: JobCell[]
  from: number // jobs[from..] are still parked
  stamp: Stamp // stamp.seq numbers jobs[from]
}

/**
 * The unstarted rest of batches whose slot stopped or paused. The jobs stay
 * Queued, count as pending, and go out before the sources on resume, in
 * dispatch order across slots. A batch a purge reached is closed instead.
 * Batches are sorted once by the next unpark, not on every park.
 */
export class ParkedStore {
  private batches: ParkedBatch[] = []
  private head = 0 // batches before it are drained
  private n = 0
  private unsorted = false
  private mayHold = false // some parked batch has a queue that can pause

  /** All parked jobs, held ones too. */
  get size(): number {
    return this.n
  }

  park(jobs: JobCell[], stamp: Stamp): void {
    if (jobs.length === 0) return
    if (isStale(stamp)) {
      for (const job of jobs) closePurged(job)
      return
    }
    this.batches.push({ jobs: jobs.slice(), from: 0, stamp: { ...stamp } })
    if (stamp.hold !== null) this.mayHold = true
    this.unsorted = true
    this.n += jobs.length
  }

  /**
   * Moves up to `max` parked jobs out, oldest batch first, with the stamp
   * numbering the first one. Null when only jobs of paused queues remain.
   */
  unpark(max: number): { jobs: JobCell[]; stamp: Stamp } | null {
    if (this.head >= this.batches.length) return null
    if (this.unsorted) {
      const live = this.batches.slice(this.head)
      live.sort((a, b) => a.stamp.seq - b.stamp.seq)
      this.batches = live
      this.head = 0
      this.unsorted = false
    }

    let at = this.head
    if (this.mayHold) {
      while (at < this.batches.length && isHeld(this.batches[at]!.stamp)) at++
      if (at === this.batches.length) return null
    }

    const batch = this.batches[at]!
    const take = Math.min(max, batch.jobs.length - batch.from)
    const jobs = batch.jobs.slice(batch.from, batch.from + take)
    const stamp = { ...batch.stamp }
    batch.from += take
    batch.stamp.seq += take
    this.n -= take

    if (batch.from === batch.jobs.length) {
      if (at === this.head) {
        this.batches[at] = undefined as unknown as ParkedBatch // off the front without shifting: draining stays linear
        this.head++
        if (this.head > 1024 && this.head * 2 > this.batches.length) {
          this.batches = this.batches.slice(this.head)
          this.head = 0
        }
      } else {
        this.batches.splice(at, 1) // behind held batches of a paused queue
      }
    }
    return { jobs, stamp }
  }

  /** Parked jobs whose queue is not paused: what counts as pending. Scans while a batch may be held. */
  unheld(): number {
    if (!this.mayHold) return this.n
    let n = 0
    let anyHold = false
    for (let i = this.head; i < this.batches.length; i++) {
      const b = this.batches[i]!
      if (b.stamp.hold !== null) anyHold = true
      if (!isHeld(b.stamp)) n += b.jobs.length - b.from
    }
    this.mayHold = anyHold
    return n
  }

  /** Closes the parked jobs taken from `state`'s storage; returns how many. */
  dropState(state: PurgeState): number {
    let dropped = 0
    const kept: ParkedBatch[] = []
    for (let i = this.head; i < this.batches.length; i++) {
      const b = this.batches[i]!
      if (b.stamp.state !== state) {
        kept.push(b)
        continue
      }
      for (let j = b.from; j < b.jobs.length; j++) closePurged(b.jobs[j]!)
      dropped += b.jobs.length - b.from
    }
    this.batches = kept
    this.head = 0
    this.n -= dropped
    return dropped
  }
}
