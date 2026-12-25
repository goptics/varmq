import { describe, test } from "node:test"
import { strict as assert } from "node:assert"
import { ErrWorker, ResultWorker, Worker } from "../../src/main.ts"
import { ProducerErrQueue, ProducerPriorityQueue, ProducerQueue, ProducerResultQueue } from "../../src/producer.ts"
import { MemoryPriorityQueue, MemoryQueue } from "../../src/storage/index.ts"
import type { IPriorityQueue, IQueue } from "../../src/storage/interfaces.ts"
import { JobCell } from "../../src/job/job.ts"
import { ResultTooLargeError, ScopeMismatchError, WorkflowPlanError } from "../../src/errors.ts"
import { TaskContext } from "../../src/workflow/context.ts"
import { MemoryWorkflowStore, memoryScope, refusedPromotion } from "../../src/workflow/memory-store.ts"
import { pokeLocal, registerPoker, unregisterPoker } from "../../src/workflow/registry.ts"
import { Workflow } from "../../src/workflow/workflow.ts"
import type { MemoryTarget, TaskEnd, WorkflowRecord } from "../../src/workflow/types.ts"
import { abortAfter, Deferred, MockPersistentPriorityQueue, tick } from "../helpers.ts"
import { FakeMemQueue, FakeStore, ScopedStorage } from "../workflow-fixtures.ts"

/** Waits for a final state, failing the test instead of hanging. */
async function done(wf: Workflow): Promise<WorkflowRecord> {
  const { signal, clear } = abortAfter(5000)
  try {
    return await wf.wait({ signal })
  } finally {
    clear()
  }
}

const wfOf = (store: MemoryWorkflowStore, id: string, options: { failFast?: boolean; undoOnCancel?: boolean } = {}) =>
  new Workflow(store, { id, pollMs: 1, ...options })

const end = (workflow: string, task: string, outcome: TaskEnd["outcome"], extra: Partial<TaskEnd> = {}): TaskEnd => ({
  workflow,
  task,
  outcome,
  ...extra,
})

describe("workflows on in-memory queues", () => {
  test("runs a DAG: roots first, dependents after every dependency, results flow through TaskContext", async () => {
    const store = new MemoryWorkflowStore()
    const log: string[] = []

    const upQ = new ResultWorker<string, string>((job) => {
      log.push("upload")
      return "file:" + job.data
    }).bindQueue()
    const thumbQ = new ResultWorker<number, number>(
      (job) => {
        log.push(`thumb-${job.data}`)
        return job.data * 10
      },
      { concurrency: 2 },
    ).bindQueue()
    const got: number[] = []
    const mailQ = new ErrWorker<string>(async (job) => {
      log.push("email")
      const ctx = TaskContext.from(job)!
      for (const dep of ["thumb-s", "thumb-l"]) got.push(await ctx.result<number>(dep))
      return null
    }).bindQueue()

    const wf = wfOf(store, "dag")
    const up = wf.add("upload", upQ, "x")
    const s = wf.add("thumb-s", thumbQ, 64).after(up)
    const l = wf.add("thumb-l", thumbQ, 512).after(up)
    wf.add("email", mailQ, "to").after(s, l)
    await wf.submit()

    const r = await done(wf)
    assert.equal(r.state, "completed")
    assert.equal(log.length, 4)
    assert.equal(log[0], "upload")
    assert.deepEqual([...log.slice(1, 3)].sort(), ["thumb-512", "thumb-64"])
    assert.equal(log[3], "email", "email after both thumbs")
    assert.deepEqual(got, [640, 5120])

    const text = await store.depResult("dag", "upload")
    assert.equal(text, '"file:x"')
    assert.equal(r.tasks[0]!.resultSize, text.length)
    assert.equal(r.tasks[3]!.resultSize, 0, "an error worker leaves no result")
    assert.deepEqual(r.tasks.map((t) => t.state), ["completed", "completed", "completed", "completed"])
  })

  test("diamond with Always: a failure is absorbed and the Always task still reads results", async () => {
    const store = new MemoryWorkflowStore()
    let dRuns = 0
    let bErr: unknown
    let cVal: unknown
    const q = new ResultWorker<string, string>(
      async (job) => {
        if (job.data === "B") throw new Error("b broke")
        if (job.data === "D") {
          dRuns++
          bErr = await store.depResult("diamond", "B").catch((e: unknown) => e)
          cVal = await store.depResult("diamond", "C")
        }
        return job.data
      },
      { concurrency: 2 },
    ).bindQueue()

    const wf = wfOf(store, "diamond")
    const a = wf.add("A", q, "A")
    const b = wf.add("B", q, "B").after(a)
    const c = wf.add("C", q, "C").after(a)
    wf.add("D", q, "D").after(b, c).always()
    await wf.submit()

    const r = await done(wf)
    assert.equal(r.state, "completed", "B's failure is absorbed by Always D")
    assert.equal(dRuns, 1)
    assert.equal((bErr as Error).name, "DepFailedError")
    assert.equal(cVal, '"C"')
    assert.equal(r.tasks[1]!.state, "failed")
    assert.equal(r.tasks[1]!.reason, "b broke")
    assert.equal(r.tasks[3]!.state, "completed")
  })

  test("fail-fast cancels waiting tasks at the first unabsorbed failure; the completed task is undone", async () => {
    const store = new MemoryWorkflowStore()
    const ran: string[] = []
    const q = new Worker<string>((job) => {
      ran.push(job.data)
      if (job.data === "bad") throw new Error("nope")
    }).bindQueue()

    const wf = wfOf(store, "ff", { failFast: true })
    const a = wf.add("a", q, "a").undo(q, "undo-a")
    const bad = wf.add("bad", q, "bad").after(a)
    wf.add("late", q, "late").after(bad)
    await wf.submit()

    const r = await done(wf)
    assert.equal(r.state, "compensated")
    assert.deepEqual(ran, ["a", "bad", "undo-a"], "late never ran")
    assert.equal(r.tasks.find((t) => t.name === "late")!.state, "cancelled")
  })

  test("a result over 64 KiB fails the task deterministically; dependents cancel; the worker keeps running", async () => {
    const store = new MemoryWorkflowStore()
    let ran = 0
    const worker = new ResultWorker<number, string>(() => {
      ran++
      return "x".repeat(65 << 10)
    })
    const q = worker.bindQueue()

    const wf = wfOf(store, "big")
    const a = wf.add("a", q, 1)
    wf.add("b", q, 2).after(a)
    await wf.submit()

    const r = await done(wf)
    assert.equal(r.state, "failed")
    assert.equal(r.tasks[0]!.state, "failed")
    assert.equal(r.tasks[0]!.reason, new ResultTooLargeError().message)
    assert.equal(r.tasks[1]!.state, "cancelled")
    assert.equal(ran, 1, "b never ran")
    // Go succeedWith: the handler succeeded, so the worker counts it so; the queue's totals and the store carry the failure.
    assert.equal(worker.metrics.failed, 0)
    assert.equal(worker.metrics.successful, 1)
    assert.equal(q.inspector!.failed, 1, "the queue counts it failed")

    // the worker is fine: a plain job on the same queue still runs
    const again = q.add(3)
    await again!.wait()
    assert.equal(ran, 2)
  })

  test("a result that is not JSON fails the task", async () => {
    const store = new MemoryWorkflowStore()
    const q = new ResultWorker<number, unknown>(() => 10n).bindQueue()
    const wf = wfOf(store, "rj")
    wf.add("a", q, 1)
    await wf.submit()

    const r = await done(wf)
    assert.equal(r.state, "failed")
    assert.equal(r.tasks[0]!.state, "failed")
    assert.match(r.tasks[0]!.reason!, /^varmq: task result: /)
  })

  test("cancel skips queued tasks: they end cancelled without running", async () => {
    const store = new MemoryWorkflowStore()
    let ran = 0
    const w = new Worker<number>(() => void ran++)
    const q = w.bindQueue()
    w.pause()
    await w.waitUntilPaused()

    const wf = wfOf(store, "cq")
    const a = wf.add("a", q, 1)
    wf.add("b", q, 2).after(a)
    await wf.submit()
    await wf.cancel()
    w.resume()

    const r = await done(wf)
    assert.equal(r.state, "cancelled")
    assert.equal(r.tasks[0]!.state, "cancelled")
    assert.equal(r.tasks[0]!.reason, "workflow cancelled")
    assert.equal(r.tasks[1]!.state, "cancelled")
    await w.wait()
    assert.equal(ran, 0, "the queued task never ran")
    assert.equal(q.len, 0)
  })

  test("cancelling a waiting task by its job cancels its dependents; the workflow fails", async () => {
    const store = new MemoryWorkflowStore()
    let ran = 0
    const w = new Worker<number>(() => void ran++)
    const storage = new MemoryQueue<JobCell>()
    const q = w.withQueue(storage)
    w.pause()
    await w.waitUntilPaused()

    const wf = wfOf(store, "rc")
    const a = wf.add("a", q, 1)
    wf.add("b", q, 2).after(a)
    await wf.submit()
    assert.equal(q.len, 1, "a waits, b waits on a")
    const job = storage.values()[0]!
    assert.equal(job.id, "wf:rc:a")
    await job.cancel()
    w.resume()

    const r = await done(wf)
    assert.equal(r.state, "failed")
    assert.equal(r.tasks[0]!.state, "cancelled")
    assert.equal(r.tasks[1]!.state, "cancelled")
    await w.wait()
    assert.equal(ran, 0, "neither task ran")
  })

  test("purging the queue cancels waiting tasks; nothing runs", async () => {
    const store = new MemoryWorkflowStore()
    let ran = 0
    const w = new Worker<number>(() => void ran++)
    const q = w.bindQueue()
    w.pause()
    await w.waitUntilPaused()

    const wf = wfOf(store, "purge")
    const a = wf.add("a", q, 1)
    wf.add("b", q, 2).after(a)
    await wf.submit()
    q.purge()

    const r = await done(wf)
    assert.equal(r.state, "failed")
    assert.equal(r.tasks[0]!.state, "cancelled", "purged: cancelled, never completed")
    assert.equal(r.tasks[1]!.state, "cancelled")
    w.resume()
    await w.wait()
    assert.equal(ran, 0)
  })

  for (const tc of [
    {
      name: "an opened handle follows the frozen choice",
      id: "frozen-open",
      want: "cancelled",
      undos: 0,
      cancel: (s: MemoryWorkflowStore, id: string) => Workflow.open(s, id).cancel(),
    },
    {
      name: "store undo=true overrides",
      id: "frozen-undo",
      want: "compensated",
      undos: 1,
      cancel: (s: MemoryWorkflowStore, id: string) => s.cancel(id, true),
    },
  ]) {
    test(`undoOnCancel is kept with the workflow: ${tc.name}`, async () => {
      const store = new MemoryWorkflowStore()
      const started = new Deferred<void>()
      const release = new Deferred<void>()
      let undos = 0
      const q = new Worker<number>(
        async (job) => {
          if (job.data === 2) {
            started.resolve()
            await release.promise
          } else if (job.data === 10) undos++
        },
        { concurrency: 2 },
      ).bindQueue()

      const wf = wfOf(store, tc.id, { undoOnCancel: false })
      const a = wf.add("a", q, 1).undo(q, 10)
      wf.add("b", q, 2).after(a)
      await wf.submit()

      await started.promise // a completed, b runs
      await tc.cancel(store, tc.id)
      release.resolve()

      const r = await done(wf)
      assert.equal(r.state, tc.want)
      assert.equal(undos, tc.undos)
      assert.equal(r.undoOnCancel, tc.undos === 1, "the record shows the cancel's choice")
    })
  }

  test("undo runs after a failure, on its own queue; an undo's result is not kept", async () => {
    const store = new MemoryWorkflowStore()
    const log: string[] = []
    const q = new ErrWorker<string>((job) => {
      log.push(job.data)
      return job.data === "b" ? new Error("no") : null
    }).bindQueue()
    const undoQ = new ResultWorker<string, string>((job) => {
      log.push(job.data)
      return "ignored"
    }).bindQueue()

    const wf = wfOf(store, "saga")
    const a = wf.add("a", q, "a").undo(undoQ, "undo-a")
    wf.add("b", q, "b").after(a)
    await wf.submit()

    const r = await done(wf)
    assert.equal(r.state, "compensated")
    assert.deepEqual(log, ["a", "b", "undo-a"])
    assert.equal(r.tasks[0]!.undo!.state, "completed")
    assert.equal(r.tasks[0]!.resultSize, 0, "an undo's result is not kept")
  })

  test("TaskContext.from: results, failed deps, strangers and undo context", async () => {
    const store = new MemoryWorkflowStore()
    assert.equal(TaskContext.from({ id: "p", data: 1 } as never), undefined, "not a varmq job")

    let plainCtx: TaskContext | undefined | null = null
    const plainQ = new Worker<number>((job) => {
      plainCtx = TaskContext.from(job) ?? undefined
    }).bindQueue()
    await plainQ.add(1)!.wait()
    assert.equal(plainCtx, undefined, "a plain job is no task")

    const seen: Record<string, unknown> = {}
    const q = new ResultWorker<string, string>(
      async (job) => {
        switch (job.data) {
          case "bad":
          case "boom":
            throw new Error(job.data)
          case "join": {
            const tc = TaskContext.from(job)!
            seen.name = tc.name
            seen.wf = tc.workflowId
            seen.undo = tc.undo
            seen.up = await tc.result("up")
            seen.stranger = await tc.result("stranger").catch((e: Error) => e.name)
            seen.failedDep = await tc.result("bad").catch((e: Error) => e.name)
            seen.failed = await tc.failed("bad")
            seen.okDep = await tc.failed("up")
            seen.strangerFailed = await tc.failed("stranger")
            break
          }
          case "undo-up": {
            const tc = TaskContext.from(job)!
            seen.undoOwn = await tc.result("up")
            seen.undoCtx = tc.undo
            break
          }
        }
        return job.data === "up" ? "file" : job.data
      },
      { concurrency: 2 },
    ).bindQueue()

    const wf = wfOf(store, "tof")
    const up = wf.add("up", q, "up").undo(q, "undo-up")
    const bad = wf.add("bad", q, "bad").after(up)
    const join = wf.add("join", q, "join").after(up, bad).always()
    wf.add("boom", q, "boom").after(join)
    await wf.submit()

    const r = await done(wf)
    assert.equal(r.state, "compensated", "boom fails the workflow; up is undone")
    assert.deepEqual(seen, {
      name: "join",
      wf: "tof",
      undo: false,
      up: "file",
      stranger: "NoResultError",
      failedDep: "DepFailedError",
      failed: true,
      okDep: false,
      strangerFailed: false,
      undoOwn: "file",
      undoCtx: true,
    })
  })

  test("a duplicate finish of an ended task changes nothing: no second push, no second undo", async () => {
    const store = new MemoryWorkflowStore()
    const ran: string[] = []
    const w = new Worker<string>((job) => {
      ran.push(job.data)
      if (job.data === "b") throw new Error("b fails")
    })
    const q = w.bindQueue()
    const wf = wfOf(store, "dup")
    const a = wf.add("a", q, "a").undo(q, "undo-a")
    wf.add("b", q, "b").after(a)
    await wf.submit()

    const first = await done(wf)
    assert.equal(first.state, "compensated")
    assert.deepEqual(ran, ["a", "b", "undo-a"])

    // a manual replay of every finish must be safe
    store.finish(end("dup", "a", "completed"))
    store.finish(end("dup", "b", "failed", { reason: "b fails" }))
    store.finish(end("dup", "a", "completed", { undo: true }))
    await w.wait()
    assert.deepEqual(ran, ["a", "b", "undo-a"], "nothing ran twice")
    assert.deepEqual(await store.record("dup"), first, "the record did not change")
  })

  test("non-workflow jobs are unchanged", async () => {
    const handled: number[] = []
    const w = new Worker<number>((job) => {
      if (job.data === 2) throw new Error("bad")
      handled.push(job.data)
    })
    const q = w.bindQueue()
    const j1 = q.add(1)
    const j2 = q.add(2)
    await j1!.wait()
    await j2!.wait()
    assert.deepEqual(handled, [1])
    assert.equal(w.metrics.completed, 2)
    assert.equal(w.metrics.failed, 1)
  })

  test("a tagged job that was never submitted runs without a store check", async () => {
    let ran = 0
    const w = new Worker<number>(() => void ran++)
    const q = w.bindQueue()
    const item = q.workflowItem(1)
    const job = item.build("wf:u:a", { wf: "u", task: "a" })
    assert.equal((item.target.queue as MemoryTarget).push(job, 0), true)
    await w.wait()
    assert.equal(ran, 1)
    assert.equal((job as JobCell).isClosed, true)
  })

  test("promotion ignores capacity of the queue", async () => {
    const store = new MemoryWorkflowStore()
    const w = new Worker<number>(() => {}, { autoRun: false })
    const q = w.bindQueue({ capacity: 1 })
    const pq = w.bindPriorityQueue({ capacity: 1 })

    const wf = wfOf(store, "cap")
    const a = wf.add("a", q, 1)
    wf.add("b", q, 2).after(a)
    wf.add("c", pq, 3).after(a)
    await wf.submit()

    assert.equal(q.add(9), null, "root a fills q")
    assert.notEqual(pq.add(9, 0), null)
    assert.equal(pq.add(10, 0), null, "pq full")

    store.finish(end("cap", "a", "completed"))
    assert.equal(q.len, 2, "b promoted past capacity")
    assert.equal(pq.len, 2, "c promoted past capacity")
  })

  describe("queue refusals", () => {
    /** Memory storage with no force path: its enqueueOnce can refuse. */
    class RefusingQueue implements IQueue<JobCell> {
      refuse = false
      readonly inner = new MemoryQueue<JobCell>()
      len = () => this.inner.len()
      values = () => this.inner.values()
      purge = () => this.inner.purge()
      close = () => this.inner.close()
      dequeue = () => this.inner.dequeue()
      enqueue = (item: JobCell) => this.inner.enqueue(item)
      enqueueOnce = (item: JobCell, id: string) => (this.refuse ? false : this.inner.enqueueOnce(item, id))
    }

    test("a refused push fails the task, closes the job and cancels its dependents", async () => {
      const store = new MemoryWorkflowStore()
      const w = new Worker<number>(() => {}, { autoRun: false })
      const rq = new RefusingQueue()
      const q = w.withQueue(rq)

      const wf = wfOf(store, "ref")
      const a = wf.add("a", q, 1)
      const b = wf.add("b", q, 2).after(a)
      wf.add("c", q, 3).after(b)
      const plan = wf.plan()
      const bJob = plan.tasks[1]!.item as JobCell
      await store.submit(plan)
      const submitted = q.submitted

      rq.refuse = true
      store.finish(end("ref", "a", "completed"))

      const r = await store.record("ref")
      assert.equal(r.tasks[1]!.state, "failed")
      assert.equal(r.tasks[1]!.reason, refusedPromotion)
      assert.equal(r.tasks[2]!.state, "cancelled")
      assert.equal(r.state, "failed")
      assert.equal(r.tasks[1]!.enqueuedAt, 0, "refused: never enqueued")
      assert.equal(bJob.isClosed, true, "the refused job is closed, so its waiters release")
      assert.equal(q.submitted, submitted, "a refusal is not counted")
    })

    test("a refused root fails at submit, stored", async () => {
      const store = new MemoryWorkflowStore()
      const w = new Worker<number>(() => {}, { autoRun: false })
      const rq = new RefusingQueue()
      rq.refuse = true
      const q = w.withQueue(rq)

      const wf = wfOf(store, "root")
      wf.add("a", q, 1)
      await wf.submit()
      const r = await store.record("root")
      assert.equal(r.state, "failed")
      assert.equal(r.tasks[0]!.reason, refusedPromotion)
    })

    test("a throwing target push counts as a refusal and strands nothing", async () => {
      const store = new MemoryWorkflowStore()
      const q = new FakeMemQueue<number>("boom")
      const target = q.target as { push: MemoryTarget["push"] }
      let calls = 0
      target.push = () => {
        calls++
        throw new Error("storage exploded")
      }
      const wf = wfOf(store, "thr")
      const a = wf.add("a", q, 1)
      wf.add("b", q, 2).after(a)
      await wf.submit() // does not reject
      assert.equal(calls, 1)
      const r = await store.record("thr")
      assert.equal(r.state, "failed")
      assert.equal(r.tasks[0]!.reason, refusedPromotion)
      assert.equal(r.tasks[1]!.state, "cancelled", "dependents are not stranded pending")
    })
  })

  describe("workflowItem on every handle", () => {
    test("in-memory handles: scope, priority flag, distinct queue ids, tagged jobs", () => {
      const w = new Worker<number>(() => {}, { autoRun: false })
      const ew = new ErrWorker<number>(() => null, { autoRun: false })
      const rw = new ResultWorker<number, number>((j) => j.data, { autoRun: false })
      const handles = [
        [w.bindQueue(), false],
        [w.bindPriorityQueue(), true],
        [ew.bindQueue(), false],
        [ew.bindPriorityQueue(), true],
        [rw.bindQueue(), false],
        [rw.bindPriorityQueue(), true],
      ] as const
      const ids = new Set<string>()
      for (const [h, priority] of handles) {
        const item = h.workflowItem(7)
        assert.equal(item.target.scope, memoryScope())
        assert.equal(item.target.priority, priority)
        ids.add(item.target.queueId)
        const job = item.build("wf:x:a", { wf: "x", task: "a" }) as JobCell<number>
        assert.ok(job instanceof JobCell)
        assert.equal(job.id, "wf:x:a")
        assert.equal(job.data, 7)
        assert.deepEqual(job.taskTag(), { wf: "x", task: "a" })
      }
      assert.equal(ids.size, 6)
    })

    test("an in-memory target refuses a non-job; custom priority storage with no force path takes a root", async () => {
      const w = new Worker<number>(() => {}, { autoRun: false })
      const item = w.bindQueue().workflowItem(1)
      assert.equal((item.target.queue as MemoryTarget).push("not a job", 0), false)

      class PlainPriority implements IPriorityQueue<JobCell> {
        readonly inner = new MemoryPriorityQueue<JobCell>()
        len = () => this.inner.len()
        values = () => this.inner.values()
        purge = () => this.inner.purge()
        close = () => this.inner.close()
        dequeue = () => this.inner.dequeue()
        enqueue = (item: JobCell, prio: number) => this.inner.enqueue(item, prio)
        enqueueOnce = (item: JobCell, prio: number, id: string) => this.inner.enqueueOnce(item, prio, id)
      }
      const h = w.withPriorityQueue(new PlainPriority())
      const wf = new Workflow(new MemoryWorkflowStore(), { id: "pq" })
      wf.add("a", h, 1)
      await wf.submit()
      assert.equal(h.len, 1)
    })

    test("a priority on a FIFO queue is a plan error; on a priority queue it is kept", () => {
      const w = new Worker<number>(() => {}, { autoRun: false })
      const wf = new Workflow(new MemoryWorkflowStore(), { id: "pr" })
      wf.add("a", w.bindQueue(), 1).priority(3)
      assert.throws(() => wf.plan(), /priority on a FIFO queue/)
      const ok = new Workflow(new MemoryWorkflowStore(), { id: "pr2" })
      ok.add("a", w.bindPriorityQueue(), 1).priority(3)
      assert.equal(ok.plan().tasks[0]!.priority, 3)
    })

    test("durable producer handles need a queue identity and scope; a memory store refuses them", () => {
      const bare = new ProducerQueue<number>(new ScopedStorage("", ""))
      assert.throws(() => bare.workflowItem(1), ScopeMismatchError)

      const named = new ScopedStorage("q-d", "scope-d")
      const handles = [
        new ProducerQueue<number>(named),
        new ProducerErrQueue<number>(named),
        new ProducerResultQueue<number, number>(named),
      ]
      for (const h of handles) {
        const item = h.workflowItem(5)
        assert.deepEqual(
          { q: item.target.queueId, s: item.target.scope, p: item.target.priority, storage: item.target.queue === named },
          { q: "q-d", s: "scope-d", p: false, storage: true },
        )
        const env = JSON.parse(item.build("wf:x:a:undo", { wf: "x", task: "a", undo: true }) as string)
        assert.equal(env.id, "wf:x:a:undo")
        assert.equal(env.status, "Created")
        assert.deepEqual([env.data, env.wf, env.task, env.undo], [5, "x", "a", true])
        assert.equal(typeof env.enqueued_at, "number")
      }

      const wf = new Workflow(new MemoryWorkflowStore(), { id: "mm" })
      wf.add("a", handles[0]!, 1)
      let err: WorkflowPlanError | undefined
      try {
        wf.plan()
      } catch (e) {
        err = e as WorkflowPlanError
      }
      assert.ok(err?.has(ScopeMismatchError), "memory store, durable queue")
    })
  })

  describe("durable task priority", () => {
    /** A priority mock that names its queue and scope, as workflow tasks need. */
    class ScopedPriorityStorage extends MockPersistentPriorityQueue {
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
    }

    test("durable priority handles (producer and bound) mark the target as priority; FIFO ones do not", () => {
      const storage = new ScopedPriorityStorage("qp", "sp")
      const worker = new Worker<number>(() => {}, { autoRun: false })
      const handles = [new ProducerPriorityQueue<number>(storage), worker.withPriorityQueue(storage)]
      for (const h of handles) assert.equal(h.workflowItem(1).target.priority, true)
      assert.equal(new ProducerQueue<number>(new ScopedStorage("qf", "sp")).workflowItem(1).target.priority, false)
      assert.equal(worker.withQueue(new ScopedStorage("qf2", "sp")).workflowItem(1).target.priority, false)
    })

    test("priority() on a durable priority queue lands in the plan; on a durable FIFO queue it is a plan error", () => {
      const store = new FakeStore("sp")
      const prio = new ProducerPriorityQueue<number>(new ScopedPriorityStorage("qp", "sp"))
      const fifo = new ProducerQueue<number>(new ScopedStorage("qf", "sp"))

      const ok = new Workflow(store, { id: "dp" })
      ok.add("a", prio, 1).priority(-4)
      const task = ok.plan().tasks[0]!
      assert.deepEqual([task.priority, task.hasPriority], [-4, true])

      const bad = new Workflow(store, { id: "df" })
      bad.add("a", fifo, 1).priority(3)
      assert.throws(() => bad.plan(), /priority on a FIFO queue/)
    })
  })

  describe("reserved wf: job ids", () => {
    test("plain adds are refused on every in-memory handle, and by a generated id", () => {
      const w = new Worker<number>(() => {}, { autoRun: false })
      const q = w.bindQueue()
      assert.equal(q.add(1, { jobId: "wf:x:a" }), null, "memory queue")
      assert.notEqual(q.add(1, { jobId: "wfx" }), null, "other ids are fine")
      assert.equal(w.bindPriorityQueue().add(1, 0, { jobId: "wf:x:a" }), null, "priority queue")

      const g = new Worker<number>(() => {}, { autoRun: false, jobIdGenerator: () => "wf:gen" })
      assert.equal(g.bindQueue().add(1), null, "generated id")

      const ew = new ErrWorker<number>(() => null, { autoRun: false })
      assert.equal(ew.bindQueue().add(1, { jobId: "wf:x:a" }), null, "err queue")
      assert.equal(ew.bindPriorityQueue().add(1, 0, { jobId: "wf:x:a" }), null, "err priority queue")
      const rw = new ResultWorker<number, number>((j) => j.data, { autoRun: false })
      assert.equal(rw.bindQueue().add(1, { jobId: "wf:x:a" }), null, "result queue")
      assert.equal(rw.bindPriorityQueue().add(1, 0, { jobId: "wf:x:a" }), null, "result priority queue")
    })

    test("a durable producer refuses them too", async () => {
      const s = new ScopedStorage("q", "s")
      const p = new ProducerQueue<number>(s)
      assert.equal(await p.add(1, { jobId: "wf:x:a" }), null)
      assert.equal(await s.len(), 0)
      assert.notEqual(await p.add(1, { jobId: "plain" }), null)
      const pp = new ProducerPriorityQueue<number>(new ScopedStorage("q2", "s") as never)
      assert.equal(await pp.add(1, 0, { jobId: "wf:x:a" }), null)
    })
  })

  describe("local queue pokes", () => {
    test("submit pokes root queues even when it fails; cancel pokes undo queues (plan, or an opened handle's record)", async () => {
      const store = new MemoryWorkflowStore()
      const q = new FakeMemQueue<number>("pq")
      const u = new FakeMemQueue<number>("pu")
      const poked: string[] = []
      const pokers = ["pq", "pu"].map((id) => registerPoker(id, () => poked.push(id)))
      try {
        const wf = wfOf(store, "pk")
        wf.add("a", q, 1).undo(u, 2)
        await wf.submit()
        assert.deepEqual(poked.splice(0), ["pq"])
        await wf.cancel()
        assert.deepEqual(poked.splice(0), ["pu"])
        await Workflow.open(store, "pk", { pollMs: 1 }).cancel()
        assert.deepEqual(poked.splice(0), ["pu"])

        const failing = new MemoryWorkflowStore()
        failing.submit = async () => {
          throw new Error("lost reply")
        }
        const bad = wfOf(failing, "pk2")
        bad.add("a", q, 1)
        await assert.rejects(bad.submit(), /lost reply/)
        assert.equal(bad.submitted, false)
        assert.deepEqual(poked.splice(0), ["pq"], "woken on error too: the store may have committed")
      } finally {
        pokers.forEach(unregisterPoker)
      }
    })

    test("pokeLocal reaches every poker of a queue id once, and none after unregister", () => {
      const hits: string[] = []
      const p1 = registerPoker("shared", () => hits.push("w1"))
      const p2 = registerPoker("shared", () => hits.push("w2"))
      pokeLocal(["shared", "nothing-bound"])
      assert.deepEqual(hits.splice(0).sort(), ["w1", "w2"])
      unregisterPoker(p1)
      pokeLocal(["shared"])
      assert.deepEqual(hits.splice(0), ["w2"])
      unregisterPoker(p2)
      unregisterPoker(p2) // idempotent
      pokeLocal(["shared"])
      assert.deepEqual(hits, [])
    })

    test("a throwing poker does not stop the others", () => {
      const hits: string[] = []
      const a = registerPoker("t", () => {
        throw new Error("poke boom")
      })
      const b = registerPoker("t", () => hits.push("b"))
      assert.doesNotThrow(() => pokeLocal(["t"]))
      assert.deepEqual(hits, ["b"])
      unregisterPoker(a)
      unregisterPoker(b)
    })
  })

  test("a paused worker holds workflow tasks; resume runs them in order", async () => {
    const store = new MemoryWorkflowStore()
    const log: string[] = []
    const w = new Worker<string>((job) => void log.push(job.data))
    const q = w.bindQueue()
    w.pause()
    await w.waitUntilPaused()
    const wf = wfOf(store, "rs")
    const a = wf.add("a", q, "a")
    wf.add("b", q, "b").after(a)
    await wf.submit()
    await tick()
    assert.deepEqual(log, [])
    w.resume()
    const r = await done(wf)
    assert.equal(r.state, "completed")
    assert.deepEqual(log, ["a", "b"])
  })
})
