import { JobAlreadyClosedError, JobProcessingError } from "../errors.ts"
import { asError } from "../utils/error.ts"
import type { JobCell } from "./job.ts"

/**
 * A worker's in-flight jobs of watched shared storage, by storage object then job id.
 * A cancel request names a job id, not a handle: it reaches every in-flight run of
 * that id on that storage, and no run of another storage's same id.
 */
const noop = (): void => {}

export class RunRegistry {
  private running = new Map<object, Map<string, Set<JobCell<any, any>>>>()
  private watched = new Map<object, number>() // ref count: one storage can be bound twice
  private onError: (error: Error) => void

  constructor(onError: (error: Error) => void) {
    this.onError = onError
  }

  /** Cancels this worker's in-flight jobs of a requested id. Returns the stop; no-op for storage that cannot notify. */
  watch(storage: object): () => void {
    const notifier = storage as { onCancel?: (fn: (jobId: string) => void) => () => void }
    if (typeof notifier.onCancel !== "function") return noop
    this.watched.set(storage, (this.watched.get(storage) ?? 0) + 1)
    const stop = notifier.onCancel((id) => this.cancel(storage, id))
    let stopped = false
    return () => {
      if (stopped) return
      stopped = true
      stop()
      const left = (this.watched.get(storage) ?? 1) - 1
      if (left <= 0) this.watched.delete(storage)
      else this.watched.set(storage, left)
    }
  }

  // Tracked from the pop, not the handler start, so a cancel landing between them still reaches the job.
  track(job: JobCell<any, any>): () => void {
    const storage = job.ackStorage
    if (storage === null || job.id === "" || !this.watched.has(storage)) return noop
    let byId = this.running.get(storage)
    if (!byId) this.running.set(storage, (byId = new Map()))
    let runs = byId.get(job.id)
    if (!runs) byId.set(job.id, (runs = new Set()))
    runs.add(job)
    return () => {
      runs.delete(job)
      if (runs.size === 0) byId.delete(job.id)
      if (byId.size === 0) this.running.delete(storage)
    }
  }

  private cancel(storage: object, id: string): void {
    for (const job of [...(this.running.get(storage)?.get(id) ?? [])]) {
      job.cancel().catch((error: unknown) => {
        // Already ended or past the request: ignore. A refused cancelled finish is real.
        if (error instanceof JobAlreadyClosedError || error instanceof JobProcessingError) return
        this.onError(asError(error))
      })
    }
  }
}
