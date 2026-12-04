import { afterEach, describe, test } from "node:test"
import { strict as assert } from "node:assert"
import { ErrWorker, ResultWorker, Worker } from "../../src/main.ts"
import { ProducerQueue } from "../../src/producer.ts"
import { JobCell, jsonByteLength, parseStoredJob, remoteResultLimit } from "../../src/job/job.ts"
import { ResultTooLargeError, WorkflowNotFoundError } from "../../src/errors.ts"
import { TaskContext } from "../../src/workflow/context.ts"
import { forgetNoStore, noStoreDue, noStoreEveryMs, pokeLocal, registerPoker, unregisterPoker } from "../../src/workflow/registry.ts"
import { WorkflowMachine } from "../../src/workflow/machine.ts"
import { registerWorkflowStore, unregisterWorkflowStore } from "../../src/workflow/store.ts"
import type { WorkflowStore } from "../../src/workflow/store.ts"
import { Workflow } from "../../src/workflow/workflow.ts"
import type { TaskEnd, WorkflowPlan, WorkflowRecord } from "../../src/workflow/types.ts"
import { abortAfter, eventually, sleep } from "../helpers.ts"
import { ScopedStorage } from "../workflow-fixtures.ts"

const ended = (s: string): boolean => s === "completed" || s === "failed" || s === "cancelled"

interface Flow {
  m: WorkflowMachine
  plan: WorkflowPlan
}

/**
 * A durable workflow store in a map (not Redis) that follows the v1.11
 * contract: finishTask settles the item and pushes what it releases once; a
 * re-finish of an ended task changes nothing and returns every push-target
 * queue id; a gone (expired) workflow settles and returns ok with no ids.
 */
class DurableStore implements WorkflowStore {
  readonly flows = new Map<string, Flow>()
  readonly storages = new Map<string, ScopedStorage>()
  readonly ends: TaskEnd[] = []
  /** Payloads pushed, by queue id and task (undo: "name:undo"). */
  readonly payloads = new Map<string, string>()
  pushes: string[] = []
  runErr?: Error
  notRunnable = false
  refuseFinish = false
  /** Treats every workflow as expired when a finish arrives. */
  expireOnFinish = false
  /** What call n (1-based) of finishTask does: applied or not, reply lost or not. */
  lose?: (call: number) => { applied: boolean; lost: boolean }

  constructor(readonly scope: string) {}

  scopeId(): string {
    return this.scope
  }

  async submit(plan: WorkflowPlan): Promise<void> {
    if (this.flows.has(plan.id)) return
    const flow = { m: new WorkflowMachine(plan), plan }
    this.flows.set(plan.id, flow)
    for (const tp of plan.tasks) {
      this.storages.set(tp.queueId, tp.queue as ScopedStorage)
      if (tp.undo) this.storages.set(tp.undo.queueId, tp.undo.queue as ScopedStorage)
    }
    await this.apply(flow, flow.m.roots)
  }

  async cancel(id: string, undo?: boolean): Promise<void> {
    const f = this.flow(id)
    f.m.at = 1
    await this.apply(f, f.m.cancel(undo ?? f.m.undoOnCancel))
  }

  async runnable(wf: string, task: string, undo: boolean): Promise<boolean> {
    if (this.runErr) throw this.runErr
    if (this.notRunnable) return false
    const f = this.flows.get(wf)
    return f ? f.m.runnable(task, undo) : true // a store with no plan of its own lets the task run
  }

  async depResult(wf: string, task: string): Promise<string> {
    const t = this.flow(wf).m.tasks.get(task)
    if (!t?.result) throw new Error("no result")
    return t.result
  }

  async record(id: string): Promise<WorkflowRecord> {
    const f = this.flow(id)
    return {
      id,
      state: f.m.state,
      createdAt: 0,
      undoOnCancel: f.m.undoOnCancel,
      tasks: f.m.order.map((name) => {
        const t = f.m.tasks.get(name)!
        return { name, state: t.state, deps: t.plan.deps, queueId: t.plan.queueId, jobId: t.plan.jobId, reason: t.reason }
      }),
    }
  }

  async finishTask(queueId: string, ackId: string, end: TaskEnd): Promise<{ pushed: string[]; ok: boolean }> {
    this.ends.push(end)
    const call = this.ends.length
    const flow = this.flows.get(end.workflow)
    if (this.expireOnFinish || !flow) {
      this.settle(queueId, ackId)
      return { pushed: [], ok: true }
    }
    const fate = this.lose?.(call)
    if (fate?.lost) {
      if (fate.applied) await this.finishNow(flow, queueId, ackId, end)
      return { pushed: [], ok: false } // the reply never reaches the caller, whatever was applied
    }
    if (this.refuseFinish) return { pushed: [], ok: false }

    const t = flow.m.tasks.get(end.task)
    if (t && !end.undo && ended(t.state)) {
      this.settle(queueId, ackId) // already ended: nothing changes; every push-target queue is returned
      return { pushed: this.allQueues(flow), ok: true }
    }
    return { pushed: await this.finishNow(flow, queueId, ackId, end), ok: true }
  }

  private async finishNow(flow: Flow, queueId: string, ackId: string, end: TaskEnd): Promise<string[]> {
    this.settle(queueId, ackId)
    const e = { ...end }
    if (e.outcome === "completed" && e.result !== undefined && jsonByteLength(e.result) > remoteResultLimit) {
      e.outcome = "failed"
      e.reason = new ResultTooLargeError().message
      e.result = undefined
    }
    flow.m.at = 1
    return this.apply(flow, flow.m.finish(e))
  }

  private async apply(flow: Flow, fx: { push?: string; undo?: boolean }[]): Promise<string[]> {
    const ids: string[] = []
    for (const e of fx) {
      if (e.push === undefined) continue
      const tp = flow.plan.tasks.find((t) => t.name === e.push)!
      const q = e.undo ? tp.undo! : tp
      const payload = q.item as string
      await (q.queue as ScopedStorage).enqueue(payload, "")
      this.payloads.set(q.jobId, payload)
      this.pushes.push(q.jobId)
      ids.push(q.queueId)
    }
    return ids
  }

  private allQueues(flow: Flow): string[] {
    const ids = new Set<string>()
    for (const tp of flow.plan.tasks) {
      ids.add(tp.queueId)
      if (tp.undo) ids.add(tp.undo.queueId)
    }
    return [...ids]
  }

  private settle(queueId: string, ackId: string): void {
    this.storages.get(queueId)?.pending.delete(ackId)
  }

  private flow(id: string): Flow {
    const f = this.flows.get(id)
    if (!f) throw new WorkflowNotFoundError(id)
    return f
  }
}

let seq = 0
const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

/** A fresh scope with its store registered, a producer handle per queue and a wf builder. */
function setup(...queueIds: string[]) {
  const scope = `scope-${++seq}-${Math.random().toString(36).slice(2)}`
  const store = new DurableStore(scope)
  registerWorkflowStore(store)
  cleanups.push(() => unregisterWorkflowStore(store))
  const storages = Object.fromEntries(queueIds.map((id) => [id, new ScopedStorage(id, scope)])) as Record<string, ScopedStorage>
  const producers = Object.fromEntries(queueIds.map((id) => [id, new ProducerQueue<number>(storages[id]!)])) as Record<string, ProducerQueue<number>>
  const flow = (id: string, options = {}) => new Workflow(store, { id, pollMs: 1, ...options })
  return { scope, store, storages, producers, flow }
}

/** Binds a facade so afterEach closes it (unregisters its poker, stops its resync). */
function own<F extends { close(): Promise<void> }>(facade: F): F {
  cleanups.push(() => facade.close())
  return facade
}

async function done(wf: Workflow): Promise<WorkflowRecord> {
  const { signal, clear } = abortAfter(5000)
  try {
    return await wf.wait({ signal })
  } finally {
    clear()
  }
}

describe("workflows on durable storage", () => {
  test("a DAG runs across two workers; results reach dependents through the store", async () => {
    const { store, storages, producers, flow } = setup("q-up", "q-mail")
    const errs: Error[] = []
    const onErr = { errorHandler: (_w: unknown, e: Error) => void errs.push(e) }
    own(new ResultWorker<number, number>((j) => j.data * 2, onErr).withQueue(storages["q-up"]!))
    let mailed: number | undefined
    own(
      new ErrWorker<number>(async (j) => {
        mailed = await TaskContext.from(j)!.result<number>("up")
        return null
      }, onErr).withQueue(storages["q-mail"]!),
    )

    const wf = flow("dag")
    const up = wf.add("up", producers["q-up"]!, 21)
    wf.add("mail", producers["q-mail"]!, 0).after(up)
    await wf.submit()

    const r = await done(wf)
    assert.equal(r.state, "completed")
    assert.equal(mailed, 42)
    assert.equal(await store.depResult("dag", "up"), "42")
    assert.deepEqual(errs, [])
    assert.equal(storages["q-up"]!.acks, 0, "the store settles the job, not the queue")
    assert.equal(storages["q-up"]!.pending.size, 0)
    assert.equal(storages["q-mail"]!.pending.size, 0)
  })

  for (const tc of [
    { name: "reply lost: the end was applied", applied: true, aRuns: 1 },
    { name: "crash before finish: the end was not applied", applied: false, aRuns: 2 },
  ]) {
    test(`a lost finish reply, then redelivery: b is pushed once (${tc.name})`, async () => {
      const { store, storages, producers, flow } = setup("q-a", "q-b")
      store.lose = (call) => (call === 1 ? { applied: tc.applied, lost: true } : { applied: true, lost: false })
      const errs: Error[] = []
      let aRuns = 0
      let bRuns = 0
      own(new Worker<number>(() => void aRuns++, { errorHandler: (_w, e) => void errs.push(e) }).withQueue(storages["q-a"]!))
      own(new Worker<number>(() => void bRuns++).withQueue(storages["q-b"]!))

      // a spy poker on b's queue: only a finish that returns "q-b" reaches it (submit pokes roots only)
      const bPokes: number[] = []
      const spy = registerPoker("q-b", () => bPokes.push(1))
      cleanups.push(() => unregisterPoker(spy))

      const wf = flow("cr")
      const a = wf.add("a", producers["q-a"]!, 1)
      wf.add("b", producers["q-b"]!, 2).after(a)
      await wf.submit()

      await eventually(() => errs.length === 1)
      assert.match(errs[0]!.message, /failed to acknowledge/, "the lost reply surfaces as a refused ack")
      assert.equal(bPokes.length, 0, "a lost reply wakes nothing")

      // redelivered, as a visibility timeout would
      await storages["q-a"]!.enqueue(store.payloads.get("wf:cr:a")!, "")
      pokeLocal(["q-a"])
      await eventually(() => bRuns === 1)
      const r = await done(wf)

      assert.equal(r.state, "completed")
      assert.equal(store.pushes.filter((j) => j === "wf:cr:b").length, 1, "b pushed once")
      assert.equal(store.ends.length, 3, "a lost, a again (re-finish or rerun), b")
      assert.equal(aRuns, tc.aRuns)
      assert.equal(bRuns, 1, "b runs once")
      assert.ok(bPokes.length >= 1, "the re-finish (or the applied reply) poked b's queue: a wake lost with the first reply is not lost for good")
    })
  }

  test("a lost reply of a failing task, then redelivery: the undo is pushed once and the task does not rerun", async () => {
    const { store, storages, producers, flow } = setup("q-a", "q-b", "q-u")
    store.lose = (call) => ({ applied: true, lost: call === 2 }) // call 1 is a's end; call 2 is b's
    const errs: Error[] = []
    const ran: string[] = []
    own(new Worker<number>((j) => void ran.push(`a${j.data}`)).withQueue(storages["q-a"]!))
    own(
      new Worker<number>(
        (j) => {
          ran.push(`b${j.data}`)
          throw new Error("b fails")
        },
        { errorHandler: (_w, e) => void errs.push(e) },
      ).withQueue(storages["q-b"]!),
    )
    own(new Worker<number>((j) => void ran.push(`u${j.data}`)).withQueue(storages["q-u"]!))

    const wf = flow("saga")
    const a = wf.add("a", producers["q-a"]!, 1).undo(producers["q-u"]!, 9)
    wf.add("b", producers["q-b"]!, 2).after(a)
    await wf.submit()

    await eventually(() => errs.some((e) => /failed to acknowledge/.test(e.message)))
    // b's end was applied (workflow now compensating, undo of a pushed) but its reply was lost
    await storages["q-b"]!.enqueue(store.payloads.get("wf:saga:b")!, "")
    pokeLocal(["q-b"])

    const r = await done(wf)
    assert.equal(r.state, "compensated")
    assert.equal(store.pushes.filter((j) => j === "wf:saga:a:undo").length, 1, "the undo is pushed once")
    assert.deepEqual(ran.filter((x) => x.startsWith("b")), ["b2"], "the redelivered b did not run again")
    assert.deepEqual(ran.filter((x) => x.startsWith("u")), ["u9"], "the undo ran once")
    const reFinish = store.ends.filter((e) => e.task === "b")
    assert.equal(reFinish.length, 2)
    assert.equal(reFinish[1]!.outcome, "cancelled", "the redelivery was skipped by the pre-run check")
  })

  test("an expired workflow still settles its queue item: ok, no ids, nothing redelivered", async () => {
    const { store, storages, producers, flow } = setup("q-a")
    store.expireOnFinish = true
    const errs: Error[] = []
    let ran = 0
    own(new Worker<number>(() => void ran++, { errorHandler: (_w, e) => void errs.push(e) }).withQueue(storages["q-a"]!))

    const wf = flow("gone")
    wf.add("a", producers["q-a"]!, 1)
    await wf.submit()
    await eventually(() => store.ends.length === 1)
    await eventually(() => storages["q-a"]!.pending.size === 0)

    assert.equal(ran, 1)
    assert.deepEqual(errs, [], "ok: no ack error, so no endless redelivery")
    assert.equal(storages["q-a"]!.items.length, 0)
    assert.deepEqual(await store.finishTask("q-a", "x", store.ends[0]!), { pushed: [], ok: true })
  })

  test("a re-finish of an ended task returns every push-target queue id and changes nothing", async () => {
    const { store, storages, producers, flow } = setup("q-a", "q-b")
    own(new Worker<number>(() => {}).withQueue(storages["q-a"]!))
    own(new Worker<number>(() => {}).withQueue(storages["q-b"]!))
    const wf = flow("rf")
    const a = wf.add("a", producers["q-a"]!, 1)
    wf.add("b", producers["q-b"]!, 2).after(a)
    await wf.submit()
    const first = await done(wf)

    const again = await store.finishTask("q-a", "stale", { workflow: "rf", task: "a", outcome: "completed" })
    assert.equal(again.ok, true)
    assert.deepEqual(again.pushed.sort(), ["q-a", "q-b"])
    assert.deepEqual(await store.record("rf"), first)
    assert.equal(store.pushes.filter((j) => j === "wf:rf:b").length, 1)
  })

  describe("pre-run check", () => {
    test("a workflow the store no longer holds cancels the task unrun", async () => {
      const { store, storages, producers, flow } = setup("q-a")
      store.runErr = new WorkflowNotFoundError("cr")
      const errs: Error[] = []
      let runs = 0
      own(new Worker<number>(() => void runs++, { errorHandler: (_w, e) => void errs.push(e) }).withQueue(storages["q-a"]!))
      const wf = flow("cr")
      wf.add("a", producers["q-a"]!, 1)
      await wf.submit()
      await eventually(() => store.ends.length === 1)
      assert.equal(runs, 0)
      assert.equal(store.ends[0]!.outcome, "cancelled")
      assert.equal(store.ends[0]!.reason, "workflow cancelled")
      assert.deepEqual(errs, [])
    })

    test("any other store error is reported and the task runs", async () => {
      const { store, storages, producers, flow } = setup("q-a")
      store.runErr = new Error("store down")
      const errs: Error[] = []
      let runs = 0
      own(new Worker<number>(() => void runs++, { errorHandler: (_w, e) => void errs.push(e) }).withQueue(storages["q-a"]!))
      const wf = flow("cr2")
      wf.add("a", producers["q-a"]!, 1)
      await wf.submit()
      await eventually(() => store.ends.length === 1)
      assert.equal(runs, 1)
      assert.equal(store.ends[0]!.outcome, "completed")
      assert.ok(errs.some((e) => /pre-run check/.test(e.message) && /store down/.test(e.message)), errs.map(String).join())
    })

    test("a task its workflow no longer wants ends cancelled; a refused ack of that end is reported", async () => {
      const { store, storages, producers, flow } = setup("q-a")
      store.notRunnable = true
      store.refuseFinish = true
      const errs: Error[] = []
      let ran = 0
      own(new Worker<number>(() => void ran++, { errorHandler: (_w, e) => void errs.push(e) }).withQueue(storages["q-a"]!))
      const wf = flow("sk")
      wf.add("a", producers["q-a"]!, 1)
      await wf.submit()
      await eventually(() => errs.length > 0)
      assert.match(errs[0]!.message, /failed to acknowledge/)
      assert.equal(ran, 0, "never ran")
      assert.equal(store.ends[0]!.outcome, "cancelled")
    })
  })

  for (const kind of ["result", "err"] as const) {
    test(`${kind} workers report each task's outcome, reason and result to finishTask`, async () => {
      const { store, storages, scope } = setup("q-e")
      const s = storages["q-e"]!
      const env = (task: string, data: number) =>
        JSON.stringify({ id: `wf:e2e:${task}`, status: "Created", data, enqueued_at: 1, wf: "e2e", task })
      await s.enqueue(env("ok", 1), "")
      await s.enqueue(env("bad", 2), "")
      const handler = (data: number) => {
        if (data === 2) throw new Error("boom")
        return `r-${data}`
      }
      if (kind === "result") own(new ResultWorker<number, string>((j) => handler(j.data)).withQueue(s))
      else
        own(
          new ErrWorker<number>((j) => {
            try {
              handler(j.data)
              return null
            } catch (e) {
              return e as Error
            }
          }).withQueue(s),
        )
      await eventually(() => store.ends.length === 2)
      const byTask = Object.fromEntries(store.ends.map((e) => [e.task, e]))
      assert.deepEqual(byTask.ok, {
        workflow: "e2e",
        task: "ok",
        outcome: "completed",
        undo: false,
        ...(kind === "result" ? { result: '"r-1"' } : {}),
      })
      assert.deepEqual(byTask.bad, { workflow: "e2e", task: "bad", outcome: "failed", reason: "boom", undo: false })
      assert.ok(scope)
    })
  }

  test("a result over 64 KiB is failed by the store; the worker keeps running", async () => {
    const { store, storages, producers, flow } = setup("q-a", "q-b")
    const errs: Error[] = []
    own(new ResultWorker<number, string>(() => "x".repeat(65 << 10), { errorHandler: (_w, e) => void errs.push(e) }).withQueue(storages["q-a"]!))
    let bRan = 0
    own(new Worker<number>(() => void bRan++).withQueue(storages["q-b"]!))
    const wf = flow("big")
    const a = wf.add("a", producers["q-a"]!, 1)
    wf.add("b", producers["q-b"]!, 2).after(a)
    await wf.submit()

    const r = await done(wf)
    assert.equal(r.state, "failed")
    assert.equal(r.tasks[0]!.state, "failed")
    assert.equal(r.tasks[1]!.state, "cancelled")
    assert.equal(r.tasks[0]!.reason, new ResultTooLargeError().message)
    assert.ok(jsonByteLength(store.ends[0]!.result!) > remoteResultLimit, "the worker passed the result through; the store decides")
    assert.equal(bRan, 0)
    assert.deepEqual(errs, [])
  })

  describe("stores are found by scope", () => {
    test("a durable task finds the store registered for its queue's scope", async () => {
      const { store, storages, scope } = setup("q-ls")
      const s = storages["q-ls"]!
      await s.enqueue(JSON.stringify({ id: "wf:ls:a", status: "Created", data: 1, enqueued_at: 1, wf: "ls", task: "a" }), "")
      let ran = 0
      own(new Worker<number>(() => void ran++).withQueue(s))
      await eventually(() => store.ends.length === 1)
      assert.equal(ran, 1)
      assert.deepEqual(store.ends[0], { workflow: "ls", task: "a", outcome: "completed", undo: false })
      assert.equal(s.acks, 0, "the queue is not asked to ack: the store settles the job")
      assert.ok(scope)
    })

    test("no store for the scope: not run, not acked, reported once; a registered store runs the redelivery", async () => {
      const scope = `nostore-${++seq}`
      forgetNoStore(scope)
      const s = new ScopedStorage("q-ns", scope)
      const payload = JSON.stringify({ id: "wf:ns:a", status: "Created", data: 1, enqueued_at: 1, wf: "ns", task: "a" })
      await s.enqueue(payload, "")
      const errs: Error[] = []
      let ran = 0
      const facade = own(new Worker<number>(() => void ran++, { errorHandler: (_w, e) => void errs.push(e) }).withQueue(s))

      await eventually(() => errs.length === 1)
      assert.match(errs[0]!.message, new RegExp(`varmq: no workflow store for scope ${scope}: create the storage's workflow store`))
      await eventually(() => facade.worker!.numProcessing === 0)
      assert.equal(ran, 0, "never ran")
      assert.equal(s.acks, 0)
      assert.equal(s.rejected.size, 0)

      const store = new DurableStore(scope)
      registerWorkflowStore(store)
      cleanups.push(() => unregisterWorkflowStore(store))
      await s.enqueue(payload, "") // redelivery
      pokeLocal(["q-ns"])
      await eventually(() => ran === 1)
      await eventually(() => store.ends.length === 1)
      assert.equal(errs.length, 1, "no new error")
    })

    test("the missing-store error is rate limited per scope", () => {
      forgetNoStore("rl:1")
      forgetNoStore("rl:2")
      assert.equal(noStoreDue("rl:1", 1000), true)
      assert.equal(noStoreDue("rl:1", 1000 + noStoreEveryMs - 1), false)
      assert.equal(noStoreDue("rl:2", 1000), true, "another scope")
      assert.equal(noStoreDue("rl:1", 1000 + noStoreEveryMs), true, "due again")
      forgetNoStore("rl:1")
      forgetNoStore("rl:2")
    })

    test("closing a waiting durable task never acks it when its scope has no store or its storage has no queue id", async () => {
      const withStore = new DurableStore("closed:1")
      registerWorkflowStore(withStore)
      cleanups.push(() => unregisterWorkflowStore(withStore))
      for (const [name, s] of [
        ["no store", new ScopedStorage("q-c", "nostore:c")],
        ["no queue id", new ScopedStorage("", "closed:1")],
      ] as const) {
        await s.enqueue("{}", "")
        const item = (await s.dequeue())!
        const cell = new JobCell(1, "wf:c:a")
        cell.setTask({ wf: "c", task: "a" })
        cell.setAck(s, item.ackId)
        assert.equal(await cell.close(), true, name)
        assert.equal(s.acks, 0, name)
        assert.equal(s.rejected.size, 0, name)
      }
    })
  })

  describe("workflow tags on stored jobs", () => {
    test("parse keeps a valid tag and refuses one that does not match its id", () => {
      const ok = parseStoredJob(JSON.stringify({ id: "wf:w:t:undo", status: "Queued", data: 1, wf: "w", task: "t", undo: true }))
      assert.deepEqual(ok.taskTag(), { wf: "w", task: "t", undo: true })
      assert.equal(parseStoredJob(JSON.stringify({ id: "plain", status: "Queued", data: 1 })).taskTag(), undefined)
      for (const bad of [
        { id: "wf:w:other", wf: "w", task: "t" },
        { id: "wf:w:t", wf: "w", task: "t", undo: true },
        { id: "wf:w:t", wf: "w", task: "bad name" },
        { id: "wf:w:t", task: "t" },
        { id: "plain", undo: true },
      ]) {
        assert.throws(() => parseStoredJob(JSON.stringify({ status: "Queued", data: 1, ...bad })), /bad workflow tag/, JSON.stringify(bad))
      }
    })

    test("a stored job with a bad tag is reported and left pending", async () => {
      const { storages } = setup("q-bad")
      const s = storages["q-bad"]!
      await s.enqueue(JSON.stringify({ id: "wf:w:other", status: "Created", data: 1, enqueued_at: 1, wf: "w", task: "t" }), "")
      const errs: Error[] = []
      let ran = 0
      own(new Worker<number>(() => void ran++, { errorHandler: (_w, e) => void errs.push(e) }).withQueue(s))
      await eventually(() => errs.length > 0)
      assert.match(errs[0]!.message, /bad workflow tag/)
      assert.equal(ran, 0)
      assert.equal(s.pending.size, 1, "left to the adapter's retry")
    })

    test("plain durable jobs still acknowledge and reject", async () => {
      const s = new ScopedStorage("q-plain", "any")
      const facade = own(
        new ErrWorker<number>((j) => (j.data === 2 ? new Error("bad") : null)).withQueue(s),
      )
      await facade.add(1)
      await facade.add(2)
      await eventually(() => s.pending.size === 0 && s.items.length === 0)
      assert.equal(s.acks, 1)
      assert.deepEqual([...s.rejected.values()], ["bad"])
    })
  })

  test("a durable poker wakes a dry worker at once, without waiting for the resync", async () => {
    const { storages } = setup("q-poke")
    const s = storages["q-poke"]!
    let ran = 0
    own(new Worker<number>(() => void ran++).withQueue(s))
    await sleep(30) // the source went dry on its bind-time read
    // an item that arrived behind the facade's back: no add announced it
    s.items.push({ payload: JSON.stringify({ id: "x", status: "Created", data: 1, enqueued_at: 1 }), id: "" })
    pokeLocal(["q-poke"])
    await eventually(() => ran === 1, 60)
  })
})
