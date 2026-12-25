/**
 * The lifecycle of a worker:
 *
 * ```
 * Initiated --start--> Idle <--dispatch / last job done--> Running
 * Idle --pause--> Paused          Running --pause--> Pausing --last job done--> Paused
 * Paused --resume--> Idle
 * Idle|Running|Pausing|Paused --stop--> Stopping --last job done--> Stopped
 * Stopped --start / restart--> Idle
 * ```
 */
export type WorkerStatus = "Initiated" | "Idle" | "Running" | "Pausing" | "Paused" | "Stopping" | "Stopped"

/** The lifecycle of a single job. */
export type JobStatus = "Created" | "Queued" | "Processing" | "Finished" | "Closed"

/**
 * How a worker with several bound sources picks the one to pull from:
 *
 * - `priority` — the source with the lowest priority number that has pending
 *   jobs; ties keep bind order (the default)
 * - `round-robin` — take turns across sources, skipping empty ones
 * - `max-len` — the longest source
 * - `min-len` — the shortest non-empty source
 */
export type Strategy = "priority" | "round-robin" | "max-len" | "min-len"

/** One entry of an addAll batch. */
export interface Item<T> {
  /** The payload the worker's handler receives. */
  data: T
  /**
   * A dedup id for the item. In-memory queues refuse an item while one with
   * the same id is queued; item ids are prefixed with "g:", so item "a" and
   * an add with jobId "a" do not collide.
   */
  id?: string
  /** Priority, for addAll on a priority queue. Lower number = higher priority. */
  priority?: number
}

/** What a result group's results() iterator hands out per job. */
export interface JobResult<R> {
  /** The member job's id (prefixed with "g:" when the item carried one). */
  jobId: string
  /** The handler's return value; absent when the job failed. */
  data?: R
  /** The handler's error; null on success. */
  error: Error | null
}
