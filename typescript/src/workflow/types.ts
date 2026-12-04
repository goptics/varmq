/** Where a workflow task (or any stored job) is in its life. */
export type JobState = "pending" | "processing" | "completed" | "failed" | "waiting" | "cancelled"

/** How a workflow task ended. */
export type Outcome = "completed" | "failed" | "cancelled"

/** Where a workflow is in its life. */
export type WorkflowState =
  | "running"
  | "completed"
  | "failed"
  | "compensating"
  | "compensated"
  | "compensation_failed"
  | "cancelled"

/** The ID prefix of every workflow task job; plain adds may not use it. */
export const wfIdPrefix = "wf:"

/** Identifies a job as a workflow task (or its undo). `store` is bound by an in-memory store at submit. */
export interface TaskTag {
  wf: string
  task: string
  undo?: boolean
  store?: unknown
  /** Storage scope of a durable task; absent for an in-memory one. */
  scope?: string
}

export interface TaskTarget {
  queueId: string
  /** TaskPlan.queue: a MemoryTarget, or the durable storage object. */
  queue: unknown
  scope: string
  priority: boolean
}

/** A job bound for a queue, made by TaskQueue.workflowItem. `build` may throw; it runs at plan time. */
export interface WorkflowItem {
  target: TaskTarget
  build(jobId: string, tag: TaskTag): unknown
}

/** A queue handle a workflow task targets. T is the job data type, so `workflow.add` checks queue and data together. */
export interface TaskQueue<T> {
  workflowItem(data: T): WorkflowItem
}

/** An in-memory queue as TaskPlan.queue: the in-memory store pushes promoted jobs through it. */
export interface MemoryTarget {
  queueId: string
  /** Stores the job once per id (FIFO ignores priority). False when refused. Must not throw: the store counts a throw as a refusal. */
  push(item: unknown, priority: number): boolean
}

export interface MemoryTaskItem {
  taskTag(): TaskTag | undefined
  /** Closes the job so its waiters release (a refused push). */
  close(): void
}

/** One node of a plan. `item` and `queue` are opaque: each store asserts its own types. */
export interface TaskPlan {
  name: string
  jobId: string
  queueId: string
  queue?: unknown
  priority: number
  hasPriority: boolean
  deps: string[]
  always: boolean
  item?: unknown
  undo?: UndoPlan
}

/** A task's compensation job. A priority queue's undo is pushed at priority 0. */
export interface UndoPlan {
  jobId: string
  queueId: string
  queue?: unknown
  item?: unknown
}

export interface WorkflowPlan {
  id: string
  failFast: boolean
  undoOnCancel: boolean
  tasks: TaskPlan[]
  /** Hex SHA-256 of the plan shape. */
  hash: string
}

/** How a task (or its undo) ended. `result` is the JSON text of a completed task. */
export interface TaskEnd {
  workflow: string
  task: string
  outcome: Outcome
  reason?: string
  result?: string
  undo?: boolean
}

/**
 * A task as storage holds it. Times are Unix ms on the storage's clock, 0
 * when not reached or not kept.
 */
export interface TaskRecord {
  name: string
  state: JobState
  deps?: string[]
  queueId: string
  jobId: string
  always?: boolean
  reason?: string
  resultSize?: number
  enqueuedAt?: number
  startedAt?: number
  finishedAt?: number
  undo?: TaskRecord
}

/** A workflow as storage holds it. Times are Unix ms. */
export interface WorkflowRecord {
  id: string
  state: WorkflowState
  createdAt: number
  finishedAt?: number
  /** The plan's value, or the override a cancel gave. */
  undoOnCancel: boolean
  tasks: TaskRecord[]
}

export interface WorkflowOptions {
  /** `[A-Za-z0-9_.-]{1,128}`, not "index". Submit is idempotent per id. Generated when omitted. */
  id?: string
  /** Cancel every waiting task at the first unabsorbed failure. */
  failFast?: boolean
  /** Whether cancel runs undos (default true). */
  undoOnCancel?: boolean
  /** Poll interval of wait() in ms (default 50). */
  pollMs?: number
}
