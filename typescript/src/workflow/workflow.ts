import { createHash, randomUUID } from "node:crypto"
import {
  ScopeMismatchError,
  WorkflowNotFoundError,
  WorkflowPlanError,
  WorkflowSubmittedError,
} from "../errors.ts"
import { pokeLocal } from "./registry.ts"
import type { WorkflowStore } from "./store.ts"
import { itemOf, type TaskHost, validName, WorkflowTask } from "./task.ts"
import {
  type TaskPlan,
  type TaskQueue,
  type WorkflowItem,
  type WorkflowOptions,
  type WorkflowPlan,
  type WorkflowRecord,
  type WorkflowState,
  wfIdPrefix,
} from "./types.ts"

// "index" is reserved: it is the index key.
export const validWorkflowId = (id: string): boolean => validName(id, 128) && id !== "index"
export const validTaskName = (name: string): boolean => validName(name, 64)

/** A task's job id; its undo's adds ":undo". */
export const taskJobId = (wf: string, task: string): string => `${wfIdPrefix}${wf}:${task}`

/** Whether a plain job's id is in the workflow namespace. */
export const reservedWorkflowId = (id: string): boolean => id.startsWith(wfIdPrefix)

const isFinal = (s: WorkflowState): boolean => s !== "running" && s !== "compensating"

const utf8 = new TextEncoder()

// Must match Go json.Marshal byte-for-byte: HTML-escaped, absent values as null, object keys sorted by UTF-8 bytes.
// Go struct field order and float formatting for non-integers cannot be matched: such payloads
// hash equal only when built by the same runtime.
function goJson(v: unknown): string {
  const plain: unknown = JSON.parse(JSON.stringify(v) ?? "null")
  return canon(plain).replace(/[<>&\u2028\u2029]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"))
}

function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`
  if (v !== null && typeof v === "object") {
    const o = v as Record<string, unknown>
    return `{${Object.keys(o).sort(byteOrder).map((k) => `${JSON.stringify(k)}:${canon(o[k])}`).join(",")}}`
  }
  return JSON.stringify(v)
}

const uvarint = (n: number): Uint8Array => uvarintBig(BigInt(n))

// Must match Go binary.AppendVarint: zigzag, then uvarint.
function varint(n: number): Uint8Array {
  const b = BigInt(n)
  return uvarintBig(b < 0n ? ~(b << 1n) : b << 1n)
}

function uvarintBig(x: bigint): Uint8Array {
  const out: number[] = []
  while (x >= 0x80n) {
    out.push(Number(x & 0x7fn) | 0x80)
    x >>= 7n
  }
  out.push(Number(x))
  return Uint8Array.from(out)
}

// Plan hash. Must stay byte-identical with Go's planHash. Per task in add order: name, queue id,
// priority, sorted deps, policy, undo queue id and data, data JSON (not the envelope: enqueuedAt
// differs per submit); then failFast and undoOnCancel. Fields are length-prefixed.
export function planHash(p: WorkflowPlan, data: string[], undoData: (string | undefined)[]): string {
  const h = createHash("sha256")
  const field = (b: Uint8Array): void => {
    h.update(uvarint(b.length))
    h.update(b)
  }
  const str = (s: string): void => field(utf8.encode(s))
  const flag = (b: boolean): void => void h.update(Uint8Array.of(b ? 1 : 0))
  const num = (n: number): void => void h.update(varint(n))

  num(p.tasks.length)
  p.tasks.forEach((tp, i) => {
    str(tp.name)
    str(tp.queueId)
    flag(tp.hasPriority)
    num(tp.priority)
    num(tp.deps.length)
    for (const d of [...tp.deps].sort(byteOrder)) str(d)
    flag(tp.always)
    flag(tp.undo !== undefined)
    if (tp.undo) {
      str(tp.undo.queueId)
      str(undoData[i] ?? "null")
    }
    str(data[i] ?? "null")
  })
  flag(p.failFast)
  flag(p.undoOnCancel)
  return h.digest("hex")
}

// UTF-8 byte order, not UTF-16 code units, to match Go's string order.
function byteOrder(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a), Buffer.from(b))
}

interface WorkflowInit extends WorkflowOptions {
  /** Makes a handle to a submitted workflow; Workflow.open sets it. @internal */
  opened?: boolean
}

/**
 * A DAG of tasks, each a job bound for a queue. Build it with `add` and the
 * task methods; the DAG is fixed at `submit`. Builder misuse is recorded
 * and thrown by `submit`.
 */
export class Workflow implements TaskHost {
  readonly id: string
  private readonly tasks: WorkflowTask[] = []
  readonly errs: Error[] = []
  private _submitted = false
  private readonly opened: boolean
  private readonly failFast: boolean
  private readonly undoOnCancel: boolean
  private readonly pollMs: number

  /** A workflow whose state `store` keeps. Every queue of it must be in the store's scope. */
  constructor(
    private readonly store: WorkflowStore,
    options: WorkflowInit = {},
  ) {
    this.id = options.opened ? (options.id ?? "") : options.id || randomUUID()
    this.failFast = options.failFast ?? false
    this.undoOnCancel = options.undoOnCancel ?? true
    this.pollMs = options.pollMs ?? 50
    this.opened = options.opened ?? false
    this._submitted = this.opened
  }

  /**
   * A handle to the submitted workflow `id`. add and submit fail with WorkflowSubmittedError;
   * an invalid id gives a handle whose ops fail with WorkflowNotFoundError.
   */
  static open(store: WorkflowStore, id: string, options: Pick<WorkflowOptions, "pollMs"> = {}): Workflow {
    return new Workflow(store, { ...options, id, opened: true })
  }

  get submitted(): boolean {
    return this._submitted
  }

  /** Adds task `name`: a job with `data` bound for `queue`. Names are `[A-Za-z0-9_.-]{1,64}` and unique. */
  add<T>(name: string, queue: TaskQueue<T> | null | undefined, data: T): WorkflowTask {
    if (this._submitted) {
      this.errs.push(new WorkflowSubmittedError(`workflow ${this.id}: add "${name}"`))
      return WorkflowTask.create(name, this, -1, data)
    }
    const t = WorkflowTask.create(name, this, this.tasks.length, data)
    try {
      t.item = itemOf(queue, data)
    } catch (e) {
      t.err = e as Error
    }
    this.tasks.push(t)
    return t
  }

  /** Validates and builds the plan. Items are built now, so a durable envelope's enqueuedAt is the submit time. @internal */
  plan(): WorkflowPlan {
    const errs: Error[] = [...this.errs]
    const add = (msg: string): void => void errs.push(new Error(msg))

    if (!validWorkflowId(this.id)) add(`varmq: invalid workflow id "${this.id}"`)
    if (this.tasks.length === 0) add(`varmq: workflow ${this.id} has no tasks`)

    let scope = ""
    if (!this.store) add(`varmq: workflow ${this.id} has no store`)
    else scope = this.store.scopeId()

    const target = (task: string, it: WorkflowItem | undefined, err: Error | undefined): it is WorkflowItem => {
      if (err) errs.push(new Error(`task "${task}": ${err.message}`, { cause: err }))
      else if (!it?.build) add(`varmq: task "${task}": queue gave no workflow item`)
      else if (this.store && it.target?.scope !== scope) {
        errs.push(new ScopeMismatchError(`task "${task}" queue ${it.target.queueId} is in ${it.target.scope}, the store in ${scope}`))
      } else return true
      return false
    }

    const p: WorkflowPlan = { id: this.id, failFast: this.failFast, undoOnCancel: this.undoOnCancel, tasks: [], hash: "" }
    const data: string[] = []
    const undoData: (string | undefined)[] = []
    const seen = new Set<string>()

    this.tasks.forEach((t, i) => {
      if (!validTaskName(t.name)) add(`varmq: invalid task name "${t.name}"`)
      else if (seen.has(t.name)) add(`varmq: duplicate task name "${t.name}"`)
      seen.add(t.name)

      const tp: TaskPlan = {
        name: t.name,
        jobId: taskJobId(this.id, t.name),
        queueId: t.item?.target?.queueId ?? "",
        queue: t.item?.target?.queue,
        priority: t.prio ?? 0,
        hasPriority: t.prio !== undefined,
        deps: t.deps.map((d) => d.name),
        always: t.isAlways,
      }
      if (target(t.name, t.item, t.err)) {
        try {
          tp.item = t.item!.build(tp.jobId, { wf: this.id, task: t.name })
        } catch (e) {
          add(`varmq: task "${t.name}": ${(e as Error).message}`)
        }
      }
      try {
        data[i] = goJson(t.data)
      } catch (e) {
        add(`varmq: task "${t.name}": ${(e as Error).message}`)
      }

      const u = t.undoSpec
      if (u) {
        const up = { jobId: tp.jobId + ":undo", queueId: u.item?.target?.queueId ?? "", queue: u.item?.target?.queue } as NonNullable<TaskPlan["undo"]>
        if (target(t.name + " undo", u.item, u.err)) {
          try {
            up.item = u.item!.build(up.jobId, { wf: this.id, task: t.name, undo: true })
          } catch (e) {
            add(`varmq: task "${t.name}" undo: ${(e as Error).message}`)
          }
        }
        try {
          undoData[i] = goJson(u.data)
        } catch (e) {
          add(`varmq: task "${t.name}" undo: ${(e as Error).message}`)
        }
        tp.undo = up
      }
      p.tasks.push(tp)
    })

    if (errs.length > 0) throw new WorkflowPlanError(errs)
    p.hash = planHash(p, data, undoData)
    return p
  }

  /**
   * Validates and stores the workflow, then queues its roots. Repeating a submit with the same id
   * and shape succeeds; a failed submit leaves the workflow unsubmitted, so retry.
   */
  async submit(signal?: AbortSignal): Promise<void> {
    if (this.opened) throw new WorkflowSubmittedError()
    // Plan each time: it stamps enqueuedAt, so never reuse one.
    const p = this.plan()
    const roots = new Set<string>()
    for (const tp of p.tasks) if (tp.deps.length === 0) roots.add(tp.queueId)
    try {
      await this.store.submit(p, signal)
    } finally {
      // Woken on error too: the store may have committed before the reply was lost.
      pokeLocal([...roots])
    }
    this._submitted = true
  }

  /** Cancels the workflow. Undos run when it was submitted with undoOnCancel (the default). */
  async cancel(signal?: AbortSignal): Promise<void> {
    this.handleCheck()
    await this.store.cancel(this.id, undefined, signal)

    // Wake local consumers of the undos the cancel may have pushed.
    const ids = new Set<string>()
    if (!this.opened) {
      for (const t of this.tasks) if (t.undoSpec && !t.undoSpec.err && t.undoSpec.item) ids.add(t.undoSpec.item.target.queueId)
    } else {
      try {
        // A failed read skips the wake; consumers see the undos at their next resync.
        for (const t of (await this.store.record(this.id, signal)).tasks) if (t.undo) ids.add(t.undo.queueId)
      } catch {
        /* skip */
      }
    }
    pokeLocal([...ids])
  }

  async status(signal?: AbortSignal): Promise<WorkflowRecord> {
    this.handleCheck()
    return this.store.record(this.id, signal)
  }

  /** Resolves at a final state; a store read error rejects early; `signal` aborting rejects with its reason. */
  async wait(options: { signal?: AbortSignal } = {}): Promise<WorkflowRecord> {
    this.handleCheck()
    const { signal } = options
    // Polls; stores have no push notification.
    for (;;) {
      signal?.throwIfAborted()
      const r = await this.store.record(this.id, signal)
      if (isFinal(r.state)) return r
      await sleep(this.pollMs, signal)
    }
  }

  private handleCheck(): void {
    if (!this.store) throw new Error("varmq: workflow has no store")
    if (!validWorkflowId(this.id)) throw new WorkflowNotFoundError(`invalid workflow id "${this.id}"`)
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal!.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}
