import { NoResultError } from "../errors.ts"
import type { Job } from "../job/handles.ts"
import type { WorkflowStore } from "./store.ts"
import type { TaskRecord, TaskTag } from "./types.ts"

/** A workflow task's view of its workflow. Build it with `TaskContext.from(job)`. */
export class TaskContext {
  /** The workflow task `job` runs, undefined when it is not one. An undo job gets a context too, with `undo` set. */
  static from<T>(job: Job<T>): TaskContext | undefined {
    const tag = (job as { taskTag?: () => TaskTag | undefined }).taskTag?.()
    if (!tag) return undefined
    return new TaskContext(tag.wf, tag.task, tag.undo === true, tag.store as WorkflowStore | undefined)
  }

  private tasks?: Map<string, TaskRecord>

  constructor(
    readonly workflowId: string,
    readonly name: string,
    /** The task's undo job, not the task. */
    readonly undo: boolean,
    private readonly store?: WorkflowStore,
  ) {}

  // Reads the store once; a failed fetch is not cached.
  private async deps(): Promise<{ deps: string[]; tasks: Map<string, TaskRecord> }> {
    if (!this.tasks) {
      if (!this.store) throw new NoResultError()
      const r = await this.store.record(this.workflowId)
      this.tasks = new Map(r.tasks.map((t) => [t.name, t]))
    }
    const self = this.tasks.get(this.name)
    if (!self) throw new NoResultError()
    return { deps: self.deps ?? [], tasks: this.tasks }
  }

  /**
   * `dep`'s result parsed from JSON. Throws NoResultError when `dep` is not a dependency
   * (an undo may read its own task) or left no result, DepFailedError when it failed or was cancelled.
   */
  async result<T = unknown>(dep: string): Promise<T> {
    const { deps } = await this.deps()
    if (!deps.includes(dep) && !(this.undo && dep === this.name)) throw new NoResultError()
    return JSON.parse(await this.store!.depResult(this.workflowId, dep)) as T
  }

  /** Whether `dep`, one of this task's dependencies, failed or was cancelled. False for a non-dependency or an unreadable record. */
  async failed(dep: string): Promise<boolean> {
    let info
    try {
      info = await this.deps()
    } catch {
      return false
    }
    if (!info.deps.includes(dep)) return false
    const st = info.tasks.get(dep)?.state
    return st === "failed" || st === "cancelled"
  }
}
