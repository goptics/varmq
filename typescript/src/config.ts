import type { Strategy } from "./types.ts"
import { cpuCount } from "./utils/cpu-count.ts"

/** Options for creating a worker. */
export interface WorkerOptions {
  /**
   * Upper bound on jobs processed at once. A limit, not a pool size: jobs
   * start while slots are free. Values below 1 mean one per logical CPU.
   * Default: 1 (or DefaultConcurrency's value).
   */
  concurrency?: number
  /** How a worker with several bound sources picks the next one. Default: "priority". */
  strategy?: Strategy
  /** Start processing as soon as the worker is created. Default: true. */
  autoRun?: boolean
  /**
   * Aborting the signal stops the worker. Running jobs finish; queued jobs
   * stay for a restart.
   */
  signal?: AbortSignal
  /**
   * Called for every handler failure and internal error, synchronously at
   * the point of failure.
   */
  errorHandler?: (worker: AnyWorkerLike, error: Error) => void
  /**
   * Generates ids for jobs added without an explicit one. A generated id
   * identifies the job but is never offered for dedup, only a caller-given
   * id is. On shared storage it must be globally unique.
   */
  jobIdGenerator?: () => string
  /**
   * A unique name for the worker, for registries and inspection tools.
   * Optional; unnamed workers stay unregistered.
   */
  name?: string
  /**
   * How long a stopped named worker stays in the worker registry before it
   * is removed, in ms. 0 keeps it forever. A restart before then cancels the
   * removal. Default: 60000. NaN and Infinity mean the default. A value of
   * 2^31 ms or more overflows `setTimeout` and removes the worker at once;
   * use 0 to keep it forever.
   */
  stoppedRetentionMs?: number
}

/** Shape of a worker handle passed to error handlers. */
export interface AnyWorkerLike {
  readonly name: string
  readonly status: string
}

/** Options for binding a queue to a worker. */
export interface QueueOptions {
  /**
   * The queue's rank among the worker's sources under the "priority"
   * strategy: lower number = pulled first, ties keep bind order.
   * Default: the lowest possible rank (bound last).
   */
  priority?: number
  /**
   * Maximum pending jobs the queue holds; add() returns null once it is
   * full. Values below 1 mean unlimited. Requires storage that supports a
   * capacity (the built-in ones do).
   */
  capacity?: number
  /**
   * Keep the records of the last n jobs that ended on an in-memory queue,
   * for the inspection API: only jobs with an id, bounded by maxEndedJobs
   * (200). 0 keeps none. Default: 0.
   */
  endedJobs?: number
}

/** Options for a single job submission. */
export interface JobOptions {
  /**
   * The job's id. In-memory queues refuse an add while a job with the same
   * id waits. On durable queues a given id is the job's watchable identity
   * and the only id offered to the adapter for dedup. Without an id, a
   * durable add returns a detached handle that never learns the outcome.
   */
  jobId?: string
}

/** Options for creating a topic. */
export interface TopicOptions {
  /**
   * Bound on unread payloads for the slowest subscription; publish()
   * returns false once it is reached. Values below 1 mean unlimited.
   */
  capacity?: number
}

/** Options for subscribing a worker to a topic. */
export interface TopicSubscribeOptions {
  /** The subscription's rank among the worker's sources, like QueueOptions.priority. */
  priority?: number
}

const defaultStoppedRetentionMs = 60_000

/** Process-wide defaults for new workers. */
export const defaults: {
  concurrency: number
  strategy: Strategy
  jobIdGenerator: () => string
  errorHandler: ((worker: AnyWorkerLike, error: Error) => void) | null
  signal: AbortSignal | null
  stoppedRetentionMs: number
} = {
  concurrency: 1,
  strategy: "priority",
  jobIdGenerator: () => "",
  errorHandler: null,
  signal: null,
  stoppedRetentionMs: defaultStoppedRetentionMs,
}

/**
 * Sets process-wide defaults for workers created from now on. Passing a
 * field as undefined (or omitting it) keeps the current value.
 */
export function configureDefaults(options: { concurrency?: number; strategy?: Strategy }): void {
  if (options.concurrency !== undefined) defaults.concurrency = safeConcurrency(options.concurrency)
  if (options.strategy !== undefined) defaults.strategy = options.strategy
}

/** Sets the process-wide default job id generator. */
export function setDefaultJobIdGenerator(generator: (() => string) | null): void {
  defaults.jobIdGenerator = generator ?? (() => "")
}

/**
 * Sets the process-wide default error handler for workers created from now
 * on. It runs synchronously for every error, even when the buffered errs()
 * channel is full. Null clears it.
 */
export function setDefaultErrorHandler(handler: ((worker: AnyWorkerLike, error: Error) => void) | null): void {
  defaults.errorHandler = handler
}

/**
 * Sets the process-wide default worker signal: workers
 * created from now on stop when it aborts. Null clears it.
 */
export function setDefaultSignal(signal: AbortSignal | null): void {
  defaults.signal = signal
}

/**
 * Sets the default stopped retention of workers created from now on, in ms. 0 keeps stopped workers registered forever.
 */
export function setDefaultStoppedRetention(ms: number): void {
  defaults.stoppedRetentionMs = safeRetention(ms)
}

/** Normalizes a concurrency value: below 1 means one per logical CPU. */
export function safeConcurrency(concurrency: number | undefined): number {
  // NaN fails every comparison, so it takes the CPU branch; fractions floor so 1.5 runs one job, not two.
  const n = Math.floor(concurrency as number)
  if (concurrency === undefined || !(n >= 1)) return cpuCount()
  return Math.min(n, 2 ** 31 - 1)
}

/** Stopped retention in ms: negative means 0 (keep forever), NaN or infinite means the 60 s default. */
export function safeRetention(ms: number | undefined): number {
  if (ms === undefined || !Number.isFinite(ms)) return defaultStoppedRetentionMs
  return Math.max(0, ms)
}
