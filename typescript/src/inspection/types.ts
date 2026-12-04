import type { JobState } from "../workflow/types.ts"

export type { JobState }

/**
 * Jobs per state right now. completed and failed count the ended records the storage still keeps
 * (retention bounds them); JobTotals counts every job.
 */
export interface JobCounts {
  pending: number
  processing: number
  completed: number
  failed: number
}

/** Jobs since the queue's storage began counting. */
export interface JobTotals {
  submitted: number
  completed: number
  failed: number
}

/** A queue's counts and totals. paused is the durable queue pause; pausedAt (Unix ms, storage clock) is omitted when unknown. */
export interface QueueStats {
  counts: JobCounts
  totals: JobTotals
  paused: boolean
  pausedAt?: number
}

/** One failed attempt of a job. A record keeps the last 10 at most, oldest first. */
export interface JobError {
  attempt: number
  /** Unix ms. */
  at: number
  error: string
}

/**
 * One job as GET /queues/{id}/jobs serves it. Times are Unix ms, omitted when unknown. payload and
 * result are JSON values (payload is null when the job has no JSON form or a kept one was over the
 * cap); resultSize is the JSON byte length of result.
 */
export interface JobRecord {
  id: string
  state: JobState
  payload: unknown
  enqueuedAt?: number
  startedAt?: number
  finishedAt?: number
  attempts: number
  errors?: JobError[]
  result?: unknown
  resultSize?: number
}

/**
 * Optional for storage that keeps its own job counts and records, such as a shared Redis queue.
 * The REST handler lists every bound queue that implements it.
 */
export interface QueueInspector {
  /** The queue's identity, the same on every instance that binds it. */
  queueId(): string
  queueStats(signal?: AbortSignal): Promise<QueueStats>
  /**
   * Up to `limit` jobs in `state`, skipping `offset`. Pending jobs come in
   * hand-out order; completed, failed and cancelled ones newest first.
   */
  jobs(state: JobState, offset: number, limit: number, signal?: AbortSignal): Promise<JobRecord[]>
}

/** Optional for a QueueInspector: one job by id. Rejects with JobNotFoundError. */
export interface JobReader {
  job(id: string, signal?: AbortSignal): Promise<JobRecord>
}

/** One worker in an InstanceRecord; fields match the worker summary of GET /workers. */
export interface InstanceWorker {
  name: string
  status: string
  concurrency: number
  numProcessing: number
  numIdleWorkers: number
  /** Jobs this worker finished in this process; a queue's submitted count lives with the queue. */
  completed: number
  successful: number
  failed: number
  /** Queue ids of the worker's bound queues; in-memory queues are left out. */
  queueIds: string[]
}

/** What one process reports about itself to shared storage. Times are Unix ms. */
export interface InstanceRecord {
  id: string
  host: string
  pid: number
  version: string
  startedAt: number
  /** Filled in by a reader from the storage clock; a writer leaves it out. */
  beatAt?: number
  intervalMs: number
  /** Set by a reader when beatAt is older than 3 x intervalMs. */
  lost?: boolean
  workers: InstanceWorker[]
  /** Ids of the queue objects this process has open; storage fills them in. */
  owners?: string[]
}

/** Optional for shared storage that keeps instance records. */
export interface InstanceRegistry {
  /** Writes r and marks it seen now. */
  reportInstance(r: InstanceRecord, signal?: AbortSignal): Promise<void>
  /** Deletes the record with this instance id. */
  removeInstance(id: string, signal?: AbortSignal): Promise<void>
  /** Every record storage still keeps, with beatAt and lost set from the storage clock. */
  instances(signal?: AbortSignal): Promise<InstanceRecord[]>
}
