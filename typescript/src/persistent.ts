import { DurableQueueBase } from "./producer.ts"
import { RemoteJob, RemoteResultJob } from "./job/remote.ts"
import type {
  ErrGroupJobHandle,
  ErrJob,
  GroupJobHandle,
  Job,
  ResultGroupJobHandle,
  ResultJob,
} from "./job/handles.ts"
import type { Item } from "./types.ts"
import type { JobOptions, QueueOptions } from "./config.ts"
import type { WorkerCore } from "./worker.ts"
import type { IPersistentPriorityQueue, IPersistentQueue } from "./storage/interfaces.ts"

export { lowestPriority as defaultQueuePriority } from "./producer.ts"

/**
 * A worker-bound durable FIFO queue, returned by withQueue for acknowledgeable and
 * distributed storage. add resolves null when the storage refuses the job: full, closed,
 * unserializable, or a duplicate id at a deduplicating adapter. The worker acknowledges
 * each job when it closes, so a crashed worker leaves unacknowledged items for redelivery.
 */
export class PersistentQueue<T> extends DurableQueueBase<T> {
  constructor(worker: WorkerCore, storage: IPersistentQueue, options?: QueueOptions) {
    super(worker, storage, options)
  }

  async add(data: T, options?: JobOptions): Promise<Job<T> | null> {
    return (await this.addStored(data, options?.jobId ?? this.worker!.jobIdGenerator(), undefined, options?.jobId !== undefined))
  }

  async addAll(items: Item<T>[]): Promise<GroupJobHandle> {
    return (await this.addAllStored(items, "void", () => this.worker!.jobIdGenerator())) as GroupJobHandle
  }
}

/** A worker-bound durable priority queue. */
export class PersistentPriorityQueue<T> extends DurableQueueBase<T> {
  constructor(worker: WorkerCore, storage: IPersistentPriorityQueue, options?: QueueOptions) {
    super(worker, storage, options)
  }

  async add(data: T, priority: number, options?: JobOptions): Promise<Job<T> | null> {
    return (await this.addStored(data, options?.jobId ?? this.worker!.jobIdGenerator(), priority, options?.jobId !== undefined))
  }

  async addAll(items: Item<T>[]): Promise<GroupJobHandle> {
    return (await this.addAllStored(items, "void", () => this.worker!.jobIdGenerator())) as GroupJobHandle
  }

  protected override get taskPriority(): boolean {
    return true
  }

  protected override enqueueStored(payload: string, id: string, priority: number | undefined): Promise<boolean> {
    const storage = this.storage as IPersistentPriorityQueue
    // addAll members that carry no priority are pushed with 0.
    return storage.enqueueWithPriority(payload, priority ?? 0, id)
  }
}

/** A worker-bound durable queue on an ErrWorker. */
export class PersistentErrQueue<T> extends DurableQueueBase<T> {
  constructor(worker: WorkerCore, storage: IPersistentQueue, options?: QueueOptions) {
    super(worker, storage, options)
  }

  async add(data: T, options?: JobOptions): Promise<ErrJob<T> | null> {
    return (await this.addStored(data, options?.jobId ?? this.worker!.jobIdGenerator(), undefined, options?.jobId !== undefined))
  }

  async addAll(items: Item<T>[]): Promise<ErrGroupJobHandle> {
    return (await this.addAllStored(items, "err", () => this.worker!.jobIdGenerator())) as ErrGroupJobHandle
  }
}

/** A worker-bound durable priority queue on an ErrWorker. */
export class PersistentErrPriorityQueue<T> extends DurableQueueBase<T> {
  constructor(worker: WorkerCore, storage: IPersistentPriorityQueue, options?: QueueOptions) {
    super(worker, storage, options)
  }

  async add(data: T, priority: number, options?: JobOptions): Promise<ErrJob<T> | null> {
    return (await this.addStored(data, options?.jobId ?? this.worker!.jobIdGenerator(), priority, options?.jobId !== undefined))
  }

  async addAll(items: Item<T>[]): Promise<ErrGroupJobHandle> {
    return (await this.addAllStored(items, "err", () => this.worker!.jobIdGenerator())) as ErrGroupJobHandle
  }

  protected override get taskPriority(): boolean {
    return true
  }

  protected override enqueueStored(payload: string, id: string, priority: number | undefined): Promise<boolean> {
    const storage = this.storage as IPersistentPriorityQueue
    // addAll members that carry no priority are pushed with 0.
    return storage.enqueueWithPriority(payload, priority ?? 0, id)
  }
}

/** A worker-bound durable queue on a ResultWorker<T, R>. */
export class PersistentResultQueue<T, R> extends DurableQueueBase<T> {
  constructor(worker: WorkerCore, storage: IPersistentQueue, options?: QueueOptions) {
    super(worker, storage, options)
  }

  async add(data: T, options?: JobOptions): Promise<ResultJob<T, R> | null> {
    return (await this.addStored(data, options?.jobId ?? this.worker!.jobIdGenerator(), undefined, options?.jobId !== undefined)) as unknown as ResultJob<T, R> | null
  }

  async addAll(items: Item<T>[]): Promise<ResultGroupJobHandle<R>> {
    return (await this.addAllStored(items, "result", () => this.worker!.jobIdGenerator())) as ResultGroupJobHandle<R>
  }

  protected override createJob(id: string, data: unknown, onEnd?: (job: RemoteJob<any>) => void): RemoteJob<any> {
    return new RemoteResultJob<any, R>(id, data, this.storage, onEnd)
  }
}

/** A worker-bound durable priority queue on a ResultWorker<T, R>. */
export class PersistentResultPriorityQueue<T, R> extends DurableQueueBase<T> {
  constructor(worker: WorkerCore, storage: IPersistentPriorityQueue, options?: QueueOptions) {
    super(worker, storage, options)
  }

  async add(data: T, priority: number, options?: JobOptions): Promise<ResultJob<T, R> | null> {
    return (await this.addStored(data, options?.jobId ?? this.worker!.jobIdGenerator(), priority, options?.jobId !== undefined)) as unknown as ResultJob<T, R> | null
  }

  async addAll(items: Item<T>[]): Promise<ResultGroupJobHandle<R>> {
    return (await this.addAllStored(items, "result", () => this.worker!.jobIdGenerator())) as ResultGroupJobHandle<R>
  }

  protected override get taskPriority(): boolean {
    return true
  }

  protected override enqueueStored(payload: string, id: string, priority: number | undefined): Promise<boolean> {
    const storage = this.storage as IPersistentPriorityQueue
    // addAll members that carry no priority are pushed with 0.
    return storage.enqueueWithPriority(payload, priority ?? 0, id)
  }

  protected override createJob(id: string, data: unknown, onEnd?: (job: RemoteJob<any>) => void): RemoteJob<any> {
    return new RemoteResultJob<any, R>(id, data, this.storage, onEnd)
  }
}
