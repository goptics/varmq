import { describe, test } from "node:test"
import { strict as assert } from "node:assert"
import { ErrWorker, ResultWorker, Worker } from "../../src/main.ts"
import { MemoryQueue } from "../../src/storage/index.ts"
import { JobCell } from "../../src/job/job.ts"
import { Deferred, tick } from "../helpers.ts"

describe("addAll group ids", () => {
  test("prefixes every member id and calls the generator only for unnamed items", () => {
    let generated = 0
    const worker = new Worker<number>(() => {}, {
      autoRun: false,
      jobIdGenerator: () => `n${++generated}`,
    })
    const storage = new MemoryQueue<JobCell>()
    const queue = worker.withQueue(storage)

    queue.addAll([{ data: 1, id: "a" }, { data: 2 }, { data: 3, id: "b" }, { data: 4 }])

    assert.deepStrictEqual(
      storage.values().map((cell) => cell.id),
      ["g:a", "g:n1", "g:b", "g:n2"],
    )
    assert.strictEqual(generated, 2)
  })

  test("a member without an id keeps the empty id when the generator returns none", () => {
    const worker = new Worker<number>(() => {}, { autoRun: false })
    const storage = new MemoryQueue<JobCell>()
    const queue = worker.withQueue(storage)

    queue.addAll([{ data: 1 }])

    assert.deepStrictEqual(
      storage.values().map((cell) => cell.id),
      [""],
    )
  })
})

describe("addAll group counting", () => {
  test("counts each member down once and wait resolves after a purge", async () => {
    const worker = new Worker<number>(() => {}, { autoRun: false })
    const queue = worker.bindQueue()
    const group = queue.addAll([{ data: 1 }, { data: 2 }, { data: 3 }])

    assert.strictEqual(group.numPending, 3)
    queue.purge()
    assert.strictEqual(group.numPending, 0)
    await group.wait()
  })

  test("a member refused for a duplicate id still counts down", async () => {
    const worker = new Worker<number>(() => {}, { autoRun: false })
    const queue = worker.bindQueue()
    const group = queue.addAll([
      { data: 1, id: "dup" },
      { data: 2, id: "dup" },
    ])

    assert.strictEqual(group.numPending, 1)
    queue.purge()
    assert.strictEqual(group.numPending, 0)
    await group.wait()
  })
})

describe("group drain while running", () => {
  test("keeps later member results until completion, then ends the iteration", async () => {
    const gate = new Deferred<void>()
    const started: number[] = []
    const worker = new ResultWorker<number, number>(
      async (job) => {
        started.push(job.data)
        await gate.promise
        return job.data * 10
      },
      { concurrency: 2 },
    )
    const queue = worker.bindQueue()
    const group = queue.addAll([{ data: 1 }, { data: 2 }, { data: 3 }])

    await tick()
    assert.deepStrictEqual(started, [1, 2])

    group.drain() // members 1 and 2 are mid-flight
    const next = group.results()[Symbol.asyncIterator]().next()
    let settled = false
    void next.then(() => {
      settled = true
    })
    await tick()
    assert.strictEqual(settled, false) // not closed: later members still send

    gate.resolve()
    await group.wait()
    assert.deepStrictEqual(started, [1, 2, 3])
    assert.strictEqual((await next).done, true) // group completion ends the iteration

    await worker.waitAndStop()
  })
})

describe("push", () => {
  test("runs payloads in order with add(), with no handle", async () => {
    const seen: unknown[] = []
    const worker = new Worker<unknown>((job) => {
      seen.push(job.data)
    }, { autoRun: false })
    const queue = worker.bindQueue()
    assert.strictEqual(queue.push(1), true)
    assert.ok(queue.add(2))
    assert.strictEqual(queue.push(null), true)
    assert.strictEqual(queue.push(undefined), true)
    assert.strictEqual(queue.push({ n: 3 }), true)
    assert.strictEqual(queue.len, 5)
    assert.strictEqual(queue.submitted, 5)
    worker.start()
    await worker.wait()
    assert.deepStrictEqual(seen, [1, 2, null, undefined, { n: 3 }])
    assert.strictEqual(worker.metrics.completed, 5)
    assert.strictEqual(worker.metrics.successful, 5)
    worker.stop()
  })

  test("a pushed job has a live view: status, signal, no id", async () => {
    let view: { id: string; status: string; aborted: boolean } | null = null
    const worker = new Worker<number>((job) => {
      view = { id: job.id, status: job.status, aborted: job.signal.aborted }
    })
    worker.bindQueue().push(7)
    await worker.wait()
    assert.deepStrictEqual(view, { id: "", status: "Processing", aborted: false })
    worker.stop()
  })

  test("refused past capacity; purge drops pushed payloads; inspection lists them", async () => {
    const worker = new Worker<number>(() => {}, { autoRun: false })
    const queue = worker.bindQueue({ capacity: 2 })
    assert.strictEqual(queue.push(1), true)
    assert.strictEqual(queue.push(2), true)
    assert.strictEqual(queue.push(3), false)
    assert.strictEqual(queue.submitted, 2)
    const pending = await queue.inspector!.jobs("pending", 0, 10)
    assert.deepStrictEqual(pending.map((r) => [r.id, r.payload]), [["", 1], ["", 2]])
    queue.purge()
    assert.strictEqual(queue.len, 0)
    worker.start()
    await worker.wait()
    assert.strictEqual(worker.metrics.completed, 0)
    worker.stop()
  })

  test("priority push orders by priority with add()", async () => {
    const seen: string[] = []
    const worker = new Worker<string>((job) => {
      seen.push(job.data)
    }, { autoRun: false })
    const queue = worker.bindPriorityQueue()
    assert.strictEqual(queue.push("low", 9), true)
    queue.add("mid", 5)
    assert.strictEqual(queue.push("high", 1), true)
    assert.strictEqual(queue.push(null as unknown as string, 3), true)
    worker.start()
    await worker.wait()
    assert.deepStrictEqual(seen, ["high", null, "mid", "low"])
    worker.stop()
  })

  test("ErrWorker push reports a failed payload to the error handler", async () => {
    const errors: string[] = []
    const worker = new ErrWorker<number>((job) => (job.data < 0 ? new Error("neg") : null), {
      errorHandler: (_worker, e) => errors.push(e.message),
    })
    const queue = worker.bindQueue()
    queue.push(1)
    queue.push(-1)
    await worker.wait()
    assert.deepStrictEqual(errors, ["neg"])
    assert.strictEqual(worker.metrics.failed, 1)
    worker.stop()
  })

  test("a payload pushed through one handle runs from another handle on the same storage", async () => {
    const storage = new MemoryQueue<JobCell>()
    const seen: unknown[] = []
    const errors: string[] = []
    const worker = new Worker<string>((job) => {
      seen.push(job.data)
    }, { autoRun: false, errorHandler: (_w, e) => errors.push(e.message) })
    worker.withQueue(storage) // bound first, never pushes: its source is picked first
    const pusher = worker.withQueue(storage)
    assert.strictEqual(pusher.push("a"), true)
    assert.strictEqual(pusher.push("b"), true)
    worker.start()
    await worker.wait()
    assert.deepStrictEqual(seen, ["a", "b"])
    assert.deepStrictEqual(errors, [])
    assert.strictEqual(worker.metrics.completed, 2)
    worker.stop()
  })

  test("a JobCell pushed as a payload is data, as with add()", async () => {
    const payload = new JobCell<number>(5, "")
    let got: unknown = null
    const worker = new Worker<unknown>((job) => {
      got = job.data
    })
    assert.strictEqual(worker.bindQueue().push(payload), true)
    await worker.wait()
    assert.strictEqual(got, payload)
    worker.stop()
  })
})
