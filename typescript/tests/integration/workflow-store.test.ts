import { afterEach, describe, test } from "node:test"
import { strict as assert } from "node:assert"
import {
  DepFailedError,
  InvalidStoreError,
  NoResultError,
  ScopeMismatchError,
  ScopeRegisteredError,
  WorkflowExistsError,
  WorkflowNotFoundError,
} from "../../src/errors.ts"
import { remoteResultLimit } from "../../src/job/job.ts"
import { MemoryWorkflowStore, maxWorkflowsOffset, memoryScope } from "../../src/workflow/memory-store.ts"
import {
  lookupWorkflowStore,
  registerWorkflowStore,
  unregisterWorkflowStore,
  workflowStores,
} from "../../src/workflow/store.ts"
import { TaskContext } from "../../src/workflow/context.ts"
import { Workflow } from "../../src/workflow/workflow.ts"
import type { TaskEnd, TaskRecord, WorkflowRecord } from "../../src/workflow/types.ts"
import { Clock, FakeJob, FakeMemQueue, FakeStore } from "../workflow-fixtures.ts"

function newStore(opts: { resultLimit?: number; retentionMs?: number } = {}) {
  const clock = new Clock()
  return { s: new MemoryWorkflowStore({ ...opts, now: clock.now }), clock }
}

const end = (wf: string, task: string, outcome: TaskEnd["outcome"], extra: Partial<TaskEnd> = {}): TaskEnd => ({
  workflow: wf,
  task,
  outcome,
  ...extra,
})

const times = (r: TaskRecord) => ({ enqueuedAt: r.enqueuedAt, startedAt: r.startedAt, finishedAt: r.finishedAt })
const ids = (rs: WorkflowRecord[]) => rs.map((r) => r.id)

describe("MemoryWorkflowStore submit", () => {
  test("idempotent per id and hash; other plan is WorkflowExistsError; tags bind to the store", async () => {
    const { s } = newStore()
    assert.equal(s.scopeId(), memoryScope())
    const q = new FakeMemQueue<number>("q")
    const mk = (data: number) => {
      const wf = new Workflow(s, { id: "idem" })
      const a = wf.add("a", q, data)
      wf.add("b", q, 2).after(a)
      return wf
    }

    await mk(1).submit()
    assert.equal(q.len, 1, "root pushed")
    await mk(1).submit() // same plan: success
    assert.equal(q.len, 1, "a repeat pushes nothing")
    await assert.rejects(mk(5).submit(), WorkflowExistsError)
    assert.equal((await s.record("idem")).state, "running")

    assert.equal(q.jobs[0]!.job.tag.store, s, "the tag is bound to the store")
  })

  test("a durable or empty plan is refused and nothing is kept", async () => {
    const { s } = newStore()
    await assert.rejects(
      s.submit({ id: "dur", failFast: false, undoOnCancel: true, hash: "h", tasks: [{ name: "a", jobId: "", queueId: "q", queue: "storage", item: "{}", priority: 0, hasPriority: false, deps: [], always: false }] }),
      ScopeMismatchError,
    )
    await assert.rejects(s.record("dur"), WorkflowNotFoundError)
    await assert.rejects(s.submit({ id: "empty", failFast: false, undoOnCancel: true, hash: "h", tasks: [] }), /no tasks/)
  })

  test("the plan check covers an undo's queue (Go TestMemPlanCheckUndo)", async () => {
    const { s } = newStore()
    const q = new FakeMemQueue<number>("q")
    const wf = new Workflow(s, { id: "pc" })
    wf.add("a", q, 1).undo(q, 2)
    const plan = wf.plan()
    plan.tasks[0]!.undo!.queue = undefined
    await assert.rejects(s.submit(plan), (e: Error) => e instanceof ScopeMismatchError && e.message.includes('task "a undo"'))
    await assert.rejects(s.record("pc"), WorkflowNotFoundError)
  })

  test("a workflow in another scope's store is refused at plan time", async () => {
    const wf = new Workflow(new FakeStore("redis://x"))
    wf.add("a", new FakeMemQueue<number>("q"), 1)
    assert.throws(() => wf.plan(), /different storage scopes/)
  })
})

describe("MemoryWorkflowStore record and finish", () => {
  test("record, idempotent finish, absorbed failure, copies", async () => {
    const { s, clock } = newStore()
    const fifo = new FakeMemQueue<number>("fifo")
    const prio = new FakeMemQueue<number>("prio", true)
    const wf = new Workflow(s, { id: "rec" })
    const a = wf.add("a", fifo, 1)
    const b = wf.add("b", prio, 2).after(a).priority(2).undo(fifo, 9)
    wf.add("c", fifo, 3).after(a, b).always()
    await wf.submit()

    const t0 = clock.t
    const r = await s.record("rec")
    assert.deepEqual(r, {
      id: "rec", state: "running", createdAt: t0, finishedAt: 0, undoOnCancel: true,
      tasks: [
        { name: "a", state: "pending", deps: [], queueId: "fifo", jobId: "wf:rec:a", always: false, reason: "", resultSize: 0, enqueuedAt: t0, startedAt: 0, finishedAt: 0 },
        {
          name: "b", state: "waiting", deps: ["a"], queueId: "prio", jobId: "wf:rec:b", always: false, reason: "", resultSize: 0, enqueuedAt: 0, startedAt: 0, finishedAt: 0,
          undo: { name: "b", state: "waiting", queueId: "fifo", jobId: "wf:rec:b:undo", reason: "", enqueuedAt: 0, startedAt: 0, finishedAt: 0 },
        },
        { name: "c", state: "waiting", deps: ["a", "b"], queueId: "fifo", jobId: "wf:rec:c", always: true, reason: "", resultSize: 0, enqueuedAt: 0, startedAt: 0, finishedAt: 0 },
      ],
    })
    assert.equal(fifo.len, 1)

    r.tasks[1]!.deps![0] = "changed"
    assert.deepEqual((await s.record("rec")).tasks[1]!.deps, ["a"], "a record is a copy")

    s.finish(end("rec", "a", "completed", { result: '{"x":1}' }))
    assert.equal(prio.len, 1)
    assert.equal(prio.jobs[0]!.prio, 2, "pushed at the task's priority")
    s.finish(end("rec", "b", "failed", { reason: "boom" }))
    assert.equal(fifo.len, 2, "c is Always: runs anyway")

    const r2 = await s.record("rec")
    assert.equal(r2.tasks[0]!.state, "completed")
    assert.equal(r2.tasks[0]!.resultSize, 7)
    assert.equal(r2.tasks[1]!.state, "failed")
    assert.equal(r2.tasks[1]!.reason, "boom")
    assert.equal(r2.tasks[2]!.state, "pending")
    assert.equal(r2.finishedAt, 0)

    clock.advance(1000)
    s.finish(end("rec", "c", "completed"))
    const r3 = await s.record("rec")
    assert.equal(r3.state, "completed", "b's failure is absorbed by Always c")
    assert.equal(r3.finishedAt, clock.t)

    await assert.rejects(s.record("nope"), WorkflowNotFoundError)
    assert.throws(() => s.finish(end("nope", "a", "completed")), WorkflowNotFoundError)
    assert.throws(() => s.finish(end("rec", "zzz", "completed")), /no task/)
  })

  test("a duplicate finish does not double-apply (redelivery)", async () => {
    const { s, clock } = newStore()
    const q = new FakeMemQueue<number>("q")
    const wf = new Workflow(s, { id: "dup" })
    const a = wf.add("a", q, 1)
    wf.add("b", q, 2).after(a)
    await wf.submit()

    s.finish(end("dup", "a", "completed", { result: "1" }))
    const afterFirst = await s.record("dup")
    assert.equal(q.len, 2)
    clock.advance(500)
    s.finish(end("dup", "a", "completed", { result: "2" }))
    s.finish(end("dup", "a", "failed", { reason: "late" }))
    assert.equal(q.len, 2, "nothing pushed twice")
    assert.deepEqual(await s.record("dup"), afterFirst, "record unchanged")
    assert.equal(await s.depResult("dup", "a"), "1", "first result kept")

    // finishTask is the same operation, through the store contract
    assert.deepEqual(await s.finishTask("q", "ack", end("dup", "a", "completed")), { pushed: [], ok: true })
    assert.deepEqual(await s.finishTask("q", "ack", end("dup", "b", "completed")), { pushed: [], ok: true })
    assert.deepEqual(await s.finishTask("q", "ack", end("dup", "b", "completed")), { pushed: [], ok: true }, "re-finish")
    assert.equal((await s.record("dup")).state, "completed")
    assert.equal((await s.finishTask("q", "ack", end("nope", "a", "completed"))).ok, false)
  })
})

describe("MemoryWorkflowStore retention", () => {
  test("ended workflows are swept by a later submit once past retention", async () => {
    const { s, clock } = newStore({ retentionMs: 3_600_000 })
    const q = new FakeMemQueue<number>("q")
    const one = (id: string, data: number) => {
      const wf = new Workflow(s, { id })
      wf.add("a", q, data)
      return wf
    }

    await one("old", 1).submit()
    await one("live", 1).submit()
    s.finish(end("old", "a", "completed"))

    clock.advance(59 * 60_000)
    await one("x1", 1).submit()
    await s.record("old") // inside retention

    clock.advance(2 * 60_000)
    await one("x2", 1).submit() // sweeps
    await assert.rejects(s.record("old"), WorkflowNotFoundError)
    await s.record("live") // running workflows stay

    assert.deepEqual(ids(await s.workflows("", 0, 10)), ["x2", "x1", "live"])
    assert.deepEqual(await s.workflowCounts(), { running: 3 }, "a swept workflow does not count")
    await one("old", 7).submit() // a swept id is free again
  })

  test("retention boundary: kept at exactly the retention time minus one ms, swept at it", async () => {
    const { s, clock } = newStore({ retentionMs: 1000 })
    const q = new FakeMemQueue<number>("q")
    const mk = (id: string) => {
      const wf = new Workflow(s, { id })
      wf.add("a", q, 1)
      return wf
    }
    await mk("e").submit()
    s.finish(end("e", "a", "completed"))
    clock.advance(999)
    await mk("t1").submit()
    await s.record("e")
    clock.advance(1)
    await mk("t2").submit()
    await assert.rejects(s.record("e"), WorkflowNotFoundError)
  })

  test("retention 0 sweeps every ended workflow and compacts the list", async () => {
    const { s } = newStore({ retentionMs: 0 })
    const q = new FakeMemQueue<number>("q")
    for (let i = 0; i < 32; i++) {
      const wf = new Workflow(s, { id: `c${i}` })
      const a = wf.add("a", q, i)
      wf.add("b", q, i).after(a)
      await wf.submit()
      s.finish(end(`c${i}`, "a", "completed"))
      await s.workflows("", 0, 5)
      s.finish(end(`c${i}`, "b", "completed"))
    }
    const last = new Workflow(s, { id: "last" })
    last.add("a", q, 0)
    await last.submit()
    assert.deepEqual(ids(await s.workflows("", 0, 100)), ["last"])
    assert.equal((s as unknown as { order: unknown[] }).order.length, 1, "compacted once most of it is gone")
  })
})

describe("MemoryWorkflowStore listing", () => {
  test("newest first, offset and limit, state filter, counts", async () => {
    const { s, clock } = newStore()
    const q = new FakeMemQueue<number>("q")
    for (const id of ["w1", "w2", "w3", "w4"]) {
      const wf = new Workflow(s, { id })
      wf.add("a", q, 1)
      await wf.submit()
      clock.advance(1)
    }
    s.finish(end("w2", "a", "completed"))
    s.finish(end("w3", "a", "failed"))

    assert.deepEqual(ids(await s.workflows("", 0, 10)), ["w4", "w3", "w2", "w1"])
    assert.deepEqual(ids(await s.workflows("", 1, 2)), ["w3", "w2"])
    assert.deepEqual(ids(await s.workflows("running", 0, 10)), ["w4", "w1"])
    assert.deepEqual(ids(await s.workflows("failed", 0, 10)), ["w3"])
    assert.deepEqual(await s.workflows("", Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER), [])
    assert.deepEqual(await s.workflows("", 0, 0), [])
    assert.deepEqual(await s.workflowCounts(), { running: 2, completed: 1, failed: 1 })
  })

  test("workflows of one ms list by id, and limit-1 pages tile", async () => {
    const { s, clock } = newStore()
    const q = new FakeMemQueue<number>("q")
    for (const id of ["old", "c", "a", "d", "b"]) {
      const wf = new Workflow(s, { id })
      wf.add("a", q, 1)
      await wf.submit()
      if (id === "old") clock.advance(1) // the rest share one ms
    }
    const list = ids(await s.workflows("", 0, 10))
    assert.deepEqual(list, ["a", "b", "c", "d", "old"])
    const paged: string[] = []
    for (let off = 0; off < 5; off++) {
      const keys = await s.workflowKeys("", off, 1)
      assert.equal(keys.length, 1)
      paged.push(keys[0]!.id)
    }
    assert.deepEqual(paged, list)
  })

  test("a clock stepped back does not date a workflow before an earlier one", async () => {
    const { s, clock } = newStore()
    const q = new FakeMemQueue<number>("q")
    for (const [id, ms] of [["a", 100], ["b", 200], ["c", 150]] as const) {
      clock.t = ms
      const wf = new Workflow(s, { id })
      wf.add("a", q, 1)
      await wf.submit()
    }
    assert.deepEqual(ids(await s.workflows("", 0, 1)), ["b"], "b and c tie at 200: by id")
    assert.equal((await s.record("c")).createdAt, 200, "clamped to b's")
    assert.deepEqual(ids(await s.workflows("", 0, 10)), ["b", "c", "a"])

    // c ends while the clock is still back: it never ends before it began
    clock.t = 160
    await s.cancel("c")
    s.finish(end("c", "a", "cancelled"))
    const r = await s.record("c")
    assert.ok(r.finishedAt! >= r.createdAt)
    assert.equal(r.state, "cancelled")
  })

  test("a state-filtered listing scans at most maxWorkflowsOffset + limit workflows", async () => {
    const { s, clock } = newStore()
    const t0 = clock.t
    const q = new FakeMemQueue<number>("q")
    const n = maxWorkflowsOffset + 2
    for (let i = 0; i < n; i++) {
      const wf = new Workflow(s, { id: `b${i}` })
      wf.add("a", q, 1)
      await wf.submit()
      clock.advance(1)
    }
    s.finish(end("b0", "a", "completed")) // the oldest, past the bound

    assert.deepEqual(await s.workflows("completed", 0, 1), [], "scan stops at maxWorkflowsOffset + limit")
    assert.deepEqual(ids(await s.workflows("completed", 0, 2)), ["b0"], "a bigger limit reaches it")
    assert.deepEqual(ids(await s.workflows("", n - 1, 1)), ["b0"], "no filter: no bound")
    const keys = await s.workflowKeys("running", 1, 2)
    assert.deepEqual(keys, [
      { id: `b${n - 2}`, createdAt: t0 + n - 2 },
      { id: `b${n - 3}`, createdAt: t0 + n - 3 },
    ])
  })
})

describe("MemoryWorkflowStore task times", () => {
  test("enqueued, started and finished, for tasks and their undos", async () => {
    const { s, clock } = newStore()
    const tick = () => (clock.advance(1000), clock.t)
    const task = async (name: string) => (await s.record("w")).tasks.find((t) => t.name === name)!

    const q = new FakeMemQueue<number>("q")
    const wf = new Workflow(s, { id: "w" })
    const a = wf.add("a", q, 1)
    a.undo(q, 1)
    const b = wf.add("b", q, 2).after(a)
    wf.add("c", q, 3).after(b)
    const t0 = clock.t
    await wf.submit()
    assert.deepEqual(times(await task("a")), { enqueuedAt: t0, startedAt: 0, finishedAt: 0 }, "root pushed at submit")
    assert.deepEqual(times(await task("b")), { enqueuedAt: 0, startedAt: 0, finishedAt: 0 }, "waiting: no times")

    const t1 = tick()
    assert.equal(await s.runnable("w", "a", false), true)
    assert.equal(await s.runnable("w", "b", false), false)
    assert.equal((await task("b")).startedAt, 0, "a refused check stamps nothing")

    const t2 = tick()
    s.finish(end("w", "a", "completed"))
    assert.deepEqual(times(await task("a")), { enqueuedAt: t0, startedAt: t1, finishedAt: t2 })
    assert.deepEqual(times(await task("b")), { enqueuedAt: t2, startedAt: 0, finishedAt: 0 }, "released by a's end")

    const t3 = tick()
    s.finish(end("w", "b", "failed"))
    assert.deepEqual(times(await task("b")), { enqueuedAt: t2, startedAt: 0, finishedAt: t3 })
    assert.deepEqual(times(await task("c")), { enqueuedAt: 0, startedAt: 0, finishedAt: t3 }, "cancelled while waiting")
    assert.deepEqual(times((await task("a")).undo!), { enqueuedAt: t3, startedAt: 0, finishedAt: 0 }, "undo pushed")

    const t4 = tick()
    assert.equal(await s.runnable("w", "a", true), true)
    const t5 = tick()
    s.finish(end("w", "a", "completed", { undo: true }))
    assert.deepEqual(times((await task("a")).undo!), { enqueuedAt: t3, startedAt: t4, finishedAt: t5 })
    assert.equal((await task("a")).finishedAt, t2, "the undo leaves the task's own times")

    const ff = new Workflow(s, { id: "ff", failFast: true })
    ff.add("a", q, 1)
    const fb = ff.add("b", q, 2)
    ff.add("c", q, 3).after(fb)
    await ff.submit()
    const t6 = tick()
    s.finish(end("ff", "a", "failed"))
    assert.deepEqual(times((await s.record("ff")).tasks[2]!), { enqueuedAt: 0, startedAt: 0, finishedAt: t6 }, "fail-fast cancels waiting c")
  })
})

describe("MemoryWorkflowStore results", () => {
  test("limit, dep failures, missing results", async () => {
    const { s } = newStore({ resultLimit: 4 })
    const q = new FakeMemQueue<number>("q")
    const wf = new Workflow(s, { id: "res" })
    const a = wf.add("a", q, 1)
    const b = wf.add("b", q, 2)
    const big = wf.add("big", q, 3)
    const none = wf.add("none", q, 4)
    wf.add("d", q, 5).after(a, b, big, none).always()
    await wf.submit()

    await assert.rejects(s.depResult("res", "a"), NoResultError, "not ended yet")

    s.finish(end("res", "a", "completed", { result: "1234" }))
    assert.equal(await s.depResult("res", "a"), "1234")

    s.finish(end("res", "b", "failed"))
    await assert.rejects(s.depResult("res", "b"), DepFailedError)

    s.finish(end("res", "big", "completed", { result: "12345" }))
    await assert.rejects(s.depResult("res", "big"), DepFailedError, "over the limit: failed")
    const r = await s.record("res")
    assert.equal(r.tasks[2]!.state, "failed")
    assert.equal(r.tasks[2]!.reason, "varmq: task result too large")
    assert.equal(r.tasks[2]!.resultSize, 0)

    s.finish(end("res", "none", "completed"))
    await assert.rejects(s.depResult("res", "none"), NoResultError, "completed without a result")
    await assert.rejects(s.depResult("res", "zzz"), NoResultError, "not a task")
    await assert.rejects(s.depResult("nope", "a"), WorkflowNotFoundError)
  })

  test("the limit counts UTF-8 bytes of the JSON, and defaults to the job result limit", async () => {
    const { s } = newStore()
    assert.equal(s.resultLimitBytes, remoteResultLimit)
    const small = newStore({ resultLimit: 5 }).s
    const q = new FakeMemQueue<number>("q")
    const wf = new Workflow(small, { id: "u8" })
    wf.add("a", q, 1)
    wf.add("b", q, 1)
    await wf.submit()
    small.finish(end("u8", "a", "completed", { result: '"é"' })) // 4 bytes
    small.finish(end("u8", "b", "completed", { result: '"éé"' })) // 6 bytes, 4 chars
    const r = await small.record("u8")
    assert.equal(r.tasks[0]!.state, "completed")
    assert.equal(r.tasks[1]!.state, "failed")
  })

  test("an undo's result is dropped, not limited", async () => {
    const { s } = newStore({ resultLimit: 2 })
    const q = new FakeMemQueue<number>("q")
    const wf = new Workflow(s, { id: "ur" })
    const a = wf.add("a", q, 1).undo(q, 2)
    wf.add("b", q, 3).after(a)
    await wf.submit()
    s.finish(end("ur", "a", "completed"))
    s.finish(end("ur", "b", "failed"))
    s.finish(end("ur", "a", "completed", { undo: true, result: "way too long" }))
    const r = await s.record("ur")
    assert.equal(r.state, "compensated")
    assert.equal(r.tasks[0]!.undo!.state, "completed")
  })
})

describe("MemoryWorkflowStore cancel", () => {
  test("cancel overrides, waiting tasks end now, queued ones by the pre-run check", async () => {
    const { s, clock } = newStore()
    const q = new FakeMemQueue<number>("q")
    const wf = new Workflow(s, { id: "cx" })
    const a = wf.add("a", q, 1).undo(q, 10)
    const b = wf.add("b", q, 2).after(a)
    wf.add("c", q, 3).after(b)
    await wf.submit()
    s.finish(end("cx", "a", "completed"))
    while (q.len > 0) q.take() // empty q without closing

    assert.equal(await s.runnable("cx", "b", false), true)
    clock.advance(1000)
    await s.cancel("cx")
    assert.equal(await s.runnable("cx", "b", false), false, "pending b is cancelled by the pre-run check")
    let r = await s.record("cx")
    assert.equal(r.tasks[2]!.state, "cancelled", "waiting c cancelled now")
    assert.deepEqual(times(r.tasks[2]!), { enqueuedAt: 0, startedAt: 0, finishedAt: clock.t }, "stamped at the cancel")
    assert.equal(r.state, "running", "b is still queued")

    s.finish(end("cx", "b", "cancelled"))
    r = await s.record("cx")
    assert.equal(r.state, "compensating")
    assert.equal(r.tasks[0]!.undo!.state, "pending")
    assert.equal(q.len, 1, "a's undo pushed")
    assert.equal(q.take()!.id, "wf:cx:a:undo")
    assert.equal(q.jobs.length, 0)

    assert.equal(await s.runnable("cx", "a", true), true)
    s.finish(end("cx", "a", "completed", { undo: true }))
    r = await s.record("cx")
    assert.equal(r.state, "compensated")
    assert.ok(r.finishedAt! > 0)

    await s.cancel("cx") // cancel of an ended workflow: no-op
    await assert.rejects(s.cancel("nope"), WorkflowNotFoundError)
    await assert.rejects(s.runnable("nope", "a", false), WorkflowNotFoundError)
  })

  test("cancel(undo) overrides the plan's undoOnCancel both ways and the record shows it", async () => {
    for (const [plan, override, want] of [
      [true, false, "cancelled"],
      [false, true, "compensated"],
      [true, undefined, "compensated"],
      [false, undefined, "cancelled"],
    ] as [boolean, boolean | undefined, string][]) {
      const { s } = newStore()
      const q = new FakeMemQueue<number>("q")
      const wf = new Workflow(s, { id: "ov", undoOnCancel: plan })
      const a = wf.add("a", q, 1).undo(q, 2)
      wf.add("b", q, 3).after(a)
      await wf.submit()
      s.finish(end("ov", "a", "completed"))
      assert.equal((await s.record("ov")).undoOnCancel, plan)
      await s.cancel("ov", override)
      assert.equal((await s.record("ov")).undoOnCancel, override ?? plan, "the override is kept")
      s.finish(end("ov", "b", "cancelled"))
      if (want === "compensated") s.finish(end("ov", "a", "completed", { undo: true }))
      assert.equal((await s.record("ov")).state, want, JSON.stringify({ plan, override }))
    }
  })

  test("a failed undo keeps its reason apart from the task's", async () => {
    const { s } = newStore()
    const q = new FakeMemQueue<number>("q")
    const wf = new Workflow(s, { id: "ur" })
    const a = wf.add("a", q, 1).undo(q, 10)
    wf.add("b", q, 2).after(a)
    await wf.submit()
    s.finish(end("ur", "a", "completed"))
    s.finish(end("ur", "b", "failed"))
    let r = await s.record("ur")
    assert.equal(r.state, "compensating")
    assert.equal(r.tasks[0]!.undo!.reason, "")

    s.finish(end("ur", "a", "failed", { reason: "undo boom", undo: true }))
    r = await s.record("ur")
    assert.equal(r.state, "compensation_failed")
    assert.equal(r.tasks[0]!.undo!.state, "failed")
    assert.equal(r.tasks[0]!.undo!.reason, "undo boom")
    assert.equal(r.tasks[0]!.reason, "", "the task's own reason is apart")
  })
})

describe("MemoryWorkflowStore promotion", () => {
  test("a refused push fails the task, cancels its dependents, and closes the job", async () => {
    const { s, clock } = newStore()
    const q = new FakeMemQueue<number>("q")
    const wf = new Workflow(s, { id: "ref" })
    const a = wf.add("a", q, 1)
    const b = wf.add("b", q, 2).after(a)
    wf.add("c", q, 3).after(b)
    const p = wf.plan()
    const bJob = p.tasks[1]!.item as FakeJob<number>
    await s.submit(p)

    q.refuse = true
    s.finish(end("ref", "a", "completed"))
    const r = await s.record("ref")
    assert.equal(r.tasks[1]!.state, "failed")
    assert.equal(r.tasks[1]!.reason, "queue refused promotion")
    assert.equal(r.tasks[2]!.state, "cancelled")
    assert.deepEqual(times(r.tasks[1]!), { enqueuedAt: 0, startedAt: 0, finishedAt: clock.t }, "refused: ended, never enqueued")
    assert.equal(r.tasks[2]!.finishedAt, clock.t)
    assert.equal(r.state, "failed")
    assert.equal(bJob.closed, true, "the refused job is closed, so its waiters release")
  })

  test("a refused root fails at submit, and the submit succeeds", async () => {
    const { s, clock } = newStore()
    const q = new FakeMemQueue<number>("q")
    q.refuse = true
    const wf = new Workflow(s, { id: "root" })
    wf.add("a", q, 1)
    await wf.submit() // stored: the refusal is the task's outcome
    const r = await s.record("root")
    assert.equal(r.state, "failed")
    assert.equal(r.tasks[0]!.reason, "queue refused promotion")
    assert.deepEqual(times(r.tasks[0]!), { enqueuedAt: 0, startedAt: 0, finishedAt: clock.t })
  })

  test("a refused undo push fails that undo", async () => {
    const { s } = newStore()
    const q = new FakeMemQueue<number>("q")
    const u = new FakeMemQueue<number>("u")
    const wf = new Workflow(s, { id: "ru" })
    const a = wf.add("a", q, 1).undo(u, 2)
    wf.add("b", q, 3).after(a)
    await wf.submit()
    s.finish(end("ru", "a", "completed"))
    u.refuse = true
    s.finish(end("ru", "b", "failed"))
    const r = await s.record("ru")
    assert.equal(r.state, "compensation_failed")
    assert.equal(r.tasks[0]!.undo!.reason, "queue refused promotion")
  })
})

describe("workflow store registry (scoped stores)", () => {
  const registered: FakeStore[] = []
  afterEach(() => {
    for (const s of registered.splice(0)) unregisterWorkflowStore(s)
  })
  const use = (s: FakeStore) => {
    registerWorkflowStore(s)
    registered.push(s)
    return s
  }

  test("register, look up by scope, list, unregister", () => {
    const a = use(new FakeStore("test://a"))
    assert.equal(lookupWorkflowStore("test://a"), a)
    assert.ok(workflowStores().includes(a))
    registerWorkflowStore(a) // the same store again: no-op
    unregisterWorkflowStore(a)
    assert.equal(lookupWorkflowStore("test://a"), undefined)
  })

  test("another store for a scope is refused; unregister ignores a stranger", () => {
    const a = use(new FakeStore("test://b"))
    assert.throws(() => registerWorkflowStore(new FakeStore("test://b")), ScopeRegisteredError)
    unregisterWorkflowStore(new FakeStore("test://b"))
    assert.equal(lookupWorkflowStore("test://b"), a)
  })

  test("a missing store or an empty scope is invalid", () => {
    assert.throws(() => registerWorkflowStore(undefined as never), InvalidStoreError)
    assert.throws(() => registerWorkflowStore(new FakeStore("")), InvalidStoreError)
  })
})

describe("TaskContext", () => {
  async function ctxFixture() {
    const { s } = newStore()
    const q = new FakeMemQueue<number>("q")
    const wf = new Workflow(s, { id: "tc" })
    const a = wf.add("a", q, 1).undo(q, 1)
    const b = wf.add("b", q, 2)
    wf.add("c", q, 3).after(a, b)
    wf.add("d", q, 4)
    await wf.submit()
    s.finish(end("tc", "a", "completed", { result: '{"n":7}' }))
    s.finish(end("tc", "b", "failed", { reason: "x" }))
    return s
  }

  test("result reads a dependency's JSON; failed reports failed or cancelled dependencies", async () => {
    const s = await ctxFixture()
    const c = new TaskContext("tc", "c", false, s)
    assert.deepEqual(await c.result("a"), { n: 7 })
    await assert.rejects(c.result("b"), DepFailedError)
    await assert.rejects(c.result("d"), NoResultError, "not a dependency")
    await assert.rejects(c.result("zzz"), NoResultError)
    assert.equal(await c.failed("a"), false)
    assert.equal(await c.failed("b"), true)
    assert.equal(await c.failed("d"), false, "not a dependency")
  })

  test("an undo may read its own task", async () => {
    const s = await ctxFixture()
    assert.deepEqual(await new TaskContext("tc", "a", true, s).result("a"), { n: 7 })
    await assert.rejects(new TaskContext("tc", "a", false, s).result("a"), NoResultError)
  })

  test("no store, unknown workflow or task, and a failed fetch is retried", async () => {
    await assert.rejects(new TaskContext("tc", "c", false).result("a"), NoResultError)
    assert.equal(await new TaskContext("tc", "c", false).failed("a"), false)

    const s = await ctxFixture()
    await assert.rejects(new TaskContext("tc", "nope", false, s).result("a"), NoResultError)
    await assert.rejects(new TaskContext("zz", "c", false, s).result("a"), WorkflowNotFoundError)

    let calls = 0
    const flaky = Object.create(s) as MemoryWorkflowStore
    flaky.record = async (id: string) => {
      if (calls++ === 0) throw new Error("down")
      return s.record(id)
    }
    const c = new TaskContext("tc", "c", false, flaky)
    await assert.rejects(c.result("a"), /down/)
    assert.deepEqual(await c.result("a"), { n: 7 })
  })
})
