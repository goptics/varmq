import { JobCell } from "./job/job.ts"
import {
  GroupJob,
  GroupMembership,
  QueuedErrJob,
  QueuedJob,
  QueuedResultJob,
  ResultGroupJob,
  ErrGroupJob,
  groupItemId,
} from "./job/handles.ts"
import type { GroupJobHandle, ErrGroupJobHandle, ResultGroupJobHandle } from "./job/handles.ts"
import { QueueSource, acceptRaw } from "./source.ts"
import { maxBatch, purgeStateFor } from "./dispatch-batch.ts"
import { isQueuePaused, onQueueResume, pauseQueue, resumeQueue } from "./queue-pause.ts"
import type { WorkerCore } from "./worker.ts"
import { MemoryPriorityQueue, MemoryQueue } from "./storage/index.ts"
import type { IQueue, IPriorityQueue, CapacitySetter } from "./storage/interfaces.ts"
import type { Item } from "./types.ts"
import type { JobOptions, QueueOptions } from "./config.ts"
import { memWorkflowItem } from "./workflow/target.ts"
import { MemQueueInspector } from "./inspection/memory.ts"
import { getInstanceId } from "./inspection/instance.ts"
import { isQueueInspector } from "./inspection/registry.ts"
import { reservedWorkflowId } from "./workflow/workflow.ts"
import type { WorkflowItem } from "./workflow/types.ts"

/**
 * Storage a queue facade reads pending jobs from. Custom storages treat items as
 * opaque: the worker hands them job cells and expects the same objects back from dequeue.
 */
export interface FacadeStorage {
  len(): number
  dequeue(): unknown
  values(): unknown[]
  purge(): void
  close(): void
}

let memQueueSeq = 0

/**
 * The shared half of every bound in-memory queue: length, fullness, purge and close
 * over the storage, plus the submission path the add methods share.
 */
export abstract class ExternalQueueBase<T> {
  readonly worker: WorkerCore
  /** This handle's queue id in workflow plans and records. */
  readonly queueId: string
  /**
   * Counts, pending and ended job records, listed under /queues while the worker is
   * registered. Null when the storage inspects itself.
   */
  readonly inspector: MemQueueInspector | null
  protected readonly storage: FacadeStorage
  protected readonly capacity: number
  private _submitted = 0 // only when the storage inspects itself: no inspector to count
  private readonly source: QueueSource
  private rawMarked = false

  constructor(worker: WorkerCore, storage: FacadeStorage, options?: QueueOptions) {
    this.worker = worker
    this.storage = storage
    const memId = `memory:${getInstanceId()}:${this.taskPriority ? "prio" : "fifo"}:${++memQueueSeq}`
    this.inspector = isQueueInspector(storage)
      ? null
      : new MemQueueInspector(storage, { id: memId, endedJobs: options?.endedJobs ?? 0 })
    this.queueId = (storage as { queueId?: () => string }).queueId?.() || memId
    worker.bindInspected(storage)
    if (this.inspector) worker.addMemQueue(this.inspector)
    this.capacity = Math.max(0, options?.capacity ?? 0)
    if (this.capacity > 0 && typeof (storage as unknown as CapacitySetter).setCapacity === "function") {
      ;(storage as unknown as CapacitySetter).setCapacity(this.capacity)
    }
    // Priority storage hands out one job at a time: a job added after a batch was taken would be stuck behind lower priorities.
    this.source = new QueueSource(storage, (error) => worker.reportError(error), this.taskPriority ? 1 : maxBatch)
    worker.bindSource(this.source, options?.priority ?? Number.MAX_SAFE_INTEGER)
    // A resume from any handle wakes this worker: the pop gate hid the items.
    // Never unhooked, not even on close(): a closed queue's waiting jobs must still wake on resume.
    onQueueResume(storage, () => worker.notify())
  }

  /**
   * Pauses the queue for every worker bound to this storage: nothing is handed out until
   * resume; adds still land and running jobs finish. Not the worker's own pause: while
   * paused, the queue's jobs are not the worker's pending. Rejects with
   * PauseUnsupportedError when the storage cannot pause.
   */
  pause(): Promise<void> {
    return pauseQueue(this.storage)
  }

  /** Undoes pause and wakes every bound worker. Idempotent. */
  resume(): Promise<void> {
    return resumeQueue(this.storage)
  }

  get isPaused(): boolean {
    return isQueuePaused(this.storage)
  }

  /** `data` as a job of this queue, for Workflow.add and WorkflowTask.undo. */
  workflowItem(data: T): WorkflowItem {
    return memWorkflowItem<T>(this.queueId, this.taskPriority, data, (cell, prio) => this.pushTask(cell, prio))
  }

  /** Whether this handle's storage orders by priority. @internal */
  protected get taskPriority(): boolean {
    return false
  }

  // Stores a promoted workflow job past capacity (storage with no force path may refuse).
  // False when refused: the workflow store then fails the task.
  private pushTask(cell: JobCell, prio: number): boolean {
    const storage = this.storage as unknown as {
      enqueueOnce(item: JobCell, ...rest: unknown[]): boolean
      enqueueOnceForce?: (item: JobCell, ...rest: unknown[]) => boolean
    }
    const store = (storage.enqueueOnceForce ?? storage.enqueueOnce).bind(storage)
    cell.countedBy(this.inspector)
    const ok = this.taskPriority ? store(cell, prio, cell.id) : store(cell, cell.id)
    if (!ok) return false
    this.accepted()
    cell.markQueued()
    this.worker.notify()
    return true
  }

  /** Jobs waiting in the storage; jobs already handed to a slot are not counted. */
  get len(): number {
    return this.storage.len()
  }

  /** Jobs this queue accepted; refused adds do not count. The inspector's submitted total. */
  get submitted(): number {
    return this.inspector ? this.inspector.submitted : this._submitted
  }

  // Counts an accepted job; its inspector (if any) counts the rest of its life.
  private accepted(): void {
    if (this.inspector) this.inspector.added(1)
    else this._submitted++
  }

  /** True once the configured capacity is reached; always false without one. */
  get isFull(): boolean {
    return this.capacity > 0 && this.storage.len() >= this.capacity
  }

  /**
   * Closes every job that has not started: those waiting in storage and those a worker
   * took into a batch. Running jobs finish. Group members still count their groups down.
   */
  purge(): void {
    if (!this.taskPriority) purgeStateFor(this.storage).purge()
    const values = this.storage.values()
    this.storage.purge()
    for (const value of values) {
      if (value instanceof JobCell) value.closeInternal()
    }
  }

  /** Closes the storage: later adds are refused; waiting jobs still process. */
  close(): void {
    this.storage.close()
  }

  protected newJobId(options?: JobOptions): { id: string; given: boolean } {
    if (options?.jobId) return { id: options.jobId, given: true }
    return { id: this.worker.jobIdGenerator(), given: false }
  }

  // Stores a job, counts it submitted and wakes the worker. False means the storage refused
  // it (full, closed, or duplicate id): the job is closed and nothing is counted. Only
  // caller-given ids are deduplicated; storage without enqueueOnce falls back to enqueue.
  protected storeJob(cell: JobCell<any, any>, givenId: string): boolean {
    // The wf: namespace belongs to workflows: their jobs come in through workflowItem.
    cell.countedBy(this.inspector)
    const ok = !reservedWorkflowId(cell.id) && this.enqueue(cell, givenId)
    if (!ok) {
      cell.closeInternal()
      return false
    }

    this.accepted()
    cell.markQueued()
    this.worker.notify()
    return true
  }

  protected storeJobAtPriority(cell: JobCell<any, any>, priority: number, givenId: string): boolean {
    if (reservedWorkflowId(cell.id)) {
      cell.closeInternal()
      return false
    }
    cell.countedBy(this.inspector)
    const dedupe =
      givenId !== "" && typeof (this.storage as { enqueueOnce?: unknown }).enqueueOnce === "function"
    const ok = dedupe
      ? (
          this.storage as unknown as {
            enqueueOnce(item: JobCell, priority: number, id: string): boolean
          }
        ).enqueueOnce(cell, priority, givenId)
      : (this.storage as unknown as { enqueue(item: JobCell, priority: number): boolean }).enqueue(cell, priority)

    if (!ok) {
      cell.closeInternal()
      return false
    }

    this.accepted()
    cell.markQueued()
    this.worker.notify()
    return true
  }

  // Stores the bare payload: no handle, no id, no job object until dispatch. A null or
  // undefined payload (dequeue's empty marker) or a JobCell payload (read as a job) gets a cell now.
  protected pushPayload(data: T, priority: number | null): boolean {
    if (data === null || data === undefined || data instanceof JobCell) {
      const cell = new JobCell<T>(data, "")
      return priority === null ? this.storeJob(cell, "") : this.storeJobAtPriority(cell, priority, "")
    }
    if (!this.rawMarked) {
      acceptRaw(this.storage, this.inspector)
      this.rawMarked = true
    }
    const storage = this.storage as unknown as { enqueue(item: unknown, priority?: number): boolean }
    if (!(priority === null ? storage.enqueue(data) : storage.enqueue(data, priority))) return false
    this.accepted()
    this.worker.notify()
    return true
  }

  private enqueue(cell: JobCell<any, any>, givenId: string): boolean {
    const dedupe =
      givenId !== "" && typeof (this.storage as { enqueueOnce?: unknown }).enqueueOnce === "function"
    return dedupe
      ? (this.storage as unknown as { enqueueOnce(item: JobCell, id: string): boolean }).enqueueOnce(cell, givenId)
      : (this.storage as unknown as { enqueue(item: JobCell): boolean }).enqueue(cell)
  }

  protected itemJobId(item: Item<T>): { id: string; given: boolean } {
    return groupItemId(item, () => this.worker.jobIdGenerator())
  }
}

/**
 * A queue bound to a plain Worker. add returns the job handle at once; null means the
 * queue is full or closed, or a job with the same jobId is waiting.
 */
export class Queue<T> extends ExternalQueueBase<T> {
  constructor(worker: WorkerCore, storage: FacadeStorage, options?: QueueOptions) {
    super(worker, storage, options)
  }

  /**
   * Adds data with no handle and no job id: cheaper than add() for fire-and-forget work.
   * The handler still gets a full job view. No dedup, no cancel before start. False
   * when the storage refuses it (full or closed).
   */
  push(data: T): boolean {
    return this.pushPayload(data, null)
  }

  add(data: T, options?: JobOptions): QueuedJob<T> | null {
    const { id, given } = this.newJobId(options)
    const cell = new JobCell<T>(data, id)
    if (!this.storeJob(cell, given ? id : "")) return null
    return new QueuedJob(cell)
  }

  /** Adds a batch; returns a handle that resolves when every job has closed. */
  addAll(items: Item<T>[]): GroupJobHandle {
    const membership = new GroupMembership({ kind: "void", size: items.length })
    for (const item of items) {
      const { id, given } = this.itemJobId(item)
      const cell = new JobCell<T>(item.data, id, membership)
      this.storeJob(cell, given ? id : "")
    }
    return new GroupJob(membership)
  }
}

/** A queue bound to an ErrWorker. */
export class ErrQueue<T> extends ExternalQueueBase<T> {
  constructor(worker: WorkerCore, storage: FacadeStorage, options?: QueueOptions) {
    super(worker, storage, options)
  }

  /**
   * Adds data with no handle and no job id: cheaper than add() for fire-and-forget work.
   * The handler still gets a full job view. No dedup, no cancel before start. False
   * when the storage refuses it (full or closed).
   */
  push(data: T): boolean {
    return this.pushPayload(data, null)
  }

  add(data: T, options?: JobOptions): QueuedErrJob<T> | null {
    const { id, given } = this.newJobId(options)
    const cell = new JobCell<T>(data, id)
    if (!this.storeJob(cell, given ? id : "")) return null
    return new QueuedErrJob(cell)
  }

  addAll(items: Item<T>[]): ErrGroupJobHandle {
    const membership = new GroupMembership({ kind: "err", size: items.length })
    for (const item of items) {
      const { id, given } = this.itemJobId(item)
      const cell = new JobCell<T>(item.data, id, membership)
      this.storeJob(cell, given ? id : "")
    }
    return new ErrGroupJob(membership)
  }
}

/** A queue bound to a ResultWorker. */
export class ResultQueue<T, R> extends ExternalQueueBase<T> {
  constructor(worker: WorkerCore, storage: FacadeStorage, options?: QueueOptions) {
    super(worker, storage, options)
  }

  /**
   * Adds data with no handle and no job id: cheaper than add() for fire-and-forget work.
   * The handler still gets a full job view. No dedup, no cancel before start. False
   * when the storage refuses it (full or closed).
   */
  push(data: T): boolean {
    return this.pushPayload(data, null)
  }

  add(data: T, options?: JobOptions): QueuedResultJob<T, R> | null {
    const { id, given } = this.newJobId(options)
    const cell = new JobCell<T, R>(data, id)
    if (!this.storeJob(cell, given ? id : "")) return null
    return new QueuedResultJob<T, R>(cell as JobCell<T, R>)
  }

  addAll(items: Item<T>[]): ResultGroupJobHandle<R> {
    const membership = new GroupMembership({ kind: "result", size: items.length })
    for (const item of items) {
      const { id, given } = this.itemJobId(item)
      const cell = new JobCell<T, R>(item.data, id, membership)
      this.storeJob(cell, given ? id : "")
    }
    return new ResultGroupJob<R>(membership)
  }
}

/**
 * A priority queue bound to a plain Worker: the smallest priority number is dispatched
 * first, ties go to the earliest add.
 */
export class PriorityQueue<T> extends ExternalQueueBase<T> {
  constructor(worker: WorkerCore, storage: FacadeStorage, options?: QueueOptions) {
    super(worker, storage, options)
  }

  protected override get taskPriority(): boolean {
    return true
  }

  /**
   * Adds data at a priority (lower runs first) with no handle and no job id; see
   * Queue.push. False when the storage refuses it.
   */
  push(data: T, priority: number): boolean {
    return this.pushPayload(data, priority)
  }

  add(data: T, priority: number, options?: JobOptions): QueuedJob<T> | null {
    const { id, given } = this.newJobId(options)
    const cell = new JobCell<T>(data, id)
    if (!this.storeJobAtPriority(cell, priority, given ? id : "")) return null
    return new QueuedJob(cell)
  }

  addAll(items: Item<T>[]): GroupJobHandle {
    const membership = new GroupMembership({ kind: "void", size: items.length })
    for (const item of items) {
      const { id, given } = this.itemJobId(item)
      const cell = new JobCell<T>(item.data, id, membership)
      this.storeJobAtPriority(cell, item.priority ?? 0, given ? id : "")
    }
    return new GroupJob(membership)
  }
}

/** A priority queue bound to an ErrWorker. */
export class ErrPriorityQueue<T> extends ExternalQueueBase<T> {
  constructor(worker: WorkerCore, storage: FacadeStorage, options?: QueueOptions) {
    super(worker, storage, options)
  }

  protected override get taskPriority(): boolean {
    return true
  }

  /**
   * Adds data at a priority (lower runs first) with no handle and no job id; see
   * Queue.push. False when the storage refuses it.
   */
  push(data: T, priority: number): boolean {
    return this.pushPayload(data, priority)
  }

  add(data: T, priority: number, options?: JobOptions): QueuedErrJob<T> | null {
    const { id, given } = this.newJobId(options)
    const cell = new JobCell<T>(data, id)
    if (!this.storeJobAtPriority(cell, priority, given ? id : "")) return null
    return new QueuedErrJob(cell)
  }

  addAll(items: Item<T>[]): ErrGroupJobHandle {
    const membership = new GroupMembership({ kind: "err", size: items.length })
    for (const item of items) {
      const { id, given } = this.itemJobId(item)
      const cell = new JobCell<T>(item.data, id, membership)
      this.storeJobAtPriority(cell, item.priority ?? 0, given ? id : "")
    }
    return new ErrGroupJob(membership)
  }
}

/** A priority queue bound to a ResultWorker. */
export class ResultPriorityQueue<T, R> extends ExternalQueueBase<T> {
  constructor(worker: WorkerCore, storage: FacadeStorage, options?: QueueOptions) {
    super(worker, storage, options)
  }

  protected override get taskPriority(): boolean {
    return true
  }

  /**
   * Adds data at a priority (lower runs first) with no handle and no job id; see
   * Queue.push. False when the storage refuses it.
   */
  push(data: T, priority: number): boolean {
    return this.pushPayload(data, priority)
  }

  add(data: T, priority: number, options?: JobOptions): QueuedResultJob<T, R> | null {
    const { id, given } = this.newJobId(options)
    const cell = new JobCell<T, R>(data, id)
    if (!this.storeJobAtPriority(cell, priority, given ? id : "")) return null
    return new QueuedResultJob<T, R>(cell as JobCell<T, R>)
  }

  addAll(items: Item<T>[]): ResultGroupJobHandle<R> {
    const membership = new GroupMembership({ kind: "result", size: items.length })
    for (const item of items) {
      const { id, given } = this.itemJobId(item)
      const cell = new JobCell<T, R>(item.data, id, membership)
      this.storeJobAtPriority(cell, item.priority ?? 0, given ? id : "")
    }
    return new ResultGroupJob<R>(membership)
  }
}

/** Built-in FIFO storage for bindQueue, exported for custom bindings and tests. */
export function newMemoryQueue(): MemoryQueue<JobCell> {
  return new MemoryQueue<JobCell>()
}

/** Built-in priority storage for bindPriorityQueue. */
export function newMemoryPriorityQueue(): MemoryPriorityQueue<JobCell> {
  return new MemoryPriorityQueue<JobCell>()
}

export type { IQueue, IPriorityQueue }
