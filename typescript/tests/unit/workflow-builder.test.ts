import { describe, test } from "node:test"
import { strict as assert } from "node:assert"
import {
  ScopeMismatchError,
  WorkflowNotFoundError,
  WorkflowPlanError,
  WorkflowSubmittedError,
} from "../../src/errors.ts"
import { MemoryWorkflowStore, memoryScope } from "../../src/workflow/memory-store.ts"
import { registerPoker, unregisterPoker } from "../../src/workflow/registry.ts"
import { Workflow, planHash, reservedWorkflowId, taskJobId } from "../../src/workflow/workflow.ts"
import type { TaskQueue } from "../../src/workflow/types.ts"
import { FakeDurableQueue, FakeJob, FakeMemQueue, FakeStore } from "../workflow-fixtures.ts"

const memStore = () => new FakeStore()

function planErr(wf: Workflow): WorkflowPlanError {
  try {
    wf.plan()
  } catch (e) {
    assert.ok(e instanceof WorkflowPlanError, String(e))
    return e
  }
  assert.fail("plan() did not throw")
}

describe("Workflow builder", () => {
  const fifo = new FakeMemQueue<number>("fifo")
  const prio = new FakeMemQueue<number>("prio", true)
  const errQ = new FakeMemQueue<string>("err")

  test("valid chain", () => {
    const wf = new Workflow(memStore(), { id: "order-1", failFast: true })
    assert.equal(wf.id, "order-1")
    const a = wf.add("a", fifo, 1)
    const b = wf.add("b", prio, 2).after(a).priority(3)
    wf.add("c", errQ, "x").after(a, b, a).always().undo(fifo, 9)

    const p = wf.plan()
    assert.equal(p.id, "order-1")
    assert.equal(p.failFast, true)
    assert.equal(p.undoOnCancel, true)
    assert.equal(p.tasks.length, 3)
    assert.match(p.hash, /^[0-9a-f]{64}$/)

    const [ta, tb, tc] = p.tasks
    assert.equal(ta!.jobId, "wf:order-1:a")
    assert.deepEqual(ta!.deps, [])
    assert.equal(ta!.hasPriority, false)
    assert.deepEqual(tb!.deps, ["a"])
    assert.equal(tb!.hasPriority, true)
    assert.equal(tb!.priority, 3)
    assert.deepEqual(tc!.deps, ["a", "b"], "deps deduped, after order")
    assert.equal(tc!.always, true)
    assert.equal(ta!.always, false)
    assert.equal(tc!.undo!.jobId, "wf:order-1:c:undo")
    assert.equal(ta!.undo, undefined)

    const ja = ta!.item as FakeJob<number>
    assert.equal(ja.id, "wf:order-1:a")
    assert.deepEqual({ wf: ja.tag.wf, task: ja.tag.task, undo: ja.tag.undo }, { wf: "order-1", task: "a", undo: undefined })
    const ju = tc!.undo!.item as FakeJob<number>
    assert.deepEqual({ task: ju.tag.task, undo: ju.tag.undo, data: ju.data }, { task: "c", undo: true, data: 9 })
    assert.equal(ta!.queueId, "fifo")
    assert.equal(ta!.queue, fifo.target)
  })

  test("generated id", () => {
    const wf = new Workflow(memStore())
    assert.match(wf.id, /^[A-Za-z0-9_.-]{1,128}$/)
    assert.notEqual(wf.id, new Workflow(memStore()).id)
    wf.add("a", fifo, 1)
    wf.plan()
  })

  test("durable targets", () => {
    const pq = new FakeDurableQueue<string>("q1", "redis://x")
    const dq = new FakeDurableQueue<string>("q2", "redis://x", true)
    const wf = new Workflow(new FakeStore("redis://x"), { id: "w1", undoOnCancel: false })
    const a = wf.add("a", pq, "hello")
    wf.add("b", dq, "there").after(a).priority(2).undo(pq, "undo-b")

    const p = wf.plan()
    assert.equal(p.undoOnCancel, false)
    const [ta, tb] = p.tasks
    assert.equal(ta!.queueId, "q1")
    assert.equal(ta!.queue, pq.storage)
    assert.equal(tb!.queueId, "q2")
    assert.equal(tb!.hasPriority, true)
    assert.equal(tb!.undo!.queueId, "q1")

    const view = JSON.parse(ta!.item as string)
    assert.deepEqual({ ...view, enqueued_at: 0 }, {
      id: "wf:w1:a", status: "Created", data: "hello", enqueued_at: 0, wf: "w1", task: "a",
    })
    const u = JSON.parse(tb!.undo!.item as string)
    assert.equal(u.id, "wf:w1:b:undo")
    assert.equal(u.data, "undo-b")
    assert.equal(u.task, "b")
    assert.equal(u.undo, true)
  })

  test("bad task name", () => {
    let wf = new Workflow(memStore())
    wf.add("a b", fifo, 1)
    assert.match(planErr(wf).message, /"a b"/)
    wf = new Workflow(memStore())
    wf.add("", fifo, 1)
    planErr(wf)
    wf = new Workflow(memStore())
    wf.add("x".repeat(65), fifo, 1)
    planErr(wf)
  })

  test("duplicate name", () => {
    const wf = new Workflow(memStore())
    wf.add("a", fifo, 1)
    wf.add("a", fifo, 2)
    assert.match(planErr(wf).message, /duplicate/)
  })

  test("unknown dependency: a task of another workflow, or missing", () => {
    const other = new Workflow(memStore())
    const x = other.add("x", fifo, 1)
    let wf = new Workflow(memStore())
    wf.add("a", fifo, 1).after(x)
    assert.match(planErr(wf).message, /another workflow/)

    wf = new Workflow(memStore())
    wf.add("a", fifo, 1).after(undefined as never)
    planErr(wf)
  })

  test("after self or a later task (no cycles)", () => {
    let wf = new Workflow(memStore())
    let a = wf.add("a", fifo, 1)
    a.after(a)
    planErr(wf)

    wf = new Workflow(memStore())
    a = wf.add("a", fifo, 1)
    const b = wf.add("b", fifo, 2).after(a)
    a.after(b) // would be a cycle
    assert.match(planErr(wf).message, /not added before it/)
  })

  test("priority on a FIFO queue", () => {
    const wf = new Workflow(memStore())
    wf.add("a", fifo, 1).priority(1)
    assert.match(planErr(wf).message, /priority/)
  })

  test("two scopes", () => {
    const pq = new FakeDurableQueue<number>("q1", "redis://x")
    let wf = new Workflow(memStore())
    wf.add("a", fifo, 1)
    wf.add("b", pq, 2)
    assert.ok(planErr(wf).has(ScopeMismatchError))

    wf = new Workflow(memStore()) // undo in another scope
    wf.add("a", fifo, 1).undo(pq, 2)
    assert.ok(planErr(wf).has(ScopeMismatchError))
  })

  test("a queue that can't take workflow tasks fails the plan, keeping its error type", () => {
    const bad: TaskQueue<number> = {
      workflowItem() {
        throw new ScopeMismatchError("queue q can't take workflow tasks")
      },
    }
    const wf = new Workflow(new FakeStore("redis://x"))
    wf.add("a", bad, 1)
    assert.ok(planErr(wf).has(ScopeMismatchError))
  })

  test("missing queue and an item with no build", () => {
    let wf = new Workflow(memStore())
    wf.add("a", undefined, 1)
    assert.match(planErr(wf).message, /missing queue/)

    wf = new Workflow(memStore())
    wf.add("a", { workflowItem: () => ({}) as never }, 1)
    assert.match(planErr(wf).message, /gave no workflow item/)
  })

  for (const [name, call] of Object.entries({
    add: (wf: Workflow) => wf.add("c", fifo, 3),
    after: (_: Workflow, a: ReturnType<Workflow["add"]>, b: ReturnType<Workflow["add"]>) => b.after(a),
    always: (_: Workflow, a: ReturnType<Workflow["add"]>) => a.always(),
    priority: (_: Workflow, __: unknown, b: ReturnType<Workflow["add"]>) => b.priority(1),
    undo: (_: Workflow, a: ReturnType<Workflow["add"]>) => a.undo(fifo, 1),
  })) {
    test(`${name} after submit is an error`, async () => {
      const wf = new Workflow(new MemoryWorkflowStore())
      const a = wf.add("a", fifo, 1)
      const b = wf.add("b", prio, 2)
      await wf.submit()
      assert.equal(wf.submitted, true)
      ;(call as (...x: unknown[]) => unknown)(wf, a, b)
      const e = planErr(wf)
      assert.ok(e.has(WorkflowSubmittedError))
    })
  }

  test("workflow id", () => {
    for (const id of ["index", "a b", "x".repeat(129)]) {
      const wf = new Workflow(memStore(), { id })
      wf.add("a", fifo, 1)
      planErr(wf)
    }
    const empty = new Workflow(memStore(), { id: "" }) // as Go: an empty id is generated
    assert.match(empty.id, /^[A-Za-z0-9_.-]{1,128}$/)
  })

  test("priority must be an integer", () => {
    for (const p of [1.5, NaN, Infinity]) {
      const wf = new Workflow(memStore())
      wf.add("a", prio, 1).priority(p)
      assert.match(planErr(wf).message, /priority must be an integer/)
    }
    const wf = new Workflow(memStore())
    wf.add("a", prio, 1).priority(-3)
    assert.equal(wf.plan().tasks[0]!.priority, -3)
  })

  test("no tasks, missing store", () => {
    planErr(new Workflow(memStore()))
    const wf = new Workflow(undefined as never)
    wf.add("a", fifo, 1)
    planErr(wf)
  })

  test("chain errors pile up and keep their kind", () => {
    const wf = new Workflow(memStore())
    wf.add("a b", fifo, 1).priority(1)
    const e = planErr(wf)
    assert.match(e.message, /priority/)
    assert.match(e.message, /"a b"/)
    assert.equal(e.has(ScopeMismatchError), false)
  })

  test("unserializable data fails the plan", () => {
    const wf = new Workflow(memStore())
    wf.add("a", fifo as TaskQueue<unknown>, 10n)
    assert.match(planErr(wf).message, /task "a"/)
  })

  test("reserved ids and job ids", () => {
    assert.equal(taskJobId("w", "t"), "wf:w:t")
    assert.equal(reservedWorkflowId("wf:x"), true)
    assert.equal(reservedWorkflowId("x"), false)
  })
})

describe("plan hash", () => {
  const pq = new FakeDurableQueue<string>("q1", "redis://x")
  const store = new FakeStore("redis://x")

  const build = (data: string, opts: { failFast?: boolean; undoOnCancel?: boolean } = {}) => {
    const wf = new Workflow(store, { id: "w", ...opts })
    const a = wf.add("a", pq, data)
    wf.add("b", pq, "b").after(a).undo(pq, "u")
    return wf.plan()
  }

  test("enqueued_at is not in the hash; every other input is", async () => {
    const p1 = build("x")
    await new Promise((r) => setTimeout(r, 3)) // a new enqueued_at
    const p2 = build("x")
    assert.notEqual(p1.tasks[0]!.item, p2.tasks[0]!.item, "items differ in enqueued_at")
    assert.equal(p1.hash, p2.hash)
    assert.match(p1.hash, /^[0-9a-f]{64}$/)

    assert.notEqual(p1.hash, build("y").hash, "data")
    assert.notEqual(p1.hash, build("x", { failFast: true }).hash, "failFast")
    assert.notEqual(p1.hash, build("x", { undoOnCancel: false }).hash, "undoOnCancel")

    let wf = new Workflow(store, { id: "w" })
    let a = wf.add("a", pq, "x")
    wf.add("b", pq, "b").after(a).undo(pq, "v")
    assert.notEqual(p1.hash, wf.plan().hash, "undo data")

    wf = new Workflow(store, { id: "w" })
    a = wf.add("a", pq, "x")
    wf.add("b", pq, "b").after(a).undo(pq, "u").always()
    assert.notEqual(p1.hash, wf.plan().hash, "always")
  })

  test("deps order does not matter, add order does", () => {
    const mk = (swap: boolean, order: boolean) => {
      const wf = new Workflow(store, { id: "w" })
      const [n1, n2] = order ? ["a", "b"] : ["b", "a"]
      const x = wf.add(n1!, pq, "1")
      const y = wf.add(n2!, pq, "2")
      wf.add("c", pq, "3").after(...(swap ? [y, x] : [x, y]))
      return wf.plan()
    }
    assert.equal(mk(false, true).hash, mk(true, true).hash, "deps are sorted")
    assert.notEqual(mk(false, true).hash, mk(false, false).hash, "tasks in add order")
  })

  // Golden values computed by Go varmq v1.11.0 (workflow.go planHash) for the same plans.
  test("matches Go byte for byte", () => {
    const wf = new Workflow(store, { id: "w", failFast: true })
    const a = wf.add("a", pq, "x<&>é")
    const b = wf.add("b", pq, "b").after(a).undo(pq, "u")
    wf.add("c", pq, "c").after(b, a).always().undo(pq, "v")
    assert.equal(wf.plan().hash, "f550038f94c53c5ca9d028ba55f1dc95ed90c849f7c06b6af3240bb68320ea09")

    const w2 = new Workflow(store, { id: "w2", undoOnCancel: false })
    w2.add("a", pq, "x")
    assert.equal(w2.plan().hash, "a950a54307f31e2bda30deed5533951d4693483f92a5f038fee8b22588aa432e")
  })

  test("map payloads: keys sorted like Go maps, any insertion order, escaping", () => {
    const mq = new FakeDurableQueue<Record<string, unknown>>("q1", "redis://x")
    const hash = (data: Record<string, unknown>) => {
      const wf = new Workflow(store, { id: "m" })
      wf.add("a", mq, data)
      return wf.plan().hash
    }
    const golden = "05fde3a008d0a343b67b5000ef6ba5847099d3f3f28a3fd586804dab5cfaeccc" // Go v1.11.0, map[string]any
    assert.equal(hash({ b: 1, a: 2, "10": 3, "2": 4, n: { z: [1, "x", true], y: null } }), golden)
    assert.equal(hash({ n: { y: null, z: [1, "x", true] }, "2": 4, a: 2, "10": 3, b: 1 }), golden, "insertion order")
  })

  test("planHash is a pure function of its inputs", () => {
    const p = build("x")
    assert.equal(planHash(p, ['"x"', '"b"'], [undefined, '"u"']), p.hash)
  })
})

describe("Workflow handles", () => {
  test("open: add and submit fail, invalid id is not found, no store errors", async () => {
    const store = new MemoryWorkflowStore()
    const h = Workflow.open(store, "nope")
    await assert.rejects(h.status(), WorkflowNotFoundError)
    h.add("c", new FakeMemQueue<number>("q"), 1)
    await assert.rejects(h.submit(), WorkflowSubmittedError)

    for (const id of ["index", "a b", ""]) {
      const bad = Workflow.open(store, id)
      await assert.rejects(bad.cancel(), WorkflowNotFoundError, id)
      await assert.rejects(bad.status(), WorkflowNotFoundError, id)
      await assert.rejects(bad.wait(), WorkflowNotFoundError, id)
    }
    await assert.rejects(Workflow.open(undefined as never, "x").status(), /no store/)
  })

  test("a failed submit leaves the workflow unsubmitted and still pokes the root queues", async () => {
    const woke: string[] = []
    const pokers = ["q", "q2", "other"].map((id) => registerPoker(id, () => woke.push(id)))
    try {
      const failing = new FakeStore()
      failing.submit = async () => {
        throw new Error("lost reply")
      }
      const q = new FakeMemQueue<number>("q")
      const wf = new Workflow(failing)
      wf.add("a", q, 1)
      const r = wf.add("r", new FakeMemQueue<number>("q2"), 1)
      wf.add("b", q, 1).after(r)
      await assert.rejects(wf.submit(), /lost reply/)
      assert.equal(wf.submitted, false)
      assert.deepEqual(woke.sort(), ["q", "q2"], "roots a and r; b waits")
    } finally {
      pokers.forEach(unregisterPoker)
    }
  })

  test("submit pokes root queues, cancel pokes undo queues (plan, or the record of an opened handle)", async () => {
    const store = new MemoryWorkflowStore()
    const q = new FakeMemQueue<number>("q")
    const u = new FakeMemQueue<number>("u")
    const woke: string[] = []
    const pokers = ["q", "u"].map((id) => registerPoker(id, () => woke.push(id)))
    try {
      const wf = new Workflow(store, { id: "pk" })
      wf.add("a", q, 1).undo(u, 2)
      await wf.submit()
      await wf.cancel()
      assert.deepEqual(woke.splice(0), ["q", "u"])

      await Workflow.open(store, "pk").cancel()
      assert.deepEqual(woke, ["u"])
    } finally {
      pokers.forEach(unregisterPoker)
    }
  })

  test("wait polls to a final state and honours an AbortSignal without leaking a timer", async () => {
    const store = new MemoryWorkflowStore()
    const q = new FakeMemQueue<number>("q")
    const wf = new Workflow(store, { id: "wt", pollMs: 1 })
    wf.add("a", q, 1)
    await wf.submit()

    const ac = new AbortController()
    const waiting = wf.wait({ signal: ac.signal })
    ac.abort(new Error("stop"))
    await assert.rejects(waiting, /stop/)
    await assert.rejects(wf.wait({ signal: AbortSignal.abort(new Error("pre")) }), /pre/)

    const done = wf.wait()
    store.finish({ workflow: "wt", task: "a", outcome: "completed" })
    assert.equal((await done).state, "completed")
    assert.equal(memoryScope(), store.scopeId())
  })
})
