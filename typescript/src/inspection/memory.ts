import { JobAlreadyClosedError, JobEndedError, JobNotFoundError } from "../errors.ts"
import { JobCell, endedJSON, jsonByteLength, remoteResultLimit } from "../job/job.ts"
import { isQueuePaused, pauseQueue, resumeQueue } from "../queue-pause.ts"
import type { JobError, JobRecord, JobState, JobReader, QueueInspector, QueueStats } from "./types.ts"

/** Caps endedJobs. */
export const maxEndedJobs = 200

/** What the inspector reads from the queue's storage. */
export interface InspectableStorage {
  len(): number
  values(): unknown[]
}

export interface MemQueueOptions {
  /** The queue id, "memory:<instance id>:<kind>:<n>". */
  id: string
  /** Keep the records of the last n ended jobs with an id; capped at maxEndedJobs, 0 keeps none. */
  endedJobs?: number
  /** Clock in Unix ms; tests inject a fake. */
  now?: () => number
}

// JSON text only, so retention is bounded by the caps.
interface EndedEntry {
  id: string
  state: JobState
  payload: string | null
  result?: string
  attempts: number
  errors?: JobError[]
  finishedAt: number
}

/** Ended states a record can hold. */
export type EndedState = "completed" | "failed" | "cancelled"

const waiting = (s: string): boolean => s === "Created" || s === "Queued"
const waitingItem = (v: unknown): boolean => !(v instanceof JobCell) || waiting(v.status)

/**
 * The QueueInspector of an in-memory queue: storage that keeps no counts of its own. The queue handle
 * counts submitted; the worker counts the rest through the job (JobCell.countedBy). Pending jobs come
 * from the storage; ended ones from a ring of the last `endedJobs` records. Closed or purged jobs never
 * appear as ended executions.
 */
export class MemQueueInspector implements QueueInspector, JobReader {
  readonly id: string
  private readonly _storage: InspectableStorage
  private readonly now: () => number
  private readonly endedN: number
  private _submitted = 0
  private _completed = 0
  private _failed = 0
  private _processing = 0
  // Ring of the last #endedN records; #ended[#endNext] is the oldest once full.
  private readonly ended: EndedEntry[] = []
  private endNext = 0
  // Set once the queue is under /queues (its worker is registered); never cleared.
  private listed = false
  // The newest finishedAt: a clock step back never reorders the ring.
  private lastEnd = 0
  // Live runs by job id (a reused id may have several).
  private readonly running = new Map<string, Set<JobCell<any, any>>>()

  constructor(storage: InspectableStorage, options: MemQueueOptions) {
    this.id = options.id
    this._storage = storage
    this.now = options.now ?? Date.now
    this.endedN = Math.min(Math.max(Math.floor(options.endedJobs ?? 0) || 0, 0), maxEndedJobs)
  }

  queueId(): string {
    return this.id
  }

  /** The storage the queue reads: lets a worker match its sources to queue ids. @internal */
  get storage(): InspectableStorage {
    return this._storage
  }

  /** Jobs the queue accepted. */
  get submitted(): number {
    return this._submitted
  }
  /** Jobs that ran to success: successful only, as redisq counts. */
  get completed(): number {
    return this._completed
  }
  /** Jobs that failed, or were cancelled while running. */
  get failed(): number {
    return this._failed
  }
  /** Jobs handed to a worker slot and not yet ended. */
  get processing(): number {
    return this._processing
  }

  /** Counts a job the queue accepts; -1 takes back a refused one. @internal */
  added(n: number): void {
    this._submitted += n
  }

  /** Moves a job in (+1, handed to a slot) or out (-1, ended or skipped) of processing. @internal */
  taken(n: number): void {
    this._processing += n
  }

  /** Whether the queue is listed and a REST handler exists: only then are runs tracked and ended jobs kept. @internal */
  get tracked(): boolean {
    return this.listed && served
  }

  /** Marks the queue as listed under /queues. @internal */
  markListed(): void {
    this.listed = true
  }

  /** Lists a live run of `cell` by its id, if it has one; returns the untrack. Only while tracked. @internal */
  track(cell: JobCell<any, any>): () => void {
    const id = cell.id
    if (id === "" || !this.tracked) return noop
    let runs = this.running.get(id)
    if (!runs) this.running.set(id, (runs = new Set()))
    runs.add(cell)
    return () => {
      runs.delete(cell)
      if (runs.size === 0 && this.running.get(id) === runs) this.running.delete(id)
    }
  }

  /** Counts `cell` completed and keeps its record; `result` is its JSON, if any. @internal */
  done(cell: JobCell<any, any>, result?: string): void {
    this._completed++
    this.keep(cell, "completed", "", result)
  }

  /** Counts `cell` failed (a cancelled run counts too) and keeps its record. @internal */
  failedRun(cell: JobCell<any, any>, state: "failed" | "cancelled", reason: string): void {
    this._failed++
    this.keep(cell, state, reason, undefined)
  }

  /** Whether a job with `id` is kept when it ends: only with an id, when the queue keeps any, and while tracked. @internal */
  keeps(id: string): boolean {
    return this.endedN > 0 && id !== "" && this.tracked
  }

  /**
   * Records that `cell` ended in `state`. `reason` is its error, "" for none
   * (a cancelled job with none never ran); `result` is its result JSON. A
   * no-op unless the queue keeps `cell`. Payload, result and reason are
   * capped at 64 KiB: over it a payload is null, a result is dropped, a
   * reason is cut. @internal
   */
  keep(cell: JobCell<any, any>, state: EndedState, reason: string, result: string | undefined): void {
    if (!this.keeps(cell.id)) return

    const e: EndedEntry = {
      id: cell.id,
      state,
      payload: endedJSON(cell.data) ?? null,
      attempts: reason !== "" || state !== "cancelled" ? 1 : 0,
      finishedAt: 0,
    }
    if (result !== undefined && jsonByteLength(result) <= remoteResultLimit) e.result = result
    if (reason !== "") e.errors = [{ attempt: 1, at: 0, error: truncateUtf8(reason, remoteResultLimit) }]

    e.finishedAt = Math.max(this.now(), this.lastEnd)
    this.lastEnd = e.finishedAt
    if (e.errors) e.errors[0]!.at = e.finishedAt
    if (this.ended.length < this.endedN) this.ended.push(e)
    else this.ended[this.endNext] = e
    this.endNext = (this.endNext + 1) % this.endedN
  }

  async pause(): Promise<void> {
    await pauseQueue(this._storage)
  }
  async resume(): Promise<void> {
    await resumeQueue(this._storage)
  }
  paused(): boolean {
    return isQueuePaused(this._storage)
  }

  /**
   * The totals, plus pending (in the storage: a job closed or cancelled
   * there counts until a worker drops it, so pending can exceed the pending
   * page) and processing (handed to a slot). counts.completed and
   * counts.failed are the kept records in that state (cancelled ones in
   * neither); totals.completed counts successful jobs only, as redisq's does.
   */
  async queueStats(): Promise<QueueStats> {
    const s: QueueStats = {
      counts: { pending: this._storage.len(), processing: Math.max(0, this._processing), completed: 0, failed: 0 },
      totals: { submitted: this._submitted, completed: this._completed, failed: this._failed },
      paused: this.paused(),
    }
    for (const r of this.ended) {
      if (r.state === "completed") s.counts.completed++
      else if (r.state === "failed") s.counts.failed++
    }
    if (s.paused) {
      const at = (this._storage as { pausedAt?: () => number }).pausedAt?.()
      if (at) s.pausedAt = at
    }
    return s
  }

  /**
   * Pending jobs in hand-out order (a priority queue's values() is sorted
   * so); completed, failed and cancelled ones from the kept records, newest
   * first; processing and waiting none. Only waiting jobs count: a closed
   * one still in the queue is skipped and offset counts past it.
   */
  async jobs(state: JobState, offset: number, limit: number): Promise<JobRecord[]> {
    if (!(offset >= 0) || !(limit >= 1)) return []
    if (state !== "pending") return this.endedPage(state, offset, limit)
    if (offset >= this._storage.len()) return []
    return this.pageWaiting(this._storage.values(), offset, limit)
  }

  /**
   * One job by id: a waiting job (pending), a running one (processing), else
   * its newest kept record. Rejects with JobNotFoundError when none. A
   * running job's payload is null (its handler may be writing its data); a
   * waiting job's is read, and checked again after: a job that started in
   * between is reported running with its payload dropped.
   */
  async job(id: string): Promise<JobRecord> {
    for (const cell of this.find(id)) {
      let s = cell.status
      if (waiting(s)) {
        const r = pendingRecord(cell)
        s = cell.status
        if (waiting(s)) return r
      }
      if (s === "Processing") return { id, state: "processing", payload: null, attempts: 1 }
    }
    const e = this.endedJob(id)
    if (e) return toRecord(e)
    throw new JobNotFoundError()
  }

  /**
   * Cancels each job with `id`, waiting or running. JobNotFoundError when
   * there is none, JobEndedError when each one ended or only a kept record
   * has the id.
   */
  async cancelJob(id: string): Promise<void> {
    const jobs = this.find(id)
    if (jobs.length === 0) {
      if (this.endedJob(id)) throw new JobEndedError()
      throw new JobNotFoundError()
    }
    let err: unknown = new JobEndedError()
    for (const j of jobs) {
      try {
        await j.cancel()
        err = null
      } catch (e) {
        if (err !== null && !(e instanceof JobAlreadyClosedError)) err = e
      }
    }
    if (err !== null) throw err
  }

  /** The queue's jobs with `id`: waiting in the storage (added through this handle), then running. */
  private find(id: string): Array<JobCell<any, any>> {
    if (id === "") return []
    const out: Array<JobCell<any, any>> = []
    const add = (v: unknown): void => {
      if (v instanceof JobCell && v.id === id && v.counter === this && !out.includes(v)) out.push(v)
    }
    for (const v of this._storage.values()) add(v)
    for (const v of this.running.get(id) ?? []) add(v)
    return out
  }

  private endedPage(state: JobState, offset: number, limit: number): JobRecord[] {
    const out: JobRecord[] = []
    const n = this.ended.length
    for (let i = 1; i <= n && out.length < limit; i++) {
      const e = this.ended[(this.endNext - i + n) % n]!
      if (e.state !== state) continue
      if (offset > 0) {
        offset--
        continue
      }
      out.push(toRecord(e))
    }
    return out
  }

  private endedJob(id: string): EndedEntry | undefined {
    const n = this.ended.length
    for (let i = 1; i <= n; i++) {
      const e = this.ended[(this.endNext - i + n) % n]!
      if (e.id === id) return e
    }
    return undefined
  }

  /**
   * The records of `items`' waiting entries after the first `offset`, up to
   * `limit`. A job counts only if it waits both before and after its data is
   * read; one added through another handle on the same storage is left out.
   * Other stored items are listed as they are.
   */
  private pageWaiting(items: unknown[], offset: number, limit: number): JobRecord[] {
    const out: JobRecord[] = []
    for (const v of items) {
      if (out.length === limit) break
      if ((v instanceof JobCell && v.counter !== this) || !waitingItem(v)) continue
      if (offset > 0) {
        offset--
        continue
      }
      const r = pendingRecord(v)
      if (waitingItem(v)) out.push(r)
    }
    return out
  }
}

const noop = (): void => {}

/**
 * The record of a stored item: a varmq job, or anything custom storage
 * holds (its JSON, or null when it has none).
 */
export function pendingRecord(v: unknown): JobRecord {
  let id = ""
  let data = v
  if (v instanceof JobCell) {
    id = v.id
    data = v.data
  }
  return { id, state: "pending", payload: plainJSON(data), attempts: 0 }
}

function plainJSON(v: unknown): unknown {
  try {
    const s = JSON.stringify(v)
    return s === undefined ? null : JSON.parse(s)
  } catch {
    return null
  }
}

/** `s` cut to at most `max` UTF-8 bytes, at a character boundary. */
function truncateUtf8(s: string, max: number): string {
  if (s.length * 3 <= max) return s
  const bytes = new TextEncoder().encode(s)
  if (bytes.length <= max) return s
  let cut = max
  while (cut > 0 && (bytes[cut]! & 0xc0) === 0x80) cut--
  return new TextDecoder().decode(bytes.subarray(0, cut))
}

function toRecord(e: EndedEntry): JobRecord {
  const r: JobRecord = {
    id: e.id,
    state: e.state,
    payload: e.payload === null ? null : JSON.parse(e.payload),
    finishedAt: e.finishedAt,
    attempts: e.attempts,
  }
  if (e.errors) r.errors = e.errors.map((x) => ({ ...x }))
  if (e.result !== undefined) {
    r.result = JSON.parse(e.result)
    r.resultSize = jsonByteLength(e.result)
  }
  return r
}

let served = false

/** Turns on tracking of in-memory runs and ended records. Returns the old value. Jobs already running when it flips stay untracked until they end. @internal */
export function setServed(on: boolean): boolean {
  const old = served
  served = on
  return old
}
