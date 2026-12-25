import { WorkflowSubmittedError } from "../errors.ts"
import type { TaskQueue, WorkflowItem } from "./types.ts"

export interface TaskHost {
  readonly id: string
  readonly submitted: boolean
  readonly errs: Error[]
}

export interface UndoSpec {
  item?: WorkflowItem
  err?: Error
  data: unknown
}

export const validName = (s: string, max: number): boolean => s.length <= max && /^[A-Za-z0-9_.-]+$/.test(s)

/** One named job of a Workflow. Its methods return the same task. */
export class WorkflowTask {
  /** @internal */ item?: WorkflowItem
  /** @internal The queue can't take it. */ err?: Error
  /** @internal */ deps: WorkflowTask[] = []
  /** @internal */ isAlways = false
  /** @internal */ prio?: number
  /** @internal */ undoSpec?: UndoSpec

  // Private so the .d.ts shows a private constructor; create() is stripped from it.
  private constructor(
    readonly name: string,
    readonly host: TaskHost,
    /** In the workflow's task list; -1 when not added. */
    readonly index: number,
    readonly data: unknown,
  ) {}

  /** @internal Builds a task; only Workflow.add calls it. */
  static create(name: string, host: TaskHost, index: number, data: unknown): WorkflowTask {
    return new WorkflowTask(name, host, index, data)
  }

  private usable(op: string): boolean {
    if (this.host.submitted) {
      this.host.errs.push(new WorkflowSubmittedError(`task "${this.name}": ${op}`))
      return false
    }
    return this.index >= 0 // not added: add() recorded why
  }

  /** Waits for `deps`, which must be tasks of the same workflow added before this one. */
  after(...deps: WorkflowTask[]): this {
    if (!this.usable("after")) return this
    for (const d of deps) {
      if (!d || d.host !== this.host || d.index < 0) {
        this.host.errs.push(new Error(`varmq: task "${this.name}": after a task of another workflow`))
      } else if (d.index >= this.index) {
        this.host.errs.push(new Error(`varmq: task "${this.name}": after "${d.name}", which is not added before it`))
      } else if (!this.deps.includes(d)) {
        this.deps.push(d)
      }
    }
    return this
  }

  /** Runs even when a dependency failed or was cancelled (default: cancelled). */
  always(): this {
    if (this.usable("always")) this.isAlways = true
    return this
  }

  /** The compensation: a job with `data` for `queue`, queued only if this task completed and the workflow later failed. */
  undo<U>(queue: TaskQueue<U> | null | undefined, data: U): this {
    if (!this.usable("undo")) return this
    if (this.undoSpec) {
      this.host.errs.push(new Error(`varmq: task "${this.name}": undo set twice`))
      return this
    }
    const u: UndoSpec = { data }
    try {
      u.item = itemOf(queue, data)
    } catch (e) {
      u.err = e as Error
    }
    this.undoSpec = u
    return this
  }

  /** Priority on a priority queue. */
  priority(p: number): this {
    if (!this.usable("priority")) return this
    if (!Number.isSafeInteger(p)) {
      this.host.errs.push(new Error(`varmq: task "${this.name}": priority must be an integer`))
      return this
    }
    if (!this.err && this.item && !this.item.target?.priority) {
      this.host.errs.push(new Error(`varmq: task "${this.name}": priority on a FIFO queue`))
      return this
    }
    this.prio = p
    return this
  }
}

/** `data` as a job of `queue`. Throws when the queue can't take it. */
export function itemOf<T>(queue: TaskQueue<T> | null | undefined, data: T): WorkflowItem {
  if (!queue) throw new Error("varmq: missing queue")
  return queue.workflowItem(data)
}
