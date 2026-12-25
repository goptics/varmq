import { Countdown } from "../utils/deferred.ts"
import { AsyncChannel } from "../utils/async-channel.ts"
import { withSignal, type WaitOptions } from "../wait.ts"
import type { JobResult, JobStatus } from "../types.ts"
import type { GroupHooks } from "./job.ts"
import type { JobCell } from "./job.ts"
import type { TaskTag } from "../workflow/types.ts"

/** A job that has been enqueued. */
export interface Job<T> {
  /** The job's id; empty unless the caller gave one via jobId. */
  readonly id: string
  /** The payload the worker's handler receives. */
  readonly data: T
  /** Current lifecycle state. */
  readonly status: JobStatus
  readonly isClosed: boolean
  /** Aborted when the job ends or a later task cancels it. Watch it to stop cooperative work. */
  readonly signal: AbortSignal
  /**
   * Marks the job so the worker skips it. Returns true when this call closed it,
   * false when it was already closed. Throws while the job is processing. On
   * acknowledgeable storage it settles asynchronously: await it to see a refused settlement.
   */
  close(): boolean | Promise<boolean>
  /**
   * Stops the job. A job not started never runs and ends with JobCancelledError; a
   * running one has its `signal` aborted. Handles of shared storage cancel by id from
   * any process. Rejects with JobAlreadyClosedError once ended, CancelUnsupportedError
   * when the storage cannot cancel or the job has no id.
   */
  cancel(): Promise<void>
  /**
   * Resolves when the job is closed: processed, purged, or closed by hand. Inside a
   * handler it resolves only after the handler returns, so do not await it there.
   */
  wait(options?: WaitOptions): Promise<void>
}

export class QueuedJob<T> implements Job<T> {
  constructor(protected readonly cell: JobCell<T, any>) {}

  get id(): string {
    return this.cell.id
  }

  get data(): T {
    return this.cell.data
  }

  get status(): JobStatus {
    return this.cell.status
  }

  get isClosed(): boolean {
    return this.cell.isClosed
  }

  get signal(): AbortSignal {
    return this.cell.signal
  }

  close(): boolean | Promise<boolean> {
    return this.cell.close()
  }

  cancel(): Promise<void> {
    return this.cell.cancel()
  }

  /** @internal The workflow task this job runs. */
  taskTag(): TaskTag | undefined {
    return this.cell.taskTag()
  }

  wait(options?: WaitOptions): Promise<void> {
    return withSignal(this.cell.released, options)
  }
}

/** An enqueued job on an error worker. */
export interface ErrJob<T> extends Job<T> {
  /** Resolves with the handler's error, or null on success. */
  err(): Promise<Error | null>
}

export class QueuedErrJob<T> extends QueuedJob<T> implements ErrJob<T> {
  err(): Promise<Error | null> {
    const cell = this.cell
    return new Promise((resolve) => cell.onRelease(() => resolve(cell.error)))
  }
}

/** An enqueued job on a result worker. */
export interface ResultJob<T, R> extends ErrJob<T> {
  /** Resolves with the handler's result; rejects with its error. */
  result(): Promise<R>
}

export class QueuedResultJob<T, R> extends QueuedErrJob<T> implements ResultJob<T, R> {
  result(): Promise<R> {
    const cell = this.cell
    return new Promise((resolve, reject) =>
      cell.onRelease(() => (cell.error ? reject(cell.error) : resolve(cell.result as R))),
    )
  }

  /** `await job` resolves the handler's value. */
  then<TResult1 = R, TResult2 = never>(
    onfulfilled?: ((value: R) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): PromiseLike<TResult1 | TResult2> {
    return this.result().then(onfulfilled, onrejected)
  }
}

interface GroupMembershipOptions {
  /** "void" tracks only completion; "err" collects errors; "result" collects results. */
  kind: "void" | "err" | "result"
  size: number
}

/**
 * Shared state of one addAll batch: a countdown over its members and, for err and
 * result groups, a channel for their output. The last member to close closes the channels.
 */
export class GroupMembership implements GroupHooks {
  readonly countdown: Countdown
  readonly kind: "void" | "err" | "result"
  readonly responses: AsyncChannel<JobResult<unknown>> | null
  readonly errors: AsyncChannel<Error> | null

  constructor({ kind, size }: GroupMembershipOptions) {
    this.kind = kind
    this.countdown = new Countdown(size)
    this.responses = kind === "result" ? new AsyncChannel<JobResult<unknown>>() : null
    this.errors = kind === "err" ? new AsyncChannel<Error>() : null
    if (size <= 0) {
      // No member will ever close the channels.
      this.responses?.close()
      this.errors?.close()
    }
  }

  onClosed(): void {
    if (this.countdown.done()) {
      this.responses?.close()
      this.errors?.close()
    }
  }

  onResult(jobId: string, data: unknown): void {
    this.responses?.push({ jobId, data, error: null })
  }

  onError(jobId: string, error: Error): void {
    this.responses?.push({ jobId, error })
    this.errors?.push(error)
  }
}

/** What addAll returns on a plain worker. */
export interface GroupJobHandle {
  /** Members not closed yet: still queued, running, or waiting to close. */
  readonly numPending: number
  /** Resolves when every member has been closed. */
  wait(options?: WaitOptions): Promise<void>
}

export class GroupJob implements GroupJobHandle {
  constructor(protected readonly membership: GroupMembership) {}

  get numPending(): number {
    return this.membership.countdown.count
  }

  wait(options?: WaitOptions): Promise<void> {
    return withSignal(this.membership.countdown.wait(), options)
  }

  /** `await group` waits for every member. */
  then<TResult1 = void, TResult2 = never>(
    onfulfilled?: ((value: void) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): PromiseLike<TResult1 | TResult2> {
    return this.wait().then(onfulfilled, onrejected)
  }
}

/** What addAll returns on an error worker. */
export interface ErrGroupJobHandle extends GroupJobHandle {
  /** Iterates the errors the members produced; ends when all members close. */
  errs(): AsyncIterable<Error>
  /** Discards unread and later errors; the iteration ends when the group completes. */
  drain(): void
}

export class ErrGroupJob extends GroupJob implements ErrGroupJobHandle {
  errs(): AsyncIterable<Error> {
    return this.membership.errors!
  }

  drain(): void {
    // Drained, not closed: later members still send until the group completes.
    this.membership.errors!.drain()
  }
}

/** What addAll returns on a result worker. */
export interface ResultGroupJobHandle<R> extends GroupJobHandle {
  /** Iterates one JobResult per member; ends when all members close. */
  results(): AsyncIterable<JobResult<R>>
  /** Discards unread and later results; the iteration ends when the group completes. */
  drain(): void
}

export class ResultGroupJob<R> extends GroupJob implements ResultGroupJobHandle<R> {
  constructor(membership: GroupMembership) {
    super(membership)
  }

  results(): AsyncIterable<JobResult<R>> {
    return this.membership.responses! as AsyncIterable<JobResult<R>>
  }

  drain(): void {
    // Drained, not closed: later members still send until the group completes.
    this.membership.responses!.drain()
  }
}

/**
 * Builds a group member's id: a non-empty id gets a `g:` prefix so it cannot collide
 * with add's. The generator runs only for unnamed items.
 */
export function groupItemId(item: ItemLike, generate: () => string): { id: string; given: boolean } {
  if (item.id) return { id: `g:${item.id}`, given: true }
  const generated = generate()
  return { id: generated === "" ? "" : `g:${generated}`, given: false }
}

export interface ItemLike {
  id?: string
}
