import { describe, test } from "node:test"
import { strict as assert } from "node:assert"
import { ErrWorker, ResultWorker, Worker } from "../../src/main.ts"
import { configureDefaults, setDefaultStoppedRetention } from "../../src/config.ts"
import { cpuCount } from "../../src/utils/cpu-count.ts"
import { JobParseError } from "../../src/errors.ts"
import { serializeJob } from "../../src/job/job.ts"
import { workerRegistry } from "../../src/inspection/index.ts"
import { ProducerErrQueue, ProducerQueue, ProducerResultQueue, ProducerErrPriorityQueue, ProducerPriorityQueue, ProducerResultPriorityQueue } from "../../src/producer.ts"
import { Deferred, MockPersistentPriorityQueue, MockPersistentQueue, abortAfter, eventually, tick } from "../helpers.ts"

describe("RB1: worker signal abort", () => {
  test("abort while Paused stops the worker", async () => {
    const controller = new AbortController()
    const worker = new Worker<number>(() => {}, { signal: controller.signal })
    worker.pause()
    assert.strictEqual(worker.status, "Paused")
    controller.abort()
    assert.strictEqual(worker.status, "Stopped")
    assert.strictEqual(worker.signal.aborted, true)
    assert.throws(() => worker.resume())
  })

  test("abort while Pausing stops after the running job", async () => {
    const controller = new AbortController()
    const gate = new Deferred<void>()
    const worker = new Worker<number>(() => gate.promise, { signal: controller.signal })
    const queue = worker.bindQueue()
    queue.add(1)
    await tick()
    worker.pause()
    assert.strictEqual(worker.status, "Pausing")
    controller.abort()
    assert.strictEqual(worker.status, "Stopping")
    gate.resolve()
    await worker.waitUntilStopped()
    assert.strictEqual(worker.status, "Stopped")
  })

  test("a pre-aborted signal leaves a named worker registered as Stopped", async () => {
    const name = "rb1-pre-aborted"
    const worker = new Worker<number>(() => {}, { name, signal: AbortSignal.abort(), stoppedRetentionMs: 0 })
    try {
      assert.strictEqual(worker.status, "Stopped")
      assert.strictEqual(workerRegistry.get(name)?.status, "Stopped")
    } finally {
      workerRegistry.delete(name)
    }
  })
})

describe("RB2: close after pause", () => {
  test("jobs of a paused-then-closed in-memory queue run on resume and wait() resolves", async () => {
    const ran: number[] = []
    const worker = new Worker<number>((job) => {
      ran.push(job.data)
    })
    const queue = worker.bindQueue()
    await queue.pause()
    assert.ok(queue.add(1))
    assert.ok(queue.add(2))
    queue.close()
    await queue.resume()
    const guard = abortAfter(2000)
    try {
      await worker.wait({ signal: guard.signal })
    } finally {
      guard.clear()
    }
    assert.deepStrictEqual(ran, [1, 2])
    assert.strictEqual(queue.len, 0)
    worker.stop()
  })

  test("a closed queue still refuses adds", async () => {
    const worker = new Worker<number>(() => {})
    const queue = worker.bindQueue()
    queue.close()
    assert.strictEqual(queue.add(1), null)
    worker.stop()
  })
})

describe("RB3: durable priority addAll defaults to priority 0", () => {
  const items = [{ data: "a" }, { data: "b", priority: 1 }, { data: "c", priority: -1 }]

  async function stored(storage: MockPersistentPriorityQueue): Promise<string[]> {
    const out: string[] = []
    for (let m = await storage.dequeue(); m; m = await storage.dequeue()) {
      out.push((JSON.parse(m.payload) as { data: string }).data)
    }
    return out
  }

  test("bound priority facades (plain, err, result) store c, a, b", async () => {
    const plain = new MockPersistentPriorityQueue()
    await new Worker<string>(() => {}, { autoRun: false }).withPriorityQueue(plain).addAll(items)
    assert.deepStrictEqual(await stored(plain), ["c", "a", "b"])

    const err = new MockPersistentPriorityQueue()
    await new ErrWorker<string>(() => {}, { autoRun: false }).withPriorityQueue(err).addAll(items)
    assert.deepStrictEqual(await stored(err), ["c", "a", "b"])

    const result = new MockPersistentPriorityQueue()
    await new ResultWorker<string, number>(() => 1, { autoRun: false }).withPriorityQueue(result).addAll(items)
    assert.deepStrictEqual(await stored(result), ["c", "a", "b"])
  })

  test("a bound worker runs them in that order", async () => {
    const order: string[] = []
    const worker = new Worker<string>((job) => void order.push(job.data), { autoRun: false })
    const queue = worker.withPriorityQueue(new MockPersistentPriorityQueue())
    await queue.addAll(items)
    worker.start()
    await worker.wait({ signal: AbortSignal.timeout(2000) })
    assert.deepStrictEqual(order, ["c", "a", "b"])
    worker.stop()
  })

  test("producer priority classes (plain, err, result) store c, a, b", async () => {
    for (const make of [
      (s: MockPersistentPriorityQueue) => new ProducerPriorityQueue<string>(s),
      (s: MockPersistentPriorityQueue) => new ProducerErrPriorityQueue<string>(s),
      (s: MockPersistentPriorityQueue) => new ProducerResultPriorityQueue<string, number>(s),
    ]) {
      const storage = new MockPersistentPriorityQueue()
      await make(storage).addAll(items)
      assert.deepStrictEqual(await stored(storage), ["c", "a", "b"])
    }
  })
})

describe("FNC 1: stored-job parse failures are JobParseError", () => {
  test("a malformed payload and a bad status reach the error handler wrapped, with the cause", async () => {
    const storage = new MockPersistentQueue()
    await storage.enqueue("{not json", "bad")
    await storage.enqueue(JSON.stringify({ id: "x", status: "Bogus", data: 1 }), "x")
    await storage.enqueue(serializeJob("good", 3), "good")

    const handled: number[] = []
    const errors: Error[] = []
    const worker = new Worker<number>((job) => void handled.push(job.data), {
      errorHandler: (_w, error) => void errors.push(error),
    })
    worker.withQueue(storage)
    await eventually(() => handled.length === 1)
    await eventually(() => errors.length >= 2)
    assert.ok(errors.every((e) => e instanceof JobParseError), errors.map((e) => e.name).join(","))
    assert.ok(errors.some((e) => e.cause instanceof SyntaxError))
    assert.ok(errors.some((e) => /invalid status: Bogus/.test((e.cause as Error)?.message)))
    worker.stop()
  })
})

describe("FNC 2: concurrency values are normalized", () => {
  test("NaN and values below 1 mean one per CPU; fractions floor; Infinity clamps", () => {
    const cpus = new Worker<number>(() => {}, { concurrency: 0 }).numConcurrency
    assert.ok(cpus >= 1)
    const cases: Array<[number, number]> = [
      [Number.NaN, cpus],
      [-3, cpus],
      [0.5, cpus],
      [1.5, 1],
      [2.9, 2],
      [Number.POSITIVE_INFINITY, 2 ** 31 - 1],
      [Number.NEGATIVE_INFINITY, cpus],
    ]
    for (const [input, want] of cases) {
      const worker = new Worker<number>(() => {}, { concurrency: input })
      assert.strictEqual(worker.numConcurrency, want, `concurrency ${input}`)
      worker.stop()
    }
  })

  test("a worker built with NaN concurrency still dispatches", async () => {
    let ran = 0
    const worker = new Worker<number>(() => void ran++, { concurrency: Number.NaN })
    const queue = worker.bindQueue()
    queue.add(1)
    queue.add(2)
    await eventually(() => ran === 2)
    worker.stop()
  })

  test("a fractional concurrency never runs more jobs than its floor", async () => {
    let active = 0
    let peak = 0
    const worker = new Worker<number>(
      async () => {
        peak = Math.max(peak, ++active)
        await tick()
        active--
      },
      { concurrency: 1.5 },
    )
    const queue = worker.bindQueue()
    for (let i = 0; i < 6; i++) queue.add(i)
    await worker.wait({ signal: AbortSignal.timeout(2000) })
    assert.strictEqual(peak, 1)
    worker.stop()
  })

  test("tunePool(NaN) and configureDefaults({ concurrency: NaN }) normalize", async () => {
    const worker = new Worker<number>(() => {}, { concurrency: cpuCount() + 1 }) // differs from the CPU count on any host
    worker.tunePool(Number.NaN)
    assert.strictEqual(worker.numConcurrency, cpuCount())
    worker.stop()

    configureDefaults({ concurrency: Number.NaN })
    try {
      const fresh = new Worker<number>(() => {})
      assert.ok(Number.isInteger(fresh.numConcurrency) && fresh.numConcurrency >= 1)
      fresh.stop()
    } finally {
      configureDefaults({ concurrency: 1 })
    }
  })
})

describe("FNC 3: non-finite stopped retention uses the default", () => {
  test("stoppedRetentionMs NaN keeps the stopped worker registered", async () => {
    const name = "fnc3-option"
    const worker = new Worker<number>(() => {}, { name, stoppedRetentionMs: Number.NaN })
    worker.stop()
    await tick()
    await tick()
    try {
      assert.strictEqual(workerRegistry.get(name)?.status, "Stopped")
    } finally {
      workerRegistry.delete(name)
    }
  })

  test("setDefaultStoppedRetention(NaN) keeps the default", async () => {
    setDefaultStoppedRetention(Number.NaN)
    const name = "fnc3-default"
    try {
      const worker = new Worker<number>(() => {}, { name })
      worker.stop()
      await tick()
      await tick()
      assert.strictEqual(workerRegistry.get(name)?.status, "Stopped")
    } finally {
      setDefaultStoppedRetention(60_000)
      workerRegistry.delete(name)
    }
  })
})

/** A store whose enqueue rejects for payloads carrying the data "bad". */
class RejectingStore extends MockPersistentQueue {
  override enqueue(payload: string, id: string): Promise<boolean> {
    if ((JSON.parse(payload) as { data: unknown }).data === "bad") return Promise.reject(new Error("io failed"))
    return super.enqueue(payload, id)
  }
}

async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = []
  for await (const v of it) out.push(v)
  return out
}

describe("FNC 4: durable addAll member rejection is a refused member", () => {
  const items = [{ data: "a" }, { data: "bad", id: "m2" }, { data: "c" }]

  test("bound void group: the call resolves, others are stored, the error reaches the worker", async () => {
    const store = new RejectingStore()
    const errors: Error[] = []
    const worker = new Worker<string>(() => {}, { autoRun: false, errorHandler: (_w, e) => void errors.push(e) })
    const group = await worker.withQueue(store).addAll(items)
    assert.strictEqual(store.items.length, 2, "members stored before and after the rejected one stay")
    worker.start()
    await group.wait({ signal: AbortSignal.timeout(2000) })
    assert.deepStrictEqual(errors.map((e) => e.message), ["io failed"])
    worker.stop()
  })

  test("bound err group: errs() carries the member's error, and the worker sees it", async () => {
    const store = new RejectingStore()
    const errors: Error[] = []
    const worker = new ErrWorker<string>(() => {}, { errorHandler: (_w, e) => void errors.push(e) })
    const group = await worker.withQueue(store).addAll(items)
    // The plain mock has no outcome watching: the other two members detach and report DetachedError.
    assert.strictEqual((await collect(group.errs())).filter((e) => e.message === "io failed").length, 1)
    assert.deepStrictEqual(errors.map((e) => e.message), ["io failed"])
    worker.stop()
  })

  test("bound result group: results() has the error in that member's slot", async () => {
    const store = new RejectingStore()
    const worker = new ResultWorker<string, string>((job) => job.data.toUpperCase())
    const group = await worker.withQueue(store).addAll(items)
    const results = await collect(group.results())
    assert.strictEqual(results.length, 3)
    const failed = results.filter((r) => r.error?.message === "io failed")
    assert.strictEqual(failed.length, 1)
    assert.strictEqual(failed[0]!.jobId, "g:m2")
    worker.stop()
  })

  test("producer groups: void drops the error, err and result groups carry it", async () => {
    const voidGroup = await new ProducerQueue<string>(new RejectingStore()).addAll(items)
    await voidGroup.wait({ signal: AbortSignal.timeout(2000) })
    assert.strictEqual(voidGroup.numPending, 0)

    const errGroup = await new ProducerErrQueue<string>(new RejectingStore()).addAll(items)
    assert.strictEqual((await collect(errGroup.errs())).filter((e) => e.message === "io failed").length, 1)

    const resultGroup = await new ProducerResultQueue<string, string>(new RejectingStore()).addAll(items)
    const results = await collect(resultGroup.results())
    assert.strictEqual(results.filter((r) => r.error?.message === "io failed").length, 1)
  })
})
