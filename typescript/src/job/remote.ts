import { Deferred } from "../utils/deferred.ts"
import { withSignal, type WaitOptions } from "../wait.ts"
import {
  CancelUnsupportedError,
  DetachedError,
  JobAlreadyClosedError,
  JobCancelledError,
  JobEndedError,
  NoResultError,
  RemoteError,
} from "../errors.ts"
import type { JobStatus } from "../types.ts"
import type { ErrJob, Job, ResultJob } from "./handles.ts"
import type {
  JobCanceller,
  JobOutcome,
  OutcomeSubscriber,
  OutcomeWatcher,
} from "../storage/contract-types.ts"

export const detached = new DetachedError()

/**
 * The handle of a job on shared storage; it learns the outcome from the storage's
 * OutcomeWatcher. A job without an id, or storage that reports no outcomes, ends the
 * handle at once (the job still runs). `close()` detaches, it does not cancel the job.
 *
 * Not thenable: a thenable handle would be adopted by `await add(...)`.
 */
export class RemoteJob<T = unknown> implements Job<T>, ErrJob<T> {
  readonly id: string
  readonly data: T
  private readonly storage: unknown
  private ended = false
  // Created lazily: an eager abort() builds a DOMException with a stack per add.
  private released: Deferred<void> | null = null
  private context: AbortController | null = null
  private outcome: JobOutcome | null = null
  private endError: Error | null = null
  private stopWatch: (() => void) | null = null
  private onEnd: ((job: RemoteJob<T>) => void) | null
  private listeners: Array<() => void> = []

  constructor(id: string, data: T, storage: unknown, onEnd?: (job: RemoteJob<T>) => void) {
    this.id = id
    this.data = data
    this.storage = storage
    this.onEnd = onEnd ?? null
  }

  /** Watches the id on the storage; detached at once when the storage cannot report outcomes or the id is empty. */
  watch(): void {
    const watcher = this.storage as Partial<OutcomeWatcher> | null
    if (this.id === "" || !watcher || typeof watcher.watchOutcome !== "function") {
      this.end(null, detached)
      return
    }
    this.keep(watcher.watchOutcome(this.id, (outcome) => this.end(outcome, null)))
  }

  /**
   * Subscribes to every outcome of the id before the enqueue. Returns the catch-up to
   * run after it, or null when the storage has no OutcomeSubscriber.
   */
  subscribe(): (() => void) | null {
    const subscriber = this.storage as Partial<OutcomeSubscriber> | null
    if (this.id === "" || !subscriber || typeof subscriber.subscribeOutcome !== "function") return null
    const { catchUp, cancel } = subscriber.subscribeOutcome(this.id, (outcome) => this.end(outcome, null))
    this.keep(cancel)
    return catchUp
  }

  /** "Queued" until the handle ends, then "Closed". */
  get status(): JobStatus {
    return this.ended ? "Closed" : "Queued"
  }

  get isClosed(): boolean {
    return this.ended
  }

  private releasedPromise(): Promise<void> {
    if (this.ended) return Promise.resolve()
    return (this.released ??= new Deferred<void>()).promise
  }

  get signal(): AbortSignal {
    if (!this.context) {
      this.context = new AbortController()
      if (this.ended) this.context.abort()
    }
    return this.context.signal
  }

  /** Resolves when the handle ends; a detached handle resolves at once. */
  wait(options?: WaitOptions): Promise<void> {
    return withSignal(this.releasedPromise(), options)
  }

  /**
   * Detaches the handle: it stops waiting and reports the detached outcome. The job
   * still runs. Returns true when this call ended the handle.
   */
  close(): boolean {
    if (this.ended) return false
    this.stopWatch?.()
    this.end(null, detached)
    return true
  }

  /**
   * Asks the storage to cancel the job, whichever process holds it. Rejects with
   * JobAlreadyClosedError once it ended, CancelUnsupportedError for a job without an id
   * or storage that cannot cancel. A handle that saw the outcome answers already-closed
   * itself: the id may name a newer job (a re-add). A detached handle still asks.
   */
  async cancel(): Promise<void> {
    const canceller = this.storage as Partial<JobCanceller> | null
    if (this.id === "" || !canceller || typeof canceller.cancelJob !== "function") {
      throw new CancelUnsupportedError()
    }
    if (this.ended && this.endError === null) throw new JobAlreadyClosedError()
    try {
      await canceller.cancelJob(this.id)
    } catch (error) {
      if (error instanceof JobEndedError) throw new JobAlreadyClosedError()
      throw error
    }
  }

  /** Resolves once the handle ends: null for a completed job, the error for a failed, cancelled or detached one. */
  async err(): Promise<Error | null> {
    await this.releasedPromise()
    return this.outcomeError()
  }

  /** The decoded result; rejects with the end error, or NoResultError when the job left none. */
  async result(): Promise<unknown> {
    await this.releasedPromise()
    const { error, hasResult, value } = this.snapshot()
    if (error) throw error
    if (!hasResult) throw new NoResultError()
    return value
  }

  /** @internal Calls fn once when the handle ends; at once if it already has. */
  onEnded(fn: () => void): void {
    if (this.ended) fn()
    else this.listeners.push(fn)
  }

  /**
   * @internal The ended handle's outcome, read synchronously: end error, whether the
   * job left a result, and its decoded value.
   */
  snapshot(): { error: Error | null; hasResult: boolean; value: unknown } {
    const error = this.outcomeError()
    if (error) return { error, hasResult: false, value: undefined }
    const json = this.outcome?.result
    if (json === undefined || json === "") return { error: null, hasResult: false, value: undefined }
    try {
      return { error: null, hasResult: true, value: JSON.parse(json) }
    } catch (parseError) {
      return { error: parseError as Error, hasResult: false, value: undefined }
    }
  }

  private outcomeError(): Error | null {
    if (this.endError) return this.endError
    switch (this.outcome?.state) {
      case "failed":
        return new RemoteError(this.outcome.error ?? "")
      case "cancelled":
        return new JobCancelledError()
      default:
        return null
    }
  }

  private keep(stop: () => void): void {
    if (this.ended) stop() // the outcome came before the watch call returned
    else this.stopWatch = stop
  }

  private end(outcome: JobOutcome | null, error: Error | null): void {
    if (this.ended) return
    this.ended = true
    this.outcome = outcome
    this.endError = error
    this.stopWatch = null
    this.context?.abort()
    this.released?.resolve()
    const onEnd = this.onEnd
    this.onEnd = null
    onEnd?.(this)
    for (const listener of this.listeners.splice(0)) listener()
  }
}

/** RemoteJob serves err workers too. */
export { RemoteJob as RemoteErrJob }

/** A result worker's remote handle: result() decodes the worker's R. */
export class RemoteResultJob<T = unknown, R = unknown> extends RemoteJob<T> implements ResultJob<T, R> {
  override result(): Promise<R> {
    return super.result() as Promise<R>
  }
}

/**
 * The handle of a plain worker's job `id` on `storage`, from any process. A job that
 * ended earlier is found while the storage keeps its record. close() it to stop
 * waiting on a job that may never end.
 */
export function openJob(storage: OutcomeWatcher, id: string): Job<unknown> & { close(): boolean } {
  const job = new RemoteJob<unknown>(id, undefined, storage)
  job.watch()
  return job
}

/** openJob for an ErrWorker's job: it has err(). */
export function openErrJob(storage: OutcomeWatcher, id: string): ErrJob<unknown> & { close(): boolean } {
  const job = new RemoteJob<unknown>(id, undefined, storage)
  job.watch()
  return job
}

/** openJob for a ResultWorker's job: result() decodes its R. */
export function openResultJob<R = unknown>(
  storage: OutcomeWatcher,
  id: string,
): ResultJob<unknown, R> & { close(): boolean } {
  const job = new RemoteResultJob<unknown, R>(id, undefined, storage)
  job.watch()
  return job
}
