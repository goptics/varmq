export type WorkerStateCode =
  | "running"
  | "paused"
  | "pausing"
  | "stopping"
  | "stopped"
  | "not-running"
  | "same-concurrency"

/** Thrown by lifecycle methods called from a state that does not allow them. */
export class WorkerStateError extends Error {
  readonly code: WorkerStateCode

  constructor(code: WorkerStateCode, message: string) {
    super(message)
    this.name = "WorkerStateError"
    this.code = code
  }
}

/** Thrown by job.close() while the job is processing. */
export class JobProcessingError extends Error {
  constructor() {
    super("job is processing, you can't close a processing job")
    this.name = "JobProcessingError"
  }
}

/** Thrown when a worker is subscribed to a topic it already subscribes to. */
export class DuplicateSubscriptionError extends Error {
  constructor() {
    super("worker is already subscribed to this topic")
    this.name = "DuplicateSubscriptionError"
  }
}

/** Reported through the worker's error stream when a stored job fails to parse. */
export class JobParseError extends Error {
  constructor(cause: unknown) {
    super(`failed to parse job: ${cause instanceof Error ? cause.message : String(cause)}`)
    this.name = "JobParseError"
    this.cause = cause
  }
}

/** A job ended cancelled: cancelled before it ran, or its handler stopped after a cancel. */
export class JobCancelledError extends Error {
  constructor() {
    super("varmq: job cancelled")
    this.name = "JobCancelledError"
  }
}

/** The job already ended, so there is nothing to cancel or close. */
export class JobAlreadyClosedError extends Error {
  constructor() {
    super("job is already closed")
    this.name = "JobAlreadyClosedError"
  }
}

/** cancel() on a job whose storage cannot cancel by id, or that has no id. */
export class CancelUnsupportedError extends Error {
  constructor() {
    super("varmq: storage can't cancel jobs")
    this.name = "CancelUnsupportedError"
  }
}

/** What a JobCanceller throws for a job whose record shows it ended. */
export class JobEndedError extends Error {
  constructor() {
    super("varmq: job already ended")
    this.name = "JobEndedError"
  }
}

/**
 * The outcome of a handle that can never learn how its job ended: a job
 * added without an id, on storage that reports no outcomes, or whose handle
 * was closed. The job itself may still run.
 */
export class DetachedError extends Error {
  constructor() {
    super("job outcome unknown to this handle")
    this.name = "JobDetachedError"
  }
}

/** A failed job's error as it came back from shared storage: its text only. */
export class RemoteError extends Error {
  readonly reason: string

  constructor(reason: string) {
    super(reason)
    this.name = "RemoteError"
    this.reason = reason
  }
}

/** A completed job left no result: over 64 KiB, unserializable, or the storage kept none. */
export class NoResultError extends Error {
  constructor() {
    super("varmq: job has no result")
    this.name = "NoResultError"
  }
}

/** pause() or resume() on a queue whose storage cannot pause. */
export class PauseUnsupportedError extends Error {
  constructor() {
    super("varmq: storage does not support pause")
    this.name = "PauseUnsupportedError"
  }
}

export function workerStateError(status: string): WorkerStateError {
  switch (status) {
    case "Running":
    case "Idle":
      return new WorkerStateError("running", "worker is already running")
    case "Paused":
      return new WorkerStateError("paused", "worker is paused")
    case "Pausing":
      return new WorkerStateError("pausing", "worker is pausing")
    case "Stopping":
      return new WorkerStateError("stopping", "worker is stopping")
    case "Stopped":
      return new WorkerStateError("stopped", "worker is stopped")
    default:
      return new WorkerStateError("not-running", "worker is not running")
  }
}

/** Builder misuse after submit (or on an opened handle). */
export class WorkflowSubmittedError extends Error {
  constructor(detail?: string) {
    super("varmq: workflow already submitted" + (detail ? `: ${detail}` : ""))
    this.name = "WorkflowSubmittedError"
  }
}

/** A workflow with this id exists with another plan. */
export class WorkflowExistsError extends Error {
  constructor(id: string) {
    super(`varmq: workflow already exists: ${id}`)
    this.name = "WorkflowExistsError"
  }
}

/** No workflow with this id: never submitted, invalid, or swept. */
export class WorkflowNotFoundError extends Error {
  constructor(detail?: string) {
    super("varmq: workflow not found" + (detail ? `: ${detail}` : ""))
    this.name = "WorkflowNotFoundError"
  }
}

/** A dependency failed or was cancelled, so it has no result. */
export class DepFailedError extends Error {
  constructor() {
    super("varmq: dependency failed")
    this.name = "DepFailedError"
  }
}

/** A task result over the store's limit. */
export class ResultTooLargeError extends Error {
  constructor() {
    super("varmq: task result too large")
    this.name = "ResultTooLargeError"
  }
}

/** Queues (or a queue and the store) are in different storage scopes. */
export class ScopeMismatchError extends Error {
  constructor(detail?: string) {
    super("varmq: queues are in different storage scopes" + (detail ? `: ${detail}` : ""))
    this.name = "ScopeMismatchError"
  }
}

/** A workflow store is already registered for the scope. */
export class ScopeRegisteredError extends Error {
  constructor() {
    super("varmq: a workflow store is already registered for this scope")
    this.name = "ScopeRegisteredError"
  }
}

/** A missing store or one with an empty scope id. */
export class InvalidStoreError extends Error {
  constructor() {
    super("varmq: workflow store is missing or has an empty scope")
    this.name = "InvalidStoreError"
  }
}

/** Every reason a workflow plan is invalid, in `errors`; `message` joins them. */
export class WorkflowPlanError extends Error {
  readonly errors: Error[]

  constructor(errors: Error[]) {
    super(errors.map((e) => e.message).join("\n"))
    this.name = "WorkflowPlanError"
    this.errors = errors
  }

  /** True when any of the errors, or a cause of one, is an instance of `cls`. */
  has(cls: abstract new (...args: never[]) => Error): boolean {
    for (const top of this.errors) {
      let e: Error | undefined = top
      while (e) {
        if (e instanceof cls) return true
        const cause: unknown = (e as Error).cause
        e = cause instanceof Error ? cause : undefined
      }
    }
    return false
  }
}

/** A JobReader holds no job under the id. */
export class JobNotFoundError extends Error {
  constructor() {
    super("varmq: job not found")
    this.name = "JobNotFoundError"
  }
}
