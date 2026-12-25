import { MockPersistentQueue } from "./helpers.ts"
import { memoryScope } from "../src/workflow/memory-store.ts"
import type { WorkflowStore } from "../src/workflow/store.ts"
import type {
  MemoryTarget,
  MemoryTaskItem,
  TaskQueue,
  TaskTag,
  WorkflowItem,
  WorkflowRecord,
} from "../src/workflow/types.ts"
import { NoResultError, WorkflowNotFoundError } from "../src/errors.ts"

export class Clock {
  constructor(public t = 1_000_000) {}
  now = (): number => this.t
  advance(ms: number): void {
    this.t += ms
  }
}

export class FakeJob<T> implements MemoryTaskItem {
  closed = false
  constructor(
    readonly id: string,
    readonly tag: TaskTag,
    readonly data: T,
  ) {}
  taskTag(): TaskTag {
    return this.tag
  }
  close(): void {
    this.closed = true
  }
}

/** An in-memory queue as a workflow target: stores once per job id; can refuse. */
export class FakeMemQueue<T> implements TaskQueue<T> {
  readonly jobs: { job: FakeJob<T>; prio: number }[] = []
  refuse = false
  capacity = Infinity
  readonly target: MemoryTarget

  constructor(
    readonly id: string,
    readonly priority = false,
  ) {
    this.target = {
      queueId: id,
      push: (item, prio) => {
        const job = item as FakeJob<T>
        if (this.refuse || this.jobs.some((j) => j.job.id === job.id)) return false
        this.jobs.push({ job, prio })
        return true
      },
    }
  }

  get len(): number {
    return this.jobs.length
  }

  take(): FakeJob<T> | undefined {
    return this.jobs.shift()?.job
  }

  workflowItem(data: T): WorkflowItem {
    return {
      target: { queueId: this.id, queue: this.target, scope: memoryScope(), priority: this.priority },
      build: (jobId, tag) => new FakeJob(jobId, { ...tag }, data),
    }
  }
}

/** A durable queue as a workflow target: builds the JSON envelope. */
export class FakeDurableQueue<T> implements TaskQueue<T> {
  readonly storage = { name: "storage" }
  constructor(
    readonly id: string,
    readonly scope: string,
    readonly priority = false,
  ) {}

  workflowItem(data: T): WorkflowItem {
    return {
      target: { queueId: this.id, queue: this.storage, scope: this.scope, priority: this.priority },
      build: (jobId, tag) =>
        JSON.stringify({
          id: jobId,
          status: "Created",
          data,
          enqueued_at: Date.now(),
          wf: tag.wf,
          task: tag.task,
          ...(tag.undo ? { undo: true } : {}),
        }),
    }
  }
}

/** A WorkflowStore that only names its scope. */
export class FakeStore implements WorkflowStore {
  submitted: unknown[] = []
  constructor(readonly scope: string = memoryScope()) {}
  scopeId(): string {
    return this.scope
  }
  async submit(plan: unknown): Promise<void> {
    this.submitted.push(plan)
  }
  async cancel(): Promise<void> {}
  async runnable(): Promise<boolean> {
    return true
  }
  async depResult(): Promise<string> {
    throw new NoResultError()
  }
  async record(id: string): Promise<WorkflowRecord> {
    throw new WorkflowNotFoundError(id)
  }
  async finishTask(): Promise<{ pushed: string[]; ok: boolean }> {
    return { pushed: [], ok: true }
  }
}

/** A durable mock queue that names its queue and storage scope (what workflow tasks need of storage). */
export class ScopedStorage extends MockPersistentQueue {
  /** How many times the queue itself was asked to acknowledge. */
  acks = 0
  constructor(
    readonly id: string,
    readonly scope: string,
  ) {
    super()
  }
  queueId(): string {
    return this.id
  }
  scopeId(): string {
    return this.scope
  }
  override acknowledge(ackId: string): Promise<boolean> {
    this.acks++
    return super.acknowledge(ackId)
  }
}
