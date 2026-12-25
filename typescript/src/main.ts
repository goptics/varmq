import { WorkerCore } from "./worker.ts"
import { Queue, ErrQueue, ResultQueue, PriorityQueue, ErrPriorityQueue, ResultPriorityQueue } from "./queues.ts"
import type { FacadeStorage } from "./queues.ts"
import {
  PersistentQueue,
  PersistentPriorityQueue,
  PersistentErrQueue,
  PersistentErrPriorityQueue,
  PersistentResultQueue,
  PersistentResultPriorityQueue,
} from "./persistent.ts"
import { MemoryPriorityQueue, MemoryQueue } from "./storage/index.ts"
import type { IQueue, IPriorityQueue, IDistributedPriorityQueue, IDistributedQueue, IPersistentPriorityQueue, IPersistentQueue } from "./storage/interfaces.ts"
import { JobCell } from "./job/job.ts"
import type { Job } from "./job/handles.ts"
import { Topic } from "./topic.ts"
import type { Subscription } from "./topic.ts"
import type { WorkerOptions, QueueOptions, TopicSubscribeOptions } from "./config.ts"

/** A plain worker's handler: process the job; throw to fail it. */
export type WorkerHandler<T> = (job: Job<T>) => void | Promise<void>

/** An error worker's handler: return an error to fail the job, null/undefined to pass. */
export type ErrWorkerHandler<T> = (
  job: Job<T>,
) => Error | null | undefined | void | Promise<Error | null | undefined | void>

/** A result worker's handler: return the result, throw to fail the job. */
export type ResultWorkerHandler<T, R> = (job: Job<T>) => R | Promise<R>

const lowestPriority = Number.MAX_SAFE_INTEGER

function isDurableStorage(storage: object): boolean {
  return typeof (storage as { acknowledge?: unknown }).acknowledge === "function"
}

/**
 * A typed worker that processes jobs without returning results. One worker
 * can bind any mix of in-memory, persistent and distributed queues and topics.
 */
export class Worker<T> extends WorkerCore {
  constructor(handler: WorkerHandler<T>, options?: WorkerOptions | number) {
    // no async wrapper: saves a promise and microtask hops per job; runSlot awaits only a thenable
    super((_cell, job) => (handler as (job: Job<T>) => Promise<void> | void)(job as Job<T>), options)
  }

  /** Binds a new in-memory FIFO queue. */
  bindQueue(options?: QueueOptions): Queue<T> {
    return this.withQueue(new MemoryQueue<JobCell>(), options)
  }

  /**
   * Binds a custom storage: in-memory storage gets the synchronous facade,
   * acknowledgeable or distributed storage the durable one (jobs go out as JSON).
   */
  withQueue(storage: IQueue<JobCell>, options?: QueueOptions): Queue<T>
  withQueue(storage: IPersistentQueue | IDistributedQueue, options?: QueueOptions): PersistentQueue<T>
  withQueue(
    storage: IQueue<JobCell> | IPersistentQueue | IDistributedQueue,
    options?: QueueOptions,
  ): Queue<T> | PersistentQueue<T> {
    if (isDurableStorage(storage)) {
      return new PersistentQueue<T>(this, storage as IPersistentQueue, options)
    }
    return new Queue<T>(this, storage as FacadeStorage, options)
  }

  /** Binds a new in-memory priority queue: lower number = dispatched first. */
  bindPriorityQueue(options?: QueueOptions): PriorityQueue<T> {
    return this.withPriorityQueue(new MemoryPriorityQueue<JobCell>(), options)
  }

  /** withPriorityQueue picks the facade by storage capabilities, like withQueue. */
  withPriorityQueue(storage: IPriorityQueue<JobCell>, options?: QueueOptions): PriorityQueue<T>
  withPriorityQueue(
    storage: IPersistentPriorityQueue | IDistributedPriorityQueue,
    options?: QueueOptions,
  ): PersistentPriorityQueue<T>
  withPriorityQueue(
    storage: IPriorityQueue<JobCell> | IPersistentPriorityQueue | IDistributedPriorityQueue,
    options?: QueueOptions,
  ): PriorityQueue<T> | PersistentPriorityQueue<T> {
    if (isDurableStorage(storage)) {
      return new PersistentPriorityQueue<T>(this, storage as IPersistentPriorityQueue, options)
    }
    return new PriorityQueue<T>(this, storage as FacadeStorage, options)
  }

  /** Subscribes the worker to a topic: every payload published after this call becomes a job. */
  withTopic(topic: Topic<T>, options?: TopicSubscribeOptions): Subscription<T> {
    if (topic === undefined || topic === null) throw new Error("withTopic called without a Topic")
    return topic.subscribe(this, options?.priority ?? lowestPriority)
  }
}

/**
 * A worker whose handler returns an error per job. On durable storage a
 * failed job is rejected with the handler's error as the reason.
 */
export class ErrWorker<T> extends WorkerCore {
  constructor(handler: ErrWorkerHandler<T>, options?: WorkerOptions | number) {
    super((_cell, job) => {
      const r = (handler as (job: Job<T>) => unknown)(job as Job<T>)
      if (isThenable(r)) {
        return Promise.resolve(r).then((error) => {
          if (error) throw error
        })
      }
      if (r) throw r
    }, options)
  }

  bindQueue(options?: QueueOptions): ErrQueue<T> {
    return this.withQueue(new MemoryQueue<JobCell>(), options)
  }

  withQueue(storage: IQueue<JobCell>, options?: QueueOptions): ErrQueue<T>
  withQueue(storage: IPersistentQueue | IDistributedQueue, options?: QueueOptions): PersistentErrQueue<T>
  withQueue(
    storage: IQueue<JobCell> | IPersistentQueue | IDistributedQueue,
    options?: QueueOptions,
  ): ErrQueue<T> | PersistentErrQueue<T> {
    if (isDurableStorage(storage)) {
      return new PersistentErrQueue<T>(this, storage as IPersistentQueue, options)
    }
    return new ErrQueue<T>(this, storage as FacadeStorage, options)
  }

  bindPriorityQueue(options?: QueueOptions): ErrPriorityQueue<T> {
    return this.withPriorityQueue(new MemoryPriorityQueue<JobCell>(), options)
  }

  withPriorityQueue(storage: IPriorityQueue<JobCell>, options?: QueueOptions): ErrPriorityQueue<T>
  withPriorityQueue(
    storage: IPersistentPriorityQueue | IDistributedPriorityQueue,
    options?: QueueOptions,
  ): PersistentErrPriorityQueue<T>
  withPriorityQueue(
    storage: IPriorityQueue<JobCell> | IPersistentPriorityQueue | IDistributedPriorityQueue,
    options?: QueueOptions,
  ): ErrPriorityQueue<T> | PersistentErrPriorityQueue<T> {
    if (isDurableStorage(storage)) {
      return new PersistentErrPriorityQueue<T>(this, storage as IPersistentPriorityQueue, options)
    }
    return new ErrPriorityQueue<T>(this, storage as FacadeStorage, options)
  }
}

/**
 * A worker whose handler returns a result per job. On durable storage the
 * result is stored through acknowledgeResult when the adapter supports it.
 */
export class ResultWorker<T, R> extends WorkerCore {
  constructor(handler: ResultWorkerHandler<T, R>, options?: WorkerOptions | number) {
    super((cell, job) => {
      const r = (handler as (job: Job<T>) => unknown)(job as Job<T>)
      if (isThenable(r)) return Promise.resolve(r).then((v) => (cell as JobCell<T, R>).sendResult(v as R))
      ;(cell as JobCell<T, R>).sendResult(r as R)
    }, options)
  }

  bindQueue(options?: QueueOptions): ResultQueue<T, R> {
    return this.withQueue(new MemoryQueue<JobCell>(), options)
  }

  withQueue(storage: IQueue<JobCell>, options?: QueueOptions): ResultQueue<T, R>
  withQueue(storage: IPersistentQueue | IDistributedQueue, options?: QueueOptions): PersistentResultQueue<T, R>
  withQueue(
    storage: IQueue<JobCell> | IPersistentQueue | IDistributedQueue,
    options?: QueueOptions,
  ): ResultQueue<T, R> | PersistentResultQueue<T, R> {
    if (isDurableStorage(storage)) {
      return new PersistentResultQueue<T, R>(this, storage as IPersistentQueue, options)
    }
    return new ResultQueue<T, R>(this, storage as FacadeStorage, options)
  }

  bindPriorityQueue(options?: QueueOptions): ResultPriorityQueue<T, R> {
    return this.withPriorityQueue(new MemoryPriorityQueue<JobCell>(), options)
  }

  withPriorityQueue(storage: IPriorityQueue<JobCell>, options?: QueueOptions): ResultPriorityQueue<T, R>
  withPriorityQueue(
    storage: IPersistentPriorityQueue | IDistributedPriorityQueue,
    options?: QueueOptions,
  ): PersistentResultPriorityQueue<T, R>
  withPriorityQueue(
    storage: IPriorityQueue<JobCell> | IPersistentPriorityQueue | IDistributedPriorityQueue,
    options?: QueueOptions,
  ): ResultPriorityQueue<T, R> | PersistentResultPriorityQueue<T, R> {
    if (isDurableStorage(storage)) {
      return new PersistentResultPriorityQueue<T, R>(this, storage as IPersistentPriorityQueue, options)
    }
    return new ResultPriorityQueue<T, R>(this, storage as FacadeStorage, options)
  }
}

/**
 * Handler that runs function payloads: `new Worker(func()).bindQueue()`.
 * Functions cannot be serialized, so it never works with persistent or
 * distributed queues.
 */
export function func(): WorkerHandler<() => void | Promise<void>> {
  return (job) => job.data()
}

/** The error-worker variant: payloads are `() => Error | null | Promise<...>`. */
export function errFunc(): ErrWorkerHandler<() => Error | null | undefined | Promise<Error | null | undefined>> {
  return (job) => job.data()
}

/** The result-worker variant: payloads are `() => R | Promise<R>`. */
export function resultFunc<R>(): ResultWorkerHandler<() => R | Promise<R>, R> {
  return (job) => job.data()
}

// No async wrapper in the workers above: a sync handler then costs no promise or microtask.
function isThenable(v: unknown): v is PromiseLike<unknown> {
  return v != null && typeof (v as PromiseLike<unknown>).then === "function"
}
