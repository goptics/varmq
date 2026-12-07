import { JobAlreadyClosedError, JobCancelledError, JobProcessingError, ResultTooLargeError } from "../errors.ts"
import { asError } from "../utils/error.ts"
import { pokeLocal } from "../workflow/registry.ts"
import { lookupWorkflowStore, type WorkflowStore } from "../workflow/store.ts"
import type { MemQueueInspector } from "../inspection/memory.ts"
import type { Outcome, TaskEnd, TaskTag } from "../workflow/types.ts"
import { taskJobId, validTaskName, validWorkflowId } from "../workflow/workflow.ts"
import type { JobStatus } from "../types.ts"
import type { IPersistentQueue } from "../storage/interfaces.ts"
import type { StoredJobEnvelope } from "../storage/contract-types.ts"

/** Reports a group member's events to the group's shared collectors. */
export interface GroupHooks {
  /** Counts the member off; the group waits on every member being closed. */
  onClosed(): void
  onResult(jobId: string, data: unknown): void
  onError(jobId: string, error: Error): void
}

/**
 * Internal job envelope: a status state machine (Created -> Queued -> Processing ->
 * Finished -> Closed), a release latch, an optional ack reference and result/error slots
 * shared with a group. Close is allowed from every state but Processing.
 */
// Fields most jobs never use. Kept off JobCell so a queued job stays small: queued jobs
// survive young-generation GCs, and every field is copied on each one.
class JobExt {
  context: AbortController | null = null
  abortReason: unknown = undefined
  ack: { storage: IPersistentQueue; ackId: string } | null = null
  group: GroupHooks | null = null
  error: Error | null = null
  task: TaskTag | null = null // workflow task or undo
  taskEnd: { outcome: Outcome; reason?: string; result?: string } | null = null // unset until it ran
  taskResult: string | undefined = undefined
}

const RELEASED = 1
const ABORTED = 2
const HAS_RESULT = 4
const CANCEL_REQUESTED = 8
const CANCELLED_END = 16

export class JobCell<T = unknown, R = void> {
  readonly id: string
  private _data: T
  private _status: JobStatus = "Created"
  private _counter: MemQueueInspector | null = null // null for storage that counts its own
  private flags = 0
  private out: R | undefined = undefined
  private waiters: (() => void) | Array<() => void> | null = null
  private x: JobExt | null = null

  constructor(data: T, id: string, group?: GroupHooks) {
    this._data = data
    this.id = id
    if (group) this.ext().group = group
  }

  private ext(): JobExt {
    return (this.x ??= new JobExt())
  }

  private flag(bit: number, on: boolean): void {
    this.flags = on ? this.flags | bit : this.flags & ~bit
  }

  private get isReleased(): boolean {
    return (this.flags & RELEASED) !== 0
  }
  private get aborted(): boolean {
    return (this.flags & ABORTED) !== 0
  }
  private get hasResult(): boolean {
    return (this.flags & HAS_RESULT) !== 0
  }
  private set hasResult(on: boolean) {
    this.flag(HAS_RESULT, on)
  }
  private get _cancelRequested(): boolean {
    return (this.flags & CANCEL_REQUESTED) !== 0
  }
  private set _cancelRequested(on: boolean) {
    this.flag(CANCEL_REQUESTED, on)
  }
  private get cancelledEnd(): boolean {
    return (this.flags & CANCELLED_END) !== 0
  }
  private set cancelledEnd(on: boolean) {
    this.flag(CANCELLED_END, on)
  }
  private get _result(): R | undefined {
    return this.out
  }
  private set _result(v: R | undefined) {
    this.out = v
  }
  private get ack(): { storage: IPersistentQueue; ackId: string } | null {
    return this.x?.ack ?? null
  }
  private set ack(v: { storage: IPersistentQueue; ackId: string } | null) {
    if (v !== null || this.x) this.ext().ack = v
  }
  private get group(): GroupHooks | null {
    return this.x?.group ?? null
  }
  private get _error(): Error | null {
    return this.x?.error ?? null
  }
  private set _error(v: Error | null) {
    if (v !== null || this.x) this.ext().error = v
  }
  private get task(): TaskTag | null {
    return this.x?.task ?? null
  }
  private set task(v: TaskTag | null) {
    if (v !== null || this.x) this.ext().task = v
  }
  private get taskEnd(): { outcome: Outcome; reason?: string; result?: string } | null {
    return this.x?.taskEnd ?? null
  }
  private set taskEnd(v: { outcome: Outcome; reason?: string; result?: string } | null) {
    if (v !== null || this.x) this.ext().taskEnd = v
  }
  private get taskResult(): string | undefined {
    return this.x?.taskResult
  }
  private set taskResult(v: string | undefined) {
    if (v !== undefined || this.x) this.ext().taskResult = v
  }

  get data(): T {
    return this._data
  }

  get counter(): MemQueueInspector | null {
    return this._counter
  }

  // The facade calls this before the job is stored.
  countedBy(m: MemQueueInspector | null): void {
    this._counter = m
  }

  get status(): JobStatus {
    return this._status
  }

  get error(): Error | null {
    return this._error
  }

  get result(): R | undefined {
    return this._result
  }

  get isClosed(): boolean {
    return this._status === "Closed"
  }

  get isProcessing(): boolean {
    return this._status === "Processing"
  }

  get released(): Promise<void> {
    if (this.isReleased) return Promise.resolve()
    return new Promise((resolve) => this.onRelease(resolve))
  }

  /** Runs fn once the job is released (at once if it already is). @internal */
  onRelease(fn: () => void): void {
    if (this.isReleased) return fn()
    const w = this.waiters
    if (w === null) this.waiters = fn
    else if (typeof w === "function") this.waiters = [w, fn]
    else w.push(fn)
  }

  // Created lazily: abort() builds a DOMException with a stack.
  get signal(): AbortSignal {
    const x = this.ext()
    if (!x.context) {
      x.context = new AbortController()
      if (this.aborted) x.context.abort(x.abortReason)
    }
    return x.context.signal
  }

  // touches the controller only if the signal was read
  private abort(reason?: unknown): void {
    if (this.aborted) return
    this.flags |= ABORTED
    if (reason !== undefined) this.ext().abortReason = reason
    this.x?.context?.abort(reason)
  }

  get cancelRequested(): boolean {
    return this._cancelRequested
  }

  get ackStorage(): IPersistentQueue | null {
    return this.ack?.storage ?? null
  }

  taskTag(): TaskTag | undefined {
    return this.task ?? undefined
  }

  // The store binds later: submit, or setAck for storage.
  setTask(tag: TaskTag): void {
    this.task = { ...tag }
  }

  // A durable task whose scope has no store: never run unchecked, never acked.
  get taskMissingStore(): boolean {
    return this.task !== null && missingStore(this.task)
  }

  skipTask(reason: string): void {
    if (this.task) this.taskEnd = { outcome: "cancelled", reason }
  }

  succeedTask(): void {
    if (this.task) this.taskEnd = { outcome: "completed", result: this.taskResult }
  }

  // A task result its in-memory store refuses (too large) counts failed for the queue
  // only: the worker still succeeded, and the store fails the task.
  succeed(): void {
    this.succeedTask()
    const m = this._counter
    if (!m) return
    const task = this.task
    const limit = (task?.store as { resultLimitBytes?: number } | undefined)?.resultLimitBytes
    if (task && !task.undo && limit !== undefined && this.taskResult !== undefined && jsonByteLength(this.taskResult) > limit) {
      m.failedRun(this, "failed", new ResultTooLargeError().message)
      return
    }
    // The result a kept record shows: a task's as its store keeps it, else a result job's R.
    let result: string | undefined
    if (m.keeps(this.id)) result = task ? (task.undo ? undefined : this.taskResult) : this.hasResult ? endedJSON(this._result) : undefined
    m.done(this, result)
  }

  markQueued(): void {
    if (this._status === "Created") this._status = "Queued"
  }

  restoreStatus(status: JobStatus): void {
    this._status = status
  }

  startProcessing(): boolean {
    if (this._status === "Closed") return false
    this._status = "Processing"
    return true
  }

  finish(): void {
    if (this._status === "Processing") this._status = "Finished"
  }

  setAck(storage: IPersistentQueue, ackId: string): void {
    if (ackId === "") return
    this.ack = { storage, ackId }
    const task = this.task
    if (task) {
      // The tag came off the wire: bind it to the store of this storage's scope.
      const scoped = storage as { scopeId?: () => string; queueId?: () => string }
      const scope = scoped.scopeId?.()
      task.store = undefined
      task.scope = undefined
      if (scope) {
        task.scope = scope
        if (scoped.queueId?.()) task.store = lookupWorkflowStore(scope)
      }
    }
  }

  sendResult(result: R): void {
    const task = this.task
    if (task && !task.undo) this.taskResult = taskResultJSON(result) // may throw: the run fails
    this._result = result
    this.hasResult = true
    this.group?.onResult(this.id, result)
  }

  // A run that failed after cancel() reached it ends cancelled, so storage finishes it cancelled, not failed.
  sendError(error: Error): Error {
    if (this._cancelRequested) {
      error = new JobCancelledError()
      this.cancelledEnd = true
    }
    this._error = error
    if (this.task) this.taskEnd = { outcome: this.cancelledEnd ? "cancelled" : "failed", reason: error.message }
    this._counter?.failedRun(this, this.cancelledEnd ? "cancelled" : "failed", error.message)
    this.group?.onError(this.id, error)
    return error
  }

  // Not-started jobs close and never run; running ones have their signal aborted.
  // Rejects with JobAlreadyClosedError once ended. A waiting cancel releases a group without an error.
  async cancel(): Promise<void> {
    switch (this._status) {
      case "Created":
      case "Queued": {
        // Won against startProcessing: the job never runs.
        this._status = "Closed"
        this._error = new JobCancelledError()
        this.cancelledEnd = true
        let failure: unknown = null
        try {
          await this.finishCancelled()
        } catch (error) {
          failure = error
        }
        this._counter?.keep(this, "cancelled", "", undefined) // before the release: a returned wait finds it
        this.release()
        if (failure) throw failure
        return
      }
      case "Processing":
        this._cancelRequested = true
        this.abort(new JobCancelledError())
        return
      default:
        throw new JobAlreadyClosedError()
    }
  }

  // Reports a cancelled-before-run job to its storage: workflow store for a task, else acknowledgeCancelled, else reject.
  private async finishCancelled(): Promise<void> {
    const ack = this.ack
    const task = this.task
    if (!ack) {
      if (task?.store) this.finishMemory(task) // in-memory task: the job is closed already
      return
    }
    this.ack = null
    if (task && missingStore(task)) return // never acked: stays for redelivery
    if (task?.store) {
      if (!(await this.finishDurable(ack, task))) {
        throw new Error(`queue failed to acknowledge cancelled job: jobId=${this.id}, ackId=${ack.ackId}`)
      }
      return
    }
    const ok = await this.settleCancelled(ack)
    if (!ok) throw new Error(`queue failed to acknowledge cancelled job: jobId=${this.id}, ackId=${ack.ackId}`)
  }

  // A task closed before it ran ends cancelled.
  private taskEndRecord(): TaskEnd {
    const task = this.task!
    const e = this.taskEnd ?? { outcome: "cancelled" as const, reason: this.cancelledEnd ? this._error?.message : undefined }
    const out: TaskEnd = { workflow: task.wf, task: task.task, outcome: e.outcome, undo: task.undo === true }
    if (e.reason) out.reason = e.reason
    if (e.result !== undefined) out.result = e.result
    return out
  }

  // Pokes the queues the store pushed into, even when the reply is not ok: a re-finish returns them all.
  private async finishDurable(ack: { storage: IPersistentQueue; ackId: string }, task: TaskTag): Promise<boolean> {
    const queueId = (ack.storage as { queueId?: () => string }).queueId?.() ?? ""
    const res = await (task.store as WorkflowStore).finishTask(queueId, ack.ackId, this.taskEndRecord())
    pokeLocal(res.pushed)
    return res.ok
  }

  // The store never refuses, and a workflow it dropped (swept) is already ended.
  private finishMemory(task: TaskTag): void {
    try {
      ;(task.store as { finish?: (e: TaskEnd) => void }).finish?.(this.taskEndRecord())
    } catch {
      // swept or not from its plan: the job closes anyway
    }
  }

  private settleCancelled(ack: { storage: IPersistentQueue; ackId: string }): Promise<boolean> {
    const reason = new JobCancelledError().message
    return ack.storage.acknowledgeCancelled
      ? ack.storage.acknowledgeCancelled(ack.ackId, reason)
      : ack.storage.reject(ack.ackId, reason)
  }

  /**
   * Closes the job: true when this call closed it, false when already closed. Throws
   * while processing. On acknowledgeable storage it settles asynchronously: a failed job
   * is rejected with its reason, a refused settle throws and leaves the job open. Await it.
   */
  close(): boolean | Promise<boolean> {
    if (this._status === "Processing") throw new JobProcessingError()
    return this.closeInternal()
  }

  // Used by the worker and purge paths. Returns false while processing or already closed.
  // A refused settle throws and leaves the job open for a retry.
  closeInternal(): boolean | Promise<boolean> {
    if (this._status === "Processing" || this._status === "Closed") return false

    const ack = this.ack
    const task = this.task
    if (ack) {
      return (async () => {
        if (task) {
          if (missingStore(task)) {
            // Never acked: the pool holds it for redelivery once a store exists.
            this.ack = null
            this.claim()
            return true
          }
          if (task.store) {
            if (!(await this.finishDurable(ack, task))) {
              throw new Error(`queue failed to acknowledge job: jobId=${this.id}, ackId=${ack.ackId}`)
            }
            this.ack = null
            this.claim()
            return true
          }
        }

        if (this._error) {
          const ok = this.cancelledEnd
            ? await this.settleCancelled(ack)
            : await ack.storage.reject(ack.ackId, this._error.message)
          if (!ok) {
            throw new Error(`queue failed to reject job: jobId=${this.id}, ackId=${ack.ackId}`)
          }
          this.ack = null
          this.claim()
          return true
        }

        if (this.hasResult && ack.storage.acknowledgeResult) {
          const resultJson = resultJSON(this._result)
          if (resultJson !== undefined) {
            let stored = false
            try {
              stored = await ack.storage.acknowledgeResult(ack.ackId, resultJson)
            } catch {
              // A refused result must not leave the job pending: acknowledge it without one.
            }
            if (stored) {
              this.ack = null
              this.claim()
              return true
            }
          }
        }

        const ok = await ack.storage.acknowledge(ack.ackId)
        if (!ok) {
          throw new Error(`queue failed to acknowledge job: jobId=${this.id}, ackId=${ack.ackId}`)
        }
        this.ack = null
        this.claim()
        return true
      })()
    }

    this.claim()
    if (task?.store) this.finishMemory(task)
    return true
  }

  private claim(): void {
    this._status = "Closed"
    this.release()
  }

  private release(): void {
    this.abort()
    this.flags |= RELEASED
    const w = this.waiters
    if (w !== null) {
      this.waiters = null
      if (typeof w === "function") runWaiter(w)
      else for (const fn of w) runWaiter(fn)
    }
    this.group?.onClosed()
  }
}

// A throwing waiter must not skip the others or the group; its error surfaces as an
// unhandled rejection, as a throwing `released.then` callback did.
function runWaiter(fn: () => void): void {
  try {
    fn()
  } catch (error) {
    void Promise.reject(error)
  }
}

function missingStore(tag: TaskTag): boolean {
  return tag.store === undefined && tag.scope !== undefined && tag.scope !== ""
}

/**
 * Whether a tag is none, or one a submit could write for job `id`: valid ids and
 * "wf:<wf>:<task>" (+":undo"). Anything else is unparsable, so no store key is built from it.
 */
function tagMatches(tag: { wf?: string; task?: string; undo?: boolean }, id: string): boolean {
  if (!tag.wf) return !tag.task && !tag.undo
  const want = taskJobId(tag.wf, tag.task ?? "") + (tag.undo ? ":undo" : "")
  return validWorkflowId(tag.wf) && validTaskName(tag.task ?? "") && id === want
}

// Envelope keys Go's jobView decodes, and the JSON types it takes for each (null always: a no-op).
const isString = (v: unknown) => typeof v === "string"
const goFields = new Map<string, (v: unknown) => boolean>([
  ["id", isString],
  ["status", isString],
  ["data", () => true],
  // Go reads int64 from the literal: 1.0 and 1e3 fail there, pass here (JSON.parse loses the text)
  ["enqueued_at", (v) => typeof v === "number" && Number.isInteger(v) && Math.abs(v) <= 2 ** 63],
  ["wf", isString],
  ["task", isString],
  ["undo", (v) => typeof v === "boolean"],
])

// Go's encoding/json key fold (SimpleFold orbits) onto ASCII names: case, long s, Kelvin K.
const foldKey = (k: string): string => k.replace(/\u017f/g, "s").replace(/\u212a/g, "k").toLowerCase()

/**
 * The envelope as Go's encoding/json reads it (spec 3): every key that folds onto a field
 * ("Status", "ta\u017fk") sets it, the last one wins, null leaves it unset (data: sets null),
 * a wrong type fails the decode. Throws where Go fails. Tag fields must also read the same in
 * redisq's Lua, which reads keys exactly: a folded id/wf/task/undo key next to a set tag
 * (wf, task, undo not null, "", false) is refused. A plain job's id reads as Go does (folded,
 * last wins); Lua envid reads the exact key, so a plain item with a folded id key gets a
 * different id in the scripts (dedup/cancel by id). Writers never emit one (spec 3: each field
 * under its exact key, once, never folded or repeated).
 * Known gap: JSON.parse keeps one value per key (the first position, the last value), so
 * {"status":"A","Status":"B","status":"C"} reads B here, C in Go, and
 * {"id":"a","ID":"x","id":"b"} reads id x (Go and cjson read b). Spec 3 forbids writers from
 * emitting folded or repeated keys, and lets readers differ there.
 */
function goEnvelope(view: Record<string, unknown>): {
  status: unknown
  data: unknown
  id: string | undefined
  wf: string | undefined
  task: string | undefined
  undo: boolean | undefined
} {
  let status: unknown
  let data: unknown
  let id: string | undefined
  let wf: string | undefined
  let task: string | undefined
  let undo: boolean | undefined
  let folded = false
  for (const [k, v] of Object.entries(view)) {
    const f = foldKey(k)
    const typed = goFields.get(f)
    if (!typed) continue
    const tag = f === "wf" || f === "task" || f === "undo"
    if (v !== null && !typed(v)) throw new Error(tag ? "bad workflow tag" : `stored job: bad ${f}`)
    if ((tag || f === "id") && f !== k) folded = true
    if (v === null) {
      // null is a no-op for a primitive field in Go; data's interface field becomes null.
      if (f === "data") data = null
      continue
    }
    if (f === "status") status = v
    else if (f === "data") data = v
    else if (f === "id") id = v as string
    else if (f === "wf") wf = v as string
    else if (f === "task") task = v as string
    else if (f === "undo") undo = v as boolean
  }
  // Tagged is the field's final value, not any key's: {"wf":"w","Wf":""} is plain.
  if (Boolean(wf || task || undo) && folded) throw new Error("bad workflow tag")
  return { status, data, id, wf, task, undo }
}

// No JSON form is an error; a function or undefined leaves no result. Size is the store's to judge.
function taskResultJSON(result: unknown): string | undefined {
  let json: string | undefined
  try {
    json = JSON.stringify(result)
  } catch (error) {
    throw new Error(`varmq: task result: ${asError(error).message}`, { cause: error })
  }
  return json
}

const validStatuses: readonly JobStatus[] = ["Created", "Queued", "Processing", "Finished", "Closed"]

/** Rebuilds a job from the JSON an adapter stored: `{"id":"...","status":"Queued","data":...}`. */
export function parseStoredJob(payload: string): JobCell {
  const view = JSON.parse(payload) as {
    id?: string
    wf?: string
    task?: string
    undo?: boolean
  }

  if (view === null || typeof view !== "object" || Array.isArray(view)) {
    throw new Error("stored job is not a job view")
  }
  const { status, data, id = "", wf, task, undo } = goEnvelope(view)
  if (typeof status !== "string") throw new Error("stored job is not a job view")
  if (!validStatuses.includes(status as JobStatus)) {
    throw new Error(`invalid status: ${status}`)
  }

  if (!tagMatches({ wf, task, undo }, id)) throw new Error("bad workflow tag")

  const cell = new JobCell(data, id)
  if (wf) cell.setTask({ wf, task: task!, ...(undo ? { undo: true } : {}) })
  cell.restoreStatus(status as JobStatus)
  return cell
}

/** Serializes a job the way parseStoredJob reads it back. undefined data is written as null: "data" is always present. */
export function serializeJob(id: string, data: unknown, tag?: TaskTag): string {
  const envelope: StoredJobEnvelope = { id, status: "Created", data: data === undefined ? null : data, enqueued_at: Date.now() }
  if (tag) {
    envelope.wf = tag.wf
    envelope.task = tag.task
    if (tag.undo) envelope.undo = true
  }
  return JSON.stringify(envelope)
}

/** Largest result JSON (UTF-8 bytes) a result worker leaves on shared storage. */
export const remoteResultLimit = 64 << 10

const utf8 = new TextEncoder()

export function jsonByteLength(json: string): number {
  return utf8.encode(json).length
}

// A result's JSON, or undefined when none is kept: no JSON form or over remoteResultLimit.
// The job still completes, with no result.
function resultJSON(result: unknown): string | undefined {
  let json: string | undefined
  try {
    json = JSON.stringify(result)
  } catch {
    return undefined
  }
  if (json === undefined || jsonByteLength(json) > remoteResultLimit) return undefined
  return json
}

/** `v` as JSON text for a kept record; undefined when it has no JSON form or exceeds remoteResultLimit. */
export function endedJSON(v: unknown): string | undefined {
  let s: string | undefined
  try {
    s = JSON.stringify(v)
  } catch {
    return undefined
  }
  if (s === undefined || s.length > remoteResultLimit) return undefined // a string's bytes are never fewer than its length
  return jsonByteLength(s) <= remoteResultLimit ? s : undefined
}
