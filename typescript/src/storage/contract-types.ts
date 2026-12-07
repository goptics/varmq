import type { JobStatus } from "../types.ts"

/**
 * The JSON envelope a persistent adapter stores for a job. A reader may
 * ignore fields it does not know; `enqueued_at` is the process clock time
 * (ms) the worker wrote the job, and is not used for ordering.
 */
export interface StoredJobEnvelope {
  id: string
  status: JobStatus
  data: unknown
  enqueued_at: number
  /** Workflow id, on a workflow task's job only. */
  wf?: string
  /** Task name within `wf`. */
  task?: string
  /** The task's undo job. */
  undo?: boolean
}

/**
 * Optional capability of acknowledgeable storage: settle a pending item as
 * completed and keep the worker's result JSON. Storage without it settles
 * with plain acknowledge, and a refused result falls back to acknowledge.
 * An unknown or settled ack id resolves true, as acknowledge.
 */
export interface ResultAcknowledgeable {
  acknowledgeResult(ackId: string, resultJson: string): Promise<boolean>
}

/** How a job ended on shared storage. */
export type OutcomeState = "completed" | "failed" | "cancelled"

/** How a job ended, for a producer that waits on it from any process. */
export interface JobOutcome {
  id: string
  state: OutcomeState
  /** The reason of a failed or cancelled job. */
  error?: string
  /**
   * The decoded JSON value a result worker left (acknowledgeResult), parsed
   * once by the storage. undefined: no result (other jobs, a dropped result).
   * null is a real result (the handler returned null).
   */
  result?: unknown
}

/**
 * Optional capability of shared storage: tell a waiter when a job ends,
 * whichever process ran it. An `enqueue` that stores a caller-given id MUST
 * drop that id's ended record in the same step: the producer catches up on a
 * given id after the push, and a kept record would report the earlier run as
 * the new job's outcome.
 */
export interface OutcomeWatcher {
  /**
   * Calls fn once when the job with this id completes, fails or is
   * cancelled. A job that ended before the call is reported too while its
   * record is kept. After fn the watch ends by itself; the returned cancel
   * stops it early and is a no-op after fn. fn must not block.
   */
  watchOutcome(id: string, fn: (outcome: JobOutcome) => void): () => void
}

/**
 * Optional for an OutcomeWatcher: watchOutcome in two steps. The producer
 * subscribes to a given id before its enqueue and calls catchUp after it, so
 * an outcome that comes before the push returns is not lost on storage that
 * keeps no record of it, and the catch-up never sees the record of the id's
 * earlier run.
 */
export interface OutcomeSubscriber extends OutcomeWatcher {
  /**
   * Returns once fn gets every outcome of id that ends from then on.
   * catchUp reports a job that ended before it while its record is kept;
   * call it at most once. cancel is watchOutcome's.
   */
  subscribeOutcome(id: string, fn: (outcome: JobOutcome) => void): { catchUp: () => void; cancel: () => void }
}

/** Optional capability of shared storage: cancel a job by id from any process. */
export interface JobCanceller {
  /**
   * Marks the job cancelled. A waiting job is dropped when a consumer would
   * pop it; a running one is announced to the queue's consumers
   * (CancelNotifier). Rejects with JobEndedError when its record shows it
   * ended.
   */
  cancelJob(id: string): Promise<void>
}

/**
 * Optional for shared storage: tells this process of cancel requests so a
 * worker running the job can cancel it. Storage SHOULD drop a stale request
 * (the job finished, or its id was re-added) instead of calling fn. Workers find the
 * running job by storage object and id.
 */
export interface CancelNotifier {
  /** Calls fn with the id of each cancel request until the returned stop runs. */
  onCancel(fn: (jobId: string) => void): () => void
}

/**
 * Optional for acknowledgeable storage: finish a job that stopped because
 * it was cancelled. Outcome cancelled, never retried. Storage without it
 * settles such a job with reject. An unknown or settled ack id resolves true,
 * false only for a refusal.
 */
export interface CancelAcknowledgeable {
  acknowledgeCancelled(ackId: string, reason: string): Promise<boolean>
}

/**
 * Optional for any storage: a durable queue pause kept in the storage and
 * seen by every process that reads it. While paused,
 * `dequeue` hands out nothing; adds still land. pause and resume are
 * idempotent. `paused` is a local read, no I/O. A dequeue that finds the
 * flag set must make `paused()` true before it returns, so a stale cache
 * costs one empty pop, never a spin; the storage must itself turn `paused()`
 * false after a resume from any process it serves.
 */
export interface QueuePauser {
  pause(): void | Promise<void>
  resume(): void | Promise<void>
  paused(): boolean
}

/**
 * Optional for a QueuePauser: fn runs on every change of `paused()`, from
 * this process or another, with the value it has then, so a bound worker
 * starts at once on a resume. Without it the worker sees a resume at its
 * next add or wake-up. fn must not block, pause or resume.
 */
export interface PauseNotifier {
  onPauseChange(fn: (paused: boolean) => void): () => void
}
