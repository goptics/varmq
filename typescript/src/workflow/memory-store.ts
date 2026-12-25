import {
  DepFailedError,
  NoResultError,
  ResultTooLargeError,
  ScopeMismatchError,
  WorkflowExistsError,
  WorkflowNotFoundError,
} from "../errors.ts"
import { jsonByteLength, remoteResultLimit } from "../job/job.ts"
import { getInstanceId } from "../inspection/instance.ts"
import { registerMemWorkflowStore } from "../inspection/registry.ts"
import { type Effect, WorkflowMachine } from "./machine.ts"
import type { WorkflowCounter, WorkflowInspector, WorkflowKey, WorkflowKeyLister, WorkflowStore } from "./store.ts"
import type {
  MemoryTarget,
  MemoryTaskItem,
  TaskEnd,
  TaskRecord,
  WorkflowPlan,
  WorkflowRecord,
  WorkflowState,
} from "./types.ts"

/** The scope id of every in-memory queue of this process: "memory:<instance id>". */
export const memoryScope = (): string => `memory:${getInstanceId()}`

/** A state-filtered listing scans at most this many workflows past the page. */
export const maxWorkflowsOffset = 10000

export const refusedPromotion = "queue refused promotion"

const dayMs = 24 * 60 * 60 * 1000

export interface MemoryWorkflowStoreOptions {
  /** Caps a task result at n bytes (default 64 KiB). A bigger one fails the task with ResultTooLargeError. */
  resultLimit?: number
  /** How long an ended workflow is kept, in ms (default 7 days). Running ones are kept until they end. */
  retentionMs?: number
  /** The clock in Unix ms; tests inject a fake. */
  now?: () => number
}

interface MemWorkflow {
  id: string
  hash: string
  m: WorkflowMachine
  // Unix ms; never below the previous submit's, so `order` stays sorted.
  created: number
  // Unix ms; 0 while running or compensating.
  finished: number
  gone: boolean
}

interface MemPush {
  w: MemWorkflow
  task: string
  undo: boolean
  target: MemoryTarget
  item: MemoryTaskItem
  prio: number
}

const isTarget = (q: unknown): q is MemoryTarget =>
  typeof q === "object" && q !== null && typeof (q as MemoryTarget).push === "function"

const isItem = (v: unknown): v is MemoryTaskItem =>
  typeof v === "object" && v !== null && typeof (v as MemoryTaskItem).taskTag === "function"

/**
 * The workflow store of in-memory queues: lost on exit like the queues. A workflow's
 * queues use the store it was submitted to.
 */
export class MemoryWorkflowStore implements WorkflowStore, WorkflowInspector, WorkflowKeyLister, WorkflowCounter {
  private readonly resultLimit: number
  private readonly retentionMs: number
  private readonly now: () => number
  private readonly wfs = new Map<string, MemWorkflow>()
  // Submit order; swept ones stay until compacted.
  private order: MemWorkflow[] = []
  private ended: MemWorkflow[] = []
  private gone = 0

  constructor(options: MemoryWorkflowStoreOptions = {}) {
    this.resultLimit = options.resultLimit ?? remoteResultLimit
    this.retentionMs = options.retentionMs ?? 7 * dayMs
    this.now = options.now ?? Date.now
    registerMemWorkflowStore(this)
  }

  scopeId(): string {
    return memoryScope()
  }

  /** Byte limit a task's result is checked against. An undo's result is dropped. */
  get resultLimitBytes(): number {
    return this.resultLimit
  }

  async submit(plan: WorkflowPlan): Promise<void> {
    memPlanCheck(plan)
    this.sweep()
    const have = this.wfs.get(plan.id)
    if (have) {
      if (have.hash === plan.hash) return
      throw new WorkflowExistsError(plan.id)
    }

    for (const tp of plan.tasks) {
      ;(tp.item as MemoryTaskItem).taskTag()!.store = this
      if (tp.undo) (tp.undo.item as MemoryTaskItem).taskTag()!.store = this
    }
    const m = new WorkflowMachine(plan)
    let created = this.now()
    const last = this.order[this.order.length - 1]
    if (last) created = Math.max(created, last.created) // the wall clock may step back
    const w: MemWorkflow = { id: plan.id, hash: plan.hash, m, created, finished: 0, gone: false }
    this.wfs.set(plan.id, w)
    this.order.push(w)
    this.push(this.effects(w, m.roots))
  }

  async finishTask(_queueId: string, _ackId: string, end: TaskEnd): Promise<{ pushed: string[]; ok: boolean }> {
    try {
      this.finish(end)
      return { pushed: [], ok: true }
    } catch {
      return { pushed: [], ok: false }
    }
  }

  /**
   * Records a task's (or undo's) outcome and pushes what it releases. Synchronous and idempotent.
   * Only a completed task keeps a result; one over the limit fails with ResultTooLargeError.
   */
  finish(end: TaskEnd): void {
    const e: TaskEnd = { ...end }
    if (e.outcome !== "completed" || e.undo) {
      e.result = undefined
    } else if (e.result !== undefined && jsonByteLength(e.result) > this.resultLimit) {
      e.outcome = "failed"
      e.reason = new ResultTooLargeError().message
      e.result = undefined
    }

    const w = this.get(e.workflow)
    w.m.at = this.now()
    const fx = w.m.finish(e)
    this.push(this.effects(w, fx))
  }

  async cancel(id: string, undo?: boolean): Promise<void> {
    const w = this.get(id)
    w.m.at = this.now()
    this.push(this.effects(w, w.m.cancel(undo ?? w.m.undoOnCancel)))
  }

  async runnable(workflowId: string, task: string, undo: boolean): Promise<boolean> {
    const w = this.get(workflowId)
    const ok = w.m.runnable(task, undo)
    const t = w.m.tasks.get(task)
    if (ok && t) {
      if (undo) t.undoStarted = this.now()
      else t.started = this.now()
    }
    return ok
  }

  async depResult(workflowId: string, task: string): Promise<string> {
    const w = this.get(workflowId)
    const t = w.m.tasks.get(task)
    if (t && (t.state === "failed" || t.state === "cancelled")) throw new DepFailedError()
    if (!t || t.state !== "completed" || !t.result) throw new NoResultError()
    return t.result
  }

  async record(id: string): Promise<WorkflowRecord> {
    return this.recordOf(this.get(id))
  }

  async workflows(state: WorkflowState | "", offset: number, limit: number): Promise<WorkflowRecord[]> {
    return this.list(state, offset, limit).map((w) => this.recordOf(w))
  }

  async workflowKeys(state: WorkflowState | "", offset: number, limit: number): Promise<WorkflowKey[]> {
    return this.list(state, offset, limit).map((w) => ({ id: w.id, createdAt: w.created }))
  }

  async workflowCounts(): Promise<Partial<Record<WorkflowState, number>>> {
    const out: Partial<Record<WorkflowState, number>> = {}
    for (const w of this.order) if (!w.gone) out[w.m.state] = (out[w.m.state] ?? 0) + 1
    return out
  }

  private get(id: string): MemWorkflow {
    const w = this.wfs.get(id)
    if (!w) throw new WorkflowNotFoundError(id)
    return w
  }

  private sweep(): void {
    const cut = this.now() - this.retentionMs
    let n = 0
    for (; n < this.ended.length && this.ended[n]!.finished <= cut; n++) {
      const w = this.ended[n]!
      this.wfs.delete(w.id)
      w.gone = true
    }
    this.ended = this.ended.slice(n)
    this.gone += n
    if (this.gone > this.order.length / 2) {
      this.order = this.order.filter((w) => !w.gone)
      this.gone = 0
    }
  }

  private effects(w: MemWorkflow, fx: Effect[]): MemPush[] {
    const out: MemPush[] = []
    const now = this.now()
    for (const e of fx) {
      if (e.end) {
        w.finished = Math.max(now, w.created) // a clamped created never ends after its finish
        this.ended.push(w)
      }
      if (e.push === undefined) continue

      const t = w.m.tasks.get(e.push)!
      if (e.undo) t.undoEnqueued = now
      else t.enqueued = now
      const tp = t.plan
      out.push(
        e.undo
          ? { w, task: e.push, undo: true, target: tp.undo!.queue as MemoryTarget, item: tp.undo!.item as MemoryTaskItem, prio: 0 }
          : { w, task: e.push, undo: false, target: tp.queue as MemoryTarget, item: tp.item as MemoryTaskItem, prio: tp.priority },
      )
    }
    return out
  }

  // Pushes run after the state moved, so a push that wakes a worker may re-enter the store.
  // A refused or throwing push fails its task and closes the job; the effects of that run too.
  private push(work: MemPush[]): void {
    while (work.length > 0) {
      const p = work.shift()!
      let ok = false
      try {
        ok = p.target.push(p.item, p.prio)
      } catch {
        // a throwing push is a refusal: never strand the task pending
      }
      if (ok) continue

      p.w.m.at = this.now()
      const t = p.w.m.tasks.get(p.task)!
      if (p.undo) t.undoEnqueued = 0 // never reached its queue
      else t.enqueued = 0
      const fx = p.w.m.finish({
        workflow: p.w.id,
        task: p.task,
        outcome: "failed",
        reason: refusedPromotion,
        undo: p.undo,
      })
      work.push(...this.effects(p.w, fx))
      // After the finish, so a close that reports the task finds it ended.
      p.item.close()
    }
  }

  // GET /workflows order: createdAt newest first, then id.
  private list(state: WorkflowState | "", offset: number, limit: number): MemWorkflow[] {
    offset = Math.max(offset, 0)
    limit = Math.max(limit, 0)
    const want = offset + Math.min(limit, Number.MAX_SAFE_INTEGER - offset)
    const out: MemWorkflow[] = []

    for (let i = this.order.length - 1; i >= 0; i--) {
      const scanned = this.order.length - 1 - i
      if (state !== "" && scanned - limit >= maxWorkflowsOffset) break
      const w = this.order[i]!
      if (w.gone || (state !== "" && w.m.state !== state)) continue
      // Submit order is createdAt order: past want, only the last one's ties may still sort into the page.
      if (out.length >= want && (want === 0 || w.created !== out[out.length - 1]!.created)) break
      out.push(w)
    }

    out.sort((a, b) => b.created - a.created || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    return out.slice(Math.min(offset, out.length), Math.min(want, out.length))
  }

  private recordOf(w: MemWorkflow): WorkflowRecord {
    const m = w.m
    const r: WorkflowRecord = {
      id: w.id,
      state: m.state,
      createdAt: w.created,
      finishedAt: w.finished,
      undoOnCancel: m.undoOnCancel,
      tasks: [],
    }
    for (const name of m.order) {
      const t = m.tasks.get(name)!
      const tr: TaskRecord = {
        name,
        state: t.state,
        deps: [...t.plan.deps],
        queueId: t.plan.queueId,
        jobId: t.plan.jobId,
        always: t.plan.always,
        reason: t.reason,
        resultSize: t.result ? jsonByteLength(t.result) : 0,
        enqueuedAt: t.enqueued,
        startedAt: t.started,
        finishedAt: t.finished,
      }
      const u = t.plan.undo
      if (u) {
        tr.undo = {
          name,
          state: t.undoState === "" ? "waiting" : t.undoState,
          queueId: u.queueId,
          jobId: u.jobId,
          reason: t.undoReason,
          enqueuedAt: t.undoEnqueued,
          startedAt: t.undoStarted,
          finishedAt: t.undoFinished,
        }
      }
      r.tasks.push(tr)
    }
    return r
  }
}

function memPlanCheck(p: WorkflowPlan): void {
  const check = (name: string, queueId: string, q: unknown, item: unknown): void => {
    if (!isTarget(q) || !isItem(item) || !item.taskTag()) {
      throw new ScopeMismatchError(`task "${name}" queue ${queueId} is not in-memory`)
    }
  }
  if (p.tasks.length === 0) throw new Error(`varmq: workflow ${p.id} has no tasks`)
  for (const tp of p.tasks) {
    check(tp.name, tp.queueId, tp.queue, tp.item)
    if (tp.undo) check(`${tp.name} undo`, tp.undo.queueId, tp.undo.queue, tp.undo.item)
  }
}
