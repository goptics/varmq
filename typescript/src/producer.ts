import { withSignal, type WaitOptions } from "./wait.ts"
import { GroupMembership } from "./job/handles.ts"
import { NoResultError } from "./errors.ts"
import { RemoteJob, RemoteResultJob } from "./job/remote.ts"
import { isQueuePaused, onQueueResume, pauseQueue, resumeQueue } from "./queue-pause.ts"
import type { JobResult } from "./types.ts"
import type {
  ErrGroupJobHandle,
  ErrJob,
  GroupJobHandle,
  Job,
  ResultGroupJobHandle,
  ResultJob,
} from "./job/handles.ts"
import { serializeJob } from "./job/job.ts"
import type { Item } from "./types.ts"
import type { JobOptions, QueueOptions } from "./config.ts"
import type { WorkerCore } from "./worker.ts"
import { AckSource } from "./source.ts"
import type {
  IDistributedQueue,
  IPersistentPriorityQueue,
  IPersistentQueue,
} from "./storage/interfaces.ts"
import { registerPoker } from "./workflow/registry.ts"
import { durableWorkflowItem } from "./workflow/target.ts"
import type { WorkflowItem } from "./workflow/types.ts"
import { reservedWorkflowId } from "./workflow/workflow.ts"

const lowestPriority = Number.MAX_SAFE_INTEGER

export { lowestPriority }

export { DetachedError as JobDetachedError } from "./errors.ts"
export { RemoteJob as DurableJob, RemoteResultJob as DurableResultJob } from "./job/remote.ts"

/**
 * The group handle of a durable addAll: one countdown over the members' handle ends.
 * Not thenable, since `await addAll(...)` would adopt it: use `group.wait()`.
 */
export class DurableGroupJob implements GroupJobHandle {
  constructor(protected readonly membership: GroupMembership) {}

  /** Members whose handle has not ended yet. */
  get numPending(): number {
    return this.membership.countdown.count
  }

  /** Resolves when every member's handle has ended. */
  wait(options?: WaitOptions): Promise<void> {
    return withSignal(this.membership.countdown.wait(), options)
  }
}

/** The err flavor: iterates the detached/failed members' errors. */
export class DurableErrGroupJob extends DurableGroupJob implements ErrGroupJobHandle {
  errs(): AsyncIterable<Error> {
    return this.membership.errors!
  }

  drain(): void {
    this.membership.errors!.drain()
  }
}

/** The result flavor: iterates one JobResult per member. */
export class DurableResultGroupJob<R> extends DurableGroupJob implements ResultGroupJobHandle<R> {
  results(): AsyncIterable<JobResult<R>> {
    return this.membership.responses! as AsyncIterable<JobResult<R>>
  }

  drain(): void {
    this.membership.responses!.drain()
  }
}

type GroupKind = "void" | "err" | "result"

/** A group member's id on durable storage: only a caller-given item id gets the "g:" prefix; a generated id is used as is. */
export function durableItemId(item: { id?: string }, generate: () => string): { id: string; given: boolean } {
  if (item.id) return { id: `g:${item.id}`, given: true }
  return { id: generate(), given: false }
}

/**
 * The storage side shared by every durable handle: async lengths and capacity, adds that
 * serialize to the JSON the dispatcher parses back, live-handle tracking for purge/close,
 * and queue pause. Bound to a worker it also wires the ack source, the wake-up
 * subscription and the cancel watch. `worker` is null on producer handles.
 */
export abstract class DurableQueueBase<T> {
  readonly worker: WorkerCore | null
  protected readonly storage: IPersistentQueue
  protected readonly capacity: number
  protected readonly source: AckSource | null
  private readonly live = new Set<RemoteJob<any>>()
  private readonly unhook: Array<() => void> = []
  private _submitted = 0
  // Bumped when a purge or close starts and ends: an add in flight across either detaches its handle.
  private epoch = 0

  constructor(worker: WorkerCore | null, storage: IPersistentQueue, options?: QueueOptions) {
    this.worker = worker
    this.storage = storage
    this.capacity = Math.max(0, options?.capacity ?? 0)
    if (this.capacity > 0 && storage.setCapacity) storage.setCapacity(this.capacity)

    if (worker) {
      const source = new AckSource(storage, (error) => worker.reportError(error), () => worker.notify())
      this.source = source
      worker.bindSource(source, options?.priority ?? lowestPriority)
      worker.bindInspected(storage)
      // The storage may already hold items; no add will announce them.
      void source.refreshLen()
      // Distributed storage wakes every instance on enqueue; its own adds also announce
      // themselves, so the hint may count an add twice.
      if (typeof (storage as IDistributedQueue).subscribe === "function") {
        ;(storage as IDistributedQueue).subscribe((action) => {
          if (action === "enqueued") {
            source.bump()
            worker.notify()
          }
        })
      }
      // A resume from any handle or process wakes this worker: re-read the
      // storage (the pop gate hid its items) and pull.
      this.unhook.push(onQueueResume(storage, () => void source.refreshLen()))
      this.unhook.push(worker.watchCancels(storage))
      // A workflow finish that pushed into this queue pokes it by queue id: only subscribable storage wakes its consumers itself.
      const queueId = (storage as { queueId?: () => string }).queueId?.()
      if (queueId) {
        // The worker holds the poker (the registry is weak), so dropping this handle does not drop the wake.
        this.unhook.push(
          worker.holdPoker(
            registerPoker(queueId, () => {
              source.bump()
              worker.notify()
            }),
          ),
        )
      }
    } else {
      this.source = null
    }
  }

  /** `data` as a job of this queue, for Workflow.add and WorkflowTask.undo. Needs storage that names its queue and scope. */
  workflowItem(data: T): WorkflowItem {
    return durableWorkflowItem(this.storage, this.taskPriority, data)
  }

  /** Whether the storage orders by priority. @internal */
  protected get taskPriority(): boolean {
    return false
  }

  /** Jobs this handle has stored; refused adds do not count. */
  get submitted(): number {
    return this._submitted
  }

  /** The storage's exact item count, waiting and pending alike. */
  async len(): Promise<number> {
    return this.storage.len()
  }

  /** True once the configured capacity is reached; always false without one. */
  async isFull(): Promise<boolean> {
    if (this.capacity <= 0) return false
    return (await this.storage.len()) >= this.capacity
  }

  /**
   * Pauses the queue for every worker, in every process, that reads this storage: a flag
   * the storage keeps. Adds still land, running jobs finish. Not the worker's pause.
   * Rejects with PauseUnsupportedError when the storage cannot pause.
   */
  pause(): Promise<void> {
    return pauseQueue(this.storage)
  }

  /** Undoes pause. Idempotent. */
  resume(): Promise<void> {
    return resumeQueue(this.storage)
  }

  /** Whether the queue is paused, as this process last saw it. */
  get isPaused(): boolean {
    return isQueuePaused(this.storage)
  }

  /** Removes every stored item and detaches this handle's live job handles. */
  async purge(): Promise<void> {
    this.epoch++
    try {
      await this.storage.purge()
      this.source?.reset()
    } finally {
      this.epoch++
      this.detachLive()
    }
  }

  /**
   * Closes the storage: later adds resolve null. Stops the dry-source resync and the
   * pause and cancel hooks, and detaches live handles even when the adapter's close rejects.
   */
  async close(): Promise<void> {
    this.epoch++
    try {
      await this.storage.close()
    } finally {
      // A closed storage keeps no items; a dry source must stop polling it.
      this.source?.stop()
      for (const stop of this.unhook.splice(0)) stop()
      this.epoch++
      this.detachLive()
    }
  }

  private detachLive(): void {
    for (const job of [...this.live]) job.close()
    this.live.clear()
  }

  // The storage call one add uses; the priority base overrides it. `dedupId` is the
  // adapter's dedup check id: empty unless the caller gave one, so a constant generator
  // cannot deadlock a dedup-forever adapter.
  protected enqueueStored(payload: string, dedupId: string, priority: number | undefined): Promise<boolean> {
    void priority // FIFO storage has no priorities; only addAll items may carry one
    return this.storage.enqueue(payload, dedupId)
  }

  protected createJob(id: string, data: unknown, onEnd?: (job: RemoteJob<any>) => void): RemoteJob<any> {
    return new RemoteJob(id, data, this.storage, onEnd)
  }

  // Watch order keeps an outcome from being lost or misread. No id: push, handle detached.
  // Generated id: watch, then push. Given id on an OutcomeSubscriber: subscribe, push, catch
  // up (the push drops the id's earlier record, so the catch-up never reports it). Given id on
  // a plain OutcomeWatcher: push, then watch. A refused push cancels the watch.
  private async push(
    data: unknown,
    id: string,
    priority: number | undefined,
    given: boolean,
  ): Promise<RemoteJob<any> | null> {
    if (reservedWorkflowId(id)) return null // the wf: namespace belongs to workflows

    let payload: string
    try {
      payload = serializeJob(id, data)
    } catch {
      return null
    }

    const job = this.createJob(id, data, (ended) => this.live.delete(ended))
    let catchUp: (() => void) | null = null
    let watched = false
    const watchNow = (): void => {
      watched = true
      job.watch()
      this.track(job)
    }

    if (id === "") {
      job.watch() // detached at once: nothing to watch, nothing for purge to detach
    } else if (!given) {
      watchNow()
    } else {
      catchUp = job.subscribe()
      if (catchUp) {
        watched = true
        this.track(job)
      }
    }

    const epoch = this.epoch
    let stored: boolean
    try {
      stored = await this.enqueueStored(payload, given ? id : "", priority)
    } catch (error) {
      job.close() // cancels the watch; the adapter's failure is the caller's to see
      throw error
    }
    if (!stored) {
      job.close()
      return null
    }

    if (epoch !== this.epoch) {
      // A purge or close ran during the push: the job may be gone, so a watch
      // could never end. Detach the handle; the stored job still counts.
      job.close()
    } else {
      try {
        if (catchUp) catchUp()
        else if (given && !watched) watchNow()
      } catch (error) {
        // The job is stored: a failing watcher only costs this handle its outcome.
        job.close()
        this.worker?.reportError(error instanceof Error ? error : new Error(String(error)))
      }
    }

    this._submitted++
    if (this.source) {
      // After the storage confirmed: a pop must not see an empty hint first.
      this.source.bump()
      this.worker!.notify()
    }
    return job
  }

  // One that already ended (a sync outcome or a detach) is not kept.
  private track(job: RemoteJob<any>): void {
    this.live.add(job)
    if (job.isClosed) this.live.delete(job)
  }

  protected addStored(
    data: unknown,
    id: string,
    priority: number | undefined,
    given: boolean,
  ): Promise<RemoteJob<any> | null> {
    return this.push(data, id, priority, given)
  }

  /** addAll over durable storage: refused members, including an adapter rejection, count off at once. */
  protected async addAllStored(
    items: Item<unknown>[],
    kind: GroupKind,
    generate: () => string,
  ): Promise<GroupJobHandle | ErrGroupJobHandle | ResultGroupJobHandle<any>> {
    const membership = new GroupMembership({ kind, size: items.length })
    for (const item of items) {
      const { id, given } = durableItemId(item, generate)
      let job: RemoteJob<any> | null
      try {
        job = await this.push(item.data, id, item.priority, given)
      } catch (cause) {
        // An enqueue failure is a refused member. Earlier members stay stored; the error goes to this
        // member's slot (err and result groups), and to the worker when bound. A void group has no outlet.
        const error = cause instanceof Error ? cause : new Error(String(cause))
        membership.onError(id, error)
        this.worker?.reportError(error)
        membership.onClosed()
        continue
      }
      if (!job) {
        membership.onClosed()
        continue
      }
      trackMember(job, kind, membership)
    }

    if (kind === "err") return new DurableErrGroupJob(membership)
    if (kind === "result") return new DurableResultGroupJob(membership)
    return new DurableGroupJob(membership)
  }
}

/**
 * Reports one member's end to its group: err groups hear its failure, result groups get
 * its result or error (a completed job with no result goes to results() but is no failure).
 * Counts the member off last: the last member's close seals the channels. A member that
 * ended already reports synchronously.
 */
function trackMember(job: RemoteJob<any>, kind: GroupKind, membership: GroupMembership): void {
  job.onEnded(() => {
    const { error, hasResult, value } = job.snapshot()
    if (kind === "result") {
      if (error) membership.onError(job.id, error)
      else if (!hasResult) membership.onError(job.id, new NoResultError())
      else membership.onResult(job.id, value)
    } else if (error && kind === "err") {
      membership.onError(job.id, error)
    }
    membership.onClosed()
  })
}

/**
 * A producer FIFO handle on shared durable storage: adds feed every process whose worker
 * subscribed to the same storage. Jobs go out without an id; pass `jobId` to give one a
 * watchable identity and to ask the adapter to deduplicate it.
 */
export class ProducerQueue<T> extends DurableQueueBase<T> {
  constructor(storage: IPersistentQueue, options?: QueueOptions) {
    super(null, storage, options)
  }

  /** Stores the job; resolves null when the storage refused or the payload has no JSON form. */
  async add(data: T, options?: JobOptions): Promise<Job<T> | null> {
    return (await this.addStored(data, options?.jobId ?? "", undefined, options?.jobId !== undefined))
  }

  /** Adds a batch; members without ids detach at once, id'd members stay open. */
  async addAll(items: Item<T>[]): Promise<GroupJobHandle> {
    return (await this.addAllStored(items, "void", () => "")) as GroupJobHandle
  }
}

/** ProducerQueue for jobs an ErrWorker runs: the handle has err(). */
export class ProducerErrQueue<T> extends DurableQueueBase<T> {
  constructor(storage: IPersistentQueue, options?: QueueOptions) {
    super(null, storage, options)
  }

  async add(data: T, options?: JobOptions): Promise<ErrJob<T> | null> {
    return (await this.addStored(data, options?.jobId ?? "", undefined, options?.jobId !== undefined))
  }

  async addAll(items: Item<T>[]): Promise<ErrGroupJobHandle> {
    return (await this.addAllStored(items, "err", () => "")) as ErrGroupJobHandle
  }
}

/** ProducerQueue for jobs a ResultWorker<T, R> runs: the handle has result(). */
export class ProducerResultQueue<T, R> extends DurableQueueBase<T> {
  constructor(storage: IPersistentQueue, options?: QueueOptions) {
    super(null, storage, options)
  }

  async add(data: T, options?: JobOptions): Promise<ResultJob<T, R> | null> {
    return (await this.addStored(data, options?.jobId ?? "", undefined, options?.jobId !== undefined)) as unknown as ResultJob<T, R> | null
  }

  async addAll(items: Item<T>[]): Promise<ResultGroupJobHandle<R>> {
    return (await this.addAllStored(items, "result", () => "")) as ResultGroupJobHandle<R>
  }

  protected override createJob(id: string, data: unknown, onEnd?: (job: RemoteJob<any>) => void): RemoteJob<any> {
    return new RemoteResultJob<any, R>(id, data, this.storage, onEnd)
  }
}

/** The producer priority base: the smallest priority number dequeues first. */
export class ProducerPriorityQueueBase<T> extends DurableQueueBase<T> {
  constructor(storage: IPersistentPriorityQueue, options?: QueueOptions) {
    super(null, storage, options)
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

/** ProducerPriorityQueue for a plain worker's jobs. */
export class ProducerPriorityQueue<T> extends ProducerPriorityQueueBase<T> {
  constructor(storage: IPersistentPriorityQueue, options?: QueueOptions) {
    super(storage, options)
  }

  async add(data: T, priority: number, options?: JobOptions): Promise<Job<T> | null> {
    return (await this.addStored(data, options?.jobId ?? "", priority, options?.jobId !== undefined))
  }

  async addAll(items: Item<T>[]): Promise<GroupJobHandle> {
    return (await this.addAllStored(items, "void", () => "")) as GroupJobHandle
  }
}

/** ProducerPriorityQueue for an ErrWorker's jobs. */
export class ProducerErrPriorityQueue<T> extends ProducerPriorityQueueBase<T> {
  constructor(storage: IPersistentPriorityQueue, options?: QueueOptions) {
    super(storage, options)
  }

  async add(data: T, priority: number, options?: JobOptions): Promise<ErrJob<T> | null> {
    return (await this.addStored(data, options?.jobId ?? "", priority, options?.jobId !== undefined))
  }

  async addAll(items: Item<T>[]): Promise<ErrGroupJobHandle> {
    return (await this.addAllStored(items, "err", () => "")) as ErrGroupJobHandle
  }
}

/** ProducerPriorityQueue for a ResultWorker<T, R>'s jobs. */
export class ProducerResultPriorityQueue<T, R> extends ProducerPriorityQueueBase<T> {
  constructor(storage: IPersistentPriorityQueue, options?: QueueOptions) {
    super(storage, options)
  }

  async add(data: T, priority: number, options?: JobOptions): Promise<ResultJob<T, R> | null> {
    return (await this.addStored(data, options?.jobId ?? "", priority, options?.jobId !== undefined)) as unknown as ResultJob<T, R> | null
  }

  async addAll(items: Item<T>[]): Promise<ResultGroupJobHandle<R>> {
    return (await this.addAllStored(items, "result", () => "")) as ResultGroupJobHandle<R>
  }

  protected override createJob(id: string, data: unknown, onEnd?: (job: RemoteJob<any>) => void): RemoteJob<any> {
    return new RemoteResultJob<any, R>(id, data, this.storage, onEnd)
  }
}
