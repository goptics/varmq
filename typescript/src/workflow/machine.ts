import type { JobState, TaskEnd, TaskPlan, WorkflowPlan, WorkflowState } from "./types.ts"

export interface Effect {
  push?: string
  undo?: boolean
  end?: WorkflowState
}

/** What a durable store keeps of a machine besides its tasks (WorkflowMachine.hydrate). */
export interface MachineState {
  state: WorkflowState
  failFast: boolean
  undoOnCancel: boolean
  failed: boolean
  cancelled: boolean
}

export interface MachineTask {
  plan: TaskPlan
  state: JobState
  open: number
  reason: string
  result?: string
  undoState: JobState | ""
  undoOpen: number
  undoReason: string
  // Unix ms, 0 when not reached.
  enqueued: number
  started: number
  finished: number
  undoEnqueued: number
  undoStarted: number
  undoFinished: number
}

const active = (s: JobState | ""): boolean => s === "pending" || s === "processing"

// Pure: no I/O, no clock. The store sets `at` (Unix ms) before finish and cancel.
// Walks go in `order`, so effects are deterministic.
export class WorkflowMachine {
  state: WorkflowState = "running"
  readonly tasks = new Map<string, MachineTask>()
  // Add order is topological.
  readonly order: string[] = []
  readonly failFast: boolean
  // The plan's value until cancel overrides it.
  undoOnCancel: boolean
  at = 0

  private readonly next = new Map<string, string[]>()
  // An unabsorbed failure happened before any cancel.
  #failed = false
  #cancelled = false

  // Pushes of submit: roots start pending, others wait on every dependency.
  readonly roots: Effect[] = []

  constructor(plan: WorkflowPlan) {
    this.failFast = plan.failFast
    this.undoOnCancel = plan.undoOnCancel
    for (const tp of plan.tasks) {
      const t: MachineTask = {
        plan: tp,
        state: tp.deps.length > 0 ? "waiting" : "pending",
        open: tp.deps.length,
        reason: "",
        undoState: "",
        undoOpen: 0,
        undoReason: "",
        enqueued: 0,
        started: 0,
        finished: 0,
        undoEnqueued: 0,
        undoStarted: 0,
        undoFinished: 0,
      }
      if (t.open === 0) this.roots.push({ push: tp.name })
      this.tasks.set(tp.name, t)
      this.order.push(tp.name)
      for (const d of tp.deps) {
        const list = this.next.get(d)
        if (list) list.push(tp.name)
        else this.next.set(d, [tp.name])
      }
    }
  }

  /**
   * Rebuilds a machine from stored state, for a durable store: `tasks` in Add
   * order, each with its `plan` (deps, always, undo). The task objects are used
   * as given and change in place. `roots` is empty: the roots were pushed at submit.
   */
  static hydrate(s: MachineState, tasks: MachineTask[]): WorkflowMachine {
    const m = new WorkflowMachine({ id: "", hash: "", failFast: s.failFast, undoOnCancel: s.undoOnCancel, tasks: tasks.map((t) => t.plan) })
    for (const t of tasks) m.tasks.set(t.plan.name, t)
    m.roots.length = 0
    m.state = s.state
    m.#failed = s.failed
    m.#cancelled = s.cancelled
    return m
  }

  /** An unabsorbed failure happened before any cancel. Stored by durable stores. */
  get failed(): boolean {
    return this.#failed
  }

  /** cancel ran. Stored by durable stores. */
  get cancelled(): boolean {
    return this.#cancelled
  }

  private task(name: string): MachineTask {
    return this.tasks.get(name)!
  }

  // A finish for a task not pending or processing, or for an ended workflow, does nothing:
  // re-sends and late finishes are safe.
  finish(e: TaskEnd): Effect[] {
    const t = this.tasks.get(e.task)
    if (!t) throw new Error(`varmq: workflow "${e.workflow}" has no task "${e.task}"`)
    if (e.outcome !== "completed" && e.outcome !== "failed" && e.outcome !== "cancelled") {
      throw new Error(`varmq: workflow "${e.workflow}" task "${e.task}": unknown outcome "${String(e.outcome)}"`)
    }
    if (e.undo) return this.finishUndo(t, e)
    if (this.state !== "running" || !active(t.state)) return []

    t.reason = e.reason ?? ""
    t.result = e.result
    t.finished = this.at
    const push = new Set<string>()
    if (e.outcome === "completed") {
      t.state = "completed"
      for (const d of this.next.get(e.task) ?? []) this.release(d, push)
      return this.settle(push)
    }

    t.state = e.outcome === "cancelled" ? "cancelled" : "failed"
    // After cancel, ends (pre-run cancels included) are not failures.
    if (!this.#cancelled && !this.absorbed(e.task)) {
      if (this.failFast && !this.#failed) this.failFastFrom(e.task, push)
      this.#failed = true
    }
    this.drop(e.task, push)
    return this.settle(push)
  }

  // Pending tasks stay: the pre-run check finishes them as cancelled. `undo` is the effective value.
  cancel(undo: boolean): Effect[] {
    if (this.state !== "running" || this.#cancelled) return []
    this.#cancelled = true
    this.undoOnCancel = undo
    for (const name of this.order) {
      const t = this.task(name)
      if (t.state === "waiting") {
        t.state = "cancelled"
        t.finished = this.at
      }
    }
    return this.settle(new Set())
  }

  // Pre-run check. Once failFast fired, only Always tasks start.
  runnable(task: string, undo: boolean): boolean {
    const t = this.tasks.get(task)
    if (!t) return false
    if (undo) return this.state === "compensating" && t.undoState === "pending"
    const stopped = this.failFast && this.#failed && !t.plan.always
    return this.state === "running" && !this.#cancelled && !stopped && t.state === "pending"
  }

  private finishUndo(t: MachineTask, e: TaskEnd): Effect[] {
    if (this.state !== "compensating" || !active(t.undoState)) return []
    t.undoState = "failed"
    t.undoReason = e.reason ?? ""
    t.undoFinished = this.at
    if (e.outcome === "completed") {
      t.undoState = "completed"
      t.undoReason = ""
    }
    const push = new Set<string>()
    const up = this.reach(e.task, true)
    for (const name of this.order) {
      const x = this.task(name)
      if (!up.has(name) || x.undoState !== "waiting") continue
      x.undoOpen--
      if (x.undoOpen === 0) {
        x.undoState = "pending"
        push.add(name)
      }
    }
    const fx = this.emit(push, true)

    let failed = false
    for (const name of this.order) {
      switch (this.task(name).undoState) {
        case "waiting":
        case "pending":
        case "processing":
          return fx
        case "failed":
          failed = true
      }
    }
    return this.end(fx, failed ? "compensation_failed" : "compensated")
  }

  private release(name: string, push: Set<string>): void {
    const t = this.task(name)
    if (t.state !== "waiting") return
    t.open--
    if (t.open === 0) {
      t.state = "pending"
      push.add(name)
    }
  }

  // Always dependents count the failure as ended, others are cancelled, transitively.
  // Explicit stack, so long chains cannot overflow.
  private drop(name: string, push: Set<string>): void {
    const stack = [name]
    while (stack.length > 0) {
      for (const d of this.next.get(stack.pop()!) ?? []) {
        const t = this.task(d)
        if (t.state !== "waiting") continue
        if (t.plan.always) {
          this.release(d, push)
          continue
        }
        t.state = "cancelled"
        t.finished = this.at
        stack.push(d)
      }
    }
  }

  private absorbed(name: string): boolean {
    const next = this.next.get(name) ?? []
    return next.length > 0 && next.every((d) => this.task(d).plan.always)
  }

  private failFastFrom(failed: string, push: Set<string>): void {
    const keep = new Set<string>()
    for (const d of this.next.get(failed) ?? []) if (this.task(d).plan.always) keep.add(d)
    const cancelled: string[] = []
    for (const name of this.order) {
      const t = this.task(name)
      if (t.state === "waiting" && !keep.has(name)) {
        t.state = "cancelled"
        t.finished = this.at
        cancelled.push(name)
      }
    }
    for (const name of cancelled) this.drop(name, push)
  }

  private reach(name: string, up: boolean): Set<string> {
    const seen = new Set<string>()
    const stack = [name]
    while (stack.length > 0) {
      const n = stack.pop()!
      const edges = up ? this.task(n).plan.deps : (this.next.get(n) ?? [])
      for (const m of edges) {
        if (!seen.has(m)) {
          seen.add(m)
          stack.push(m)
        }
      }
    }
    return seen
  }

  private settle(push: Set<string>): Effect[] {
    const fx = this.emit(push, false)
    for (const name of this.order) {
      const s = this.task(name).state
      if (s === "waiting" || s === "pending" || s === "processing") return fx
    }
    // A failure before cancel keeps its compensation; cancel alone compensates only when asked.
    if (this.#failed || (this.#cancelled && this.undoOnCancel)) {
      const undos = this.compensate()
      if (undos.length > 0) {
        this.state = "compensating"
        return [...fx, ...undos]
      }
    }
    if (this.#failed) return this.end(fx, "failed")
    if (this.#cancelled) return this.end(fx, "cancelled")
    return this.end(fx, "completed")
  }

  // Marks the undo of each completed task waiting on the undos of its completed descendants
  // (saga order). Returns the undos ready now.
  private compensate(): Effect[] {
    const push = new Set<string>()
    for (const name of this.order) {
      const t = this.task(name)
      if (t.state !== "completed" || !t.plan.undo) continue
      t.undoState = "waiting"
      t.undoOpen = 0
      for (const d of this.reach(name, false)) {
        const dt = this.task(d)
        if (dt.state === "completed" && dt.plan.undo) t.undoOpen++
      }
      if (t.undoOpen === 0) {
        t.undoState = "pending"
        push.add(name)
      }
    }
    return this.emit(push, true)
  }

  private end(fx: Effect[], state: WorkflowState): Effect[] {
    this.state = state
    return [...fx, { end: state }]
  }

  private emit(push: Set<string>, undo: boolean): Effect[] {
    const fx: Effect[] = []
    if (push.size === 0) return fx // skips an O(n) scan per finish
    for (const name of this.order) if (push.has(name)) fx.push({ push: name, undo })
    return fx
  }
}
