import { describe, test } from "node:test"
import { strict as assert } from "node:assert"
import { ErrWorker, ResultWorker, Worker } from "../../src/main.ts"
import { Topic } from "../../src/topic.ts"
import { MemoryQueue } from "../../src/storage/index.ts"
import { JobParseError } from "../../src/errors.ts"
import type { JobCell } from "../../src/job/job.ts"
import { QueueSource, SourceManager } from "../../src/source.ts"
import { batchBudget, batchSize, handoffGap, maxBatch, maxCredit } from "../../src/dispatch-batch.ts"
import type { IPersistentQueue, PendingItem } from "../../src/storage/interfaces.ts"
import { MemoryWorkflowStore } from "../../src/workflow/memory-store.ts"
import { Workflow } from "../../src/workflow/workflow.ts"
import { Deferred, MockPersistentQueue, abortAfter, eventually, sleep } from "../helpers.ts"

/** Rejects when p does not settle in ms: a hung wait fails the test instead of ending the process. */
function within<T>(p: Promise<T>, ms = 3000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms)
    p.then(
      (v) => (clearTimeout(timer), resolve(v)),
      (e) => (clearTimeout(timer), reject(e)),
    )
  })
}

/** Handler that records start order; the first `blockFirst` starts wait for the gate. */
function recorder(gate: Deferred<void>, blockFirst = 1) {
  const started: number[] = []
  const handler = async (job: { data: number }): Promise<void> => {
    started.push(job.data)
    if (started.length <= blockFirst) await gate.promise
  }
  return { started, handler }
}

describe("batch planning (Go TestBatchSize, TestBatchBudget)", () => {
  test("batchSize: one worker's share, at least 1, at most maxBatch", () => {
    const cases: Array<[number, number, number]> = [
      [0, 0, 1], // nothing pending still hands out one slot's worth
      [1, 1, 1],
      [1000, 1, 32], // single live worker, deep queue: capped
      [5, 10, 1], // fewer jobs than workers: one each
      [20, 10, 2],
      [100, 4, 25],
      [100000, 50000, 2],
      [1000000, 50, 32],
    ]
    for (const [pending, shares, want] of cases) {
      assert.strictEqual(batchSize(pending, shares), want, `batchSize(${pending}, ${shares})`)
    }
  })

  test("batchBudget keeps hand-offs about handoffGap apart", () => {
    assert.strictEqual(handoffGap, 32_000)
    assert.strictEqual(batchBudget(0, 10), 1, "nothing measured: one job, so slow jobs never queue behind each other")
    assert.strictEqual(batchBudget(3_000_000_000, 10), 1, "ten workers on 3 s jobs: one at a time")
    assert.strictEqual(batchBudget(1_000_000, 24), 1, "24 workers on 1 ms jobs")
    assert.strictEqual(batchBudget(100_000, 10), 4, "ten workers on 100 us jobs: a wake-up per 4 jobs")
    assert.strictEqual(batchBudget(10_000_000, 3_000), 10, "3k workers on 10 ms jobs")
    assert.strictEqual(batchBudget(10_000_000, 30_000), maxBatch, "30k workers on 10 ms jobs: the cap")
    assert.strictEqual(batchBudget(50, 1), maxBatch, "trivial jobs fill the cap even on one worker")
    assert.strictEqual(batchBudget(50, 0), maxBatch, "...and before the first worker exists")
    assert.strictEqual(maxBatch, 32)
    assert.strictEqual(maxCredit, 64)
  })
})

describe("source batch hints (Go TestMaxBatch)", () => {
  const report = (): void => {}

  test("in-memory FIFO batches, priority storage and several sources do not", () => {
    const manager = new SourceManager("priority")
    assert.strictEqual(manager.maxBatch, 1, "nothing bound")

    const fifo = new QueueSource(new MemoryQueue(), report)
    assert.strictEqual(fifo.maxBatch, maxBatch, "in-memory FIFO batches")
    manager.add(fifo, 1)
    assert.strictEqual(manager.maxBatch, maxBatch, "one source: its own hint")

    manager.add(new QueueSource(new MemoryQueue(), report), 2)
    assert.strictEqual(manager.maxBatch, 1, "several sources: the strategy picks per job")

    assert.strictEqual(new QueueSource(new MemoryQueue(), report, 1).maxBatch, 1, "priority storage passes batch 1")
  })

  test("a priority queue hands out one job at a time, a FIFO queue a whole batch, several sources none", async () => {
    for (const [kind, leftInQueue] of [
      ["fifo", 0],
      ["priority", 4],
    ] as const) {
      const gate = new Deferred<void>()
      const { started, handler } = recorder(gate)
      const worker = new Worker<number>(handler, { concurrency: 1, autoRun: false })
      worker.seedJobNanos(1) // measured: cheap jobs batch
      let len: () => number
      if (kind === "fifo") {
        const q = worker.bindQueue()
        for (let i = 0; i < 5; i++) q.add(i)
        len = () => q.len
      } else {
        const q = worker.bindPriorityQueue()
        for (let i = 0; i < 5; i++) q.add(i, 1)
        len = () => q.len
      }
      worker.start()
      await eventually(() => started.length === 1)
      assert.strictEqual(len(), leftInQueue, `${kind}: jobs left in storage`)
      assert.strictEqual(worker.numPending, 4, `${kind}: not started, in storage or in a batch`)
      gate.resolve()
      await within(worker.wait())
      worker.stop()
    }

    const gate = new Deferred<void>()
    const { started, handler } = recorder(gate)
    const worker = new Worker<number>(handler, { concurrency: 1, autoRun: false })
    const a = worker.bindQueue()
    const b = worker.bindQueue()
    for (let i = 0; i < 5; i++) {
      a.add(i)
      b.add(10 + i)
    }
    worker.start()
    await eventually(() => started.length === 1)
    assert.strictEqual(a.len + b.len, 9, "two sources: no batching, nothing buffered")
    assert.strictEqual(worker.numPending, 9)
    gate.resolve()
    await within(worker.wait())
    worker.stop()
  })
})

describe("in-memory batching", () => {
  test("cold dispatch is one job per slot: the first N jobs start first and the rest stay in the queue (Go TestColdDispatchIsOneJobPerWorker)", async () => {
    const gate = new Deferred<void>()
    const { started, handler } = recorder(gate, 3)
    const worker = new Worker<number>(handler, { concurrency: 3, autoRun: false })
    const queue = worker.bindQueue()
    for (let i = 0; i < 10; i++) assert.ok(queue.add(i))

    worker.start()
    await eventually(() => started.length === 3)
    assert.deepStrictEqual([...started].sort(), [0, 1, 2], "the first three jobs start first")
    assert.strictEqual(queue.len, 7, "the rest stay in the queue, not in slot buffers")
    assert.strictEqual(worker.numProcessing, 3)
    assert.strictEqual(worker.numPending, 7)

    worker.stop()
    gate.resolve()
    await within(worker.waitUntilStopped())
    assert.strictEqual(queue.len, 7, "stop runs only the jobs already started")
    assert.strictEqual(started.length, 3)
  })

  test("a lone slot batches a full 32 from cold (Go TestConcurrencyOneKeepsFullBatches)", async () => {
    const gate = new Deferred<void>()
    const { started, handler } = recorder(gate)
    const worker = new Worker<number>(handler, { concurrency: 1, autoRun: false })
    const queue = worker.bindQueue()
    const jobs = []
    for (let i = 0; i < 100; i++) jobs.push(queue.add(i)!)

    worker.start()
    await eventually(() => started.length === 1)
    assert.strictEqual(queue.len, 100 - maxBatch, "a full batch of 32 left storage")
    assert.strictEqual(worker.numProcessing, 1, "a batch holds one slot")
    assert.strictEqual(worker.numPending, 99, "31 batched plus 68 stored are pending")
    assert.strictEqual(jobs[0]!.status, "Processing")
    assert.strictEqual(jobs[1]!.status, "Queued", "a batched job stays Queued until its turn")

    gate.resolve()
    await within(worker.wait())
    assert.deepStrictEqual(started, [...Array(100).keys()], "queue order is kept")
    assert.strictEqual(worker.numPending, 0)
    worker.stop()
  })

  test("cheap measured jobs fill every slot's share, capped by the budget (Go TestParkedBatchesKeepDispatchOrder setup)", async () => {
    const gate = new Deferred<void>()
    const { started, handler } = recorder(gate, 4)
    const worker = new Worker<number>(handler, { concurrency: 4, autoRun: false })
    worker.seedJobNanos(1_000) // 1 us jobs: budget alone would allow the cap
    const queue = worker.bindQueue()
    for (let i = 0; i < 120; i++) queue.add(i)

    worker.start()
    await eventually(() => started.length === 4)
    // Each hand-off splits what is left over four slots: 30, 22, 17, 12.
    assert.strictEqual(queue.len, 120 - (30 + 22 + 17 + 12), "each slot took its fair share of what was left")
    assert.strictEqual(worker.numPending, 116)
    gate.resolve()
    await within(worker.wait())
    assert.strictEqual(started.length, 120)
    worker.stop()
  })

  test("the hand-off budget caps a batch below its fair share (Go TestBatchBudget end to end)", async () => {
    const gate = new Deferred<void>()
    const { started, handler } = recorder(gate, 4)
    const worker = new Worker<number>(handler, { concurrency: 4, autoRun: false })
    worker.seedJobNanos(20_000) // 20 us: ceil(4 * 32 us / 20 us) = 7 jobs per hand-off
    const queue = worker.bindQueue()
    for (let i = 0; i < 100; i++) queue.add(i)

    worker.start()
    await eventually(() => started.length === 4)
    assert.strictEqual(queue.len, 100 - 4 * 7, "four batches of 7")
    gate.resolve()
    await within(worker.wait())
    worker.stop()
  })

  test("topic subscriptions batch too, and the whole backlog is one batch for one slot", async () => {
    const gate = new Deferred<void>()
    const { started, handler } = recorder(gate)
    const worker = new Worker<number>(handler, { concurrency: 1, autoRun: false })
    const topic = new Topic<number>()
    const sub = worker.withTopic(topic)
    for (let i = 0; i < 10; i++) assert.ok(topic.publish(i))

    worker.start()
    await eventually(() => started.length === 1)
    assert.strictEqual(sub.len, 0, "one batch of 10 read the whole cursor")
    assert.strictEqual(worker.numPending, 9)
    gate.resolve()
    await within(worker.wait())
    assert.deepStrictEqual(started, [...Array(10).keys()])
    worker.stop()
  })

  test("a closed job inside a batch is skipped when its turn comes, and the counts stay exact", async () => {
    const gate = new Deferred<void>()
    const { started, handler } = recorder(gate)
    const worker = new Worker<number>(handler, { concurrency: 1, autoRun: false })
    const queue = worker.bindQueue()
    const jobs = []
    for (let i = 0; i < 4; i++) jobs.push(queue.add(i)!)

    worker.start()
    await eventually(() => started.length === 1)
    assert.strictEqual(worker.numPending, 3)
    assert.strictEqual(jobs[2]!.close(), true)
    gate.resolve()
    await within(worker.wait())
    assert.deepStrictEqual(started, [0, 1, 3], "the closed job never ran")
    assert.strictEqual(worker.numPending, 0)
    assert.strictEqual(worker.numProcessing, 0)
    assert.strictEqual(worker.metrics.completed, 3)
    assert.strictEqual((await queue.inspector!.queueStats()).counts.processing, 0)
    worker.stop()
  })

  test("a batched job can still be cancelled and never runs", async () => {
    const gate = new Deferred<void>()
    const { started, handler } = recorder(gate)
    const worker = new Worker<number>(handler, { concurrency: 1, autoRun: false })
    const queue = worker.bindQueue()
    const jobs = []
    for (let i = 0; i < 3; i++) jobs.push(queue.add(i)!)

    worker.start()
    await eventually(() => started.length === 1)
    await jobs[1]!.cancel()
    assert.strictEqual(jobs[1]!.status, "Closed")
    gate.resolve()
    await within(worker.wait())
    assert.deepStrictEqual(started, [0, 2])
    assert.strictEqual(worker.numPending, 0)
    worker.stop()
  })

  test("queue inspection counts every batched job as pending or processing (Go TestMemQueueCountsBatchedJobs)", async () => {
    const gate = new Deferred<void>()
    const { started, handler } = recorder(gate)
    const worker = new Worker<number>(handler, 1)
    const queue = worker.bindQueue()
    queue.add(0)
    await eventually(() => started.length === 1)
    for (let i = 1; i <= 100; i++) queue.add(i)

    const stats = await queue.inspector!.queueStats()
    assert.strictEqual(stats.totals.submitted, 101)
    assert.strictEqual(stats.counts.pending + stats.counts.processing, 101, "every job pending or processing")

    gate.resolve()
    await within(worker.wait())
    const done = await queue.inspector!.queueStats()
    assert.strictEqual(done.totals.completed, 101)
    assert.strictEqual(done.counts.pending + done.counts.processing, 0)
    worker.stop()
  })

  test("two handles on one storage: a batch mixes both inspectors and each gets back what it counted, through a park and an unpark (Go TestMemQueueSharedStorageBatch)", async () => {
    const shared = new MemoryQueue<JobCell>()
    const gate = new Deferred<void>()
    const ran: number[] = []
    const w1 = new Worker<number>(
      async (job) => {
        ran.push(job.data)
        if (job.data === 0) await gate.promise
      },
      1,
    )
    const w2 = new Worker<number>(() => {}, 1)
    const qa = w1.withQueue(shared)
    const qb = w2.withQueue(shared)
    w2.pause()
    const ma = qa.inspector!
    const mb = qb.inspector!

    w1.pause()
    qa.add(0)
    for (let i = 1; i < 4; i++) qb.add(i)
    w1.resume() // w1 takes all 4 in one batch
    await eventually(() => ma.processing === 1 && mb.processing === 3)
    w1.pause() // job 0 running: the rest parks
    gate.resolve()
    await within(w1.waitUntilPaused())
    assert.strictEqual(mb.processing, 3, "parked jobs stay in processing")
    w1.resume()
    await eventually(() => ma.processing === 0 && mb.processing === 0)
    assert.deepStrictEqual(ran, [0, 1, 2, 3])
    w1.stop()
    w2.stop()
  })

  test("a batched job closed by the user and a cancelled running job leave no run tracked (Go TestInMemorySkippedBatchJobUntracked, adapted)", async () => {
    const gate = new Deferred<void>()
    const { started, handler } = recorder(gate)
    const worker = new Worker<number>(handler, { concurrency: 1 })
    const queue = worker.bindQueue()
    worker.pause()
    queue.add(1, { jobId: "a" })
    const jb = queue.add(2, { jobId: "b" })!
    worker.resume() // one batch: b waits behind a
    await eventually(() => started.length === 1)
    assert.strictEqual(jb.close(), true)
    gate.resolve()
    await within(worker.wait())
    assert.deepStrictEqual(started, [1], "b was closed and never ran")
    assert.strictEqual(worker.numPending, 0)
    assert.strictEqual(queue.inspector!.processing, 0)
    worker.stop()
  })

  test("err and result workers batch like plain ones", async () => {
    const gate = new Deferred<void>()
    const seen: number[] = []
    const err = new ErrWorker<number>(async (job) => {
      seen.push(job.data)
      if (seen.length === 1) await gate.promise
      return null
    }, { concurrency: 1, autoRun: false })
    const eq = err.bindQueue()
    for (let i = 0; i < 6; i++) eq.add(i)
    err.start()
    await eventually(() => seen.length === 1)
    assert.strictEqual(eq.len, 0)
    assert.strictEqual(err.numPending, 5)
    gate.resolve()
    await within(err.wait())

    const result = new ResultWorker<number, number>((job) => job.data * 2, { concurrency: 1, autoRun: false })
    const rq = result.bindQueue()
    const handles = [] as Array<NonNullable<ReturnType<typeof rq.add>>>
    for (let i = 0; i < 6; i++) handles.push(rq.add(i)!)
    result.start()
    assert.deepStrictEqual(await within(Promise.all(handles.map((h) => h.result()))), [0, 2, 4, 6, 8, 10])
    err.stop()
    result.stop()
  })

  test("a throwing handler in a batch does not stop the batch", async () => {
    const errors: string[] = []
    const worker = new Worker<number>(
      (job) => {
        if (job.data === 1) throw new Error("boom")
      },
      { concurrency: 1, autoRun: false, errorHandler: (_w, e) => void errors.push(e.message) },
    )
    const queue = worker.bindQueue()
    for (let i = 0; i < 4; i++) queue.add(i)
    worker.start()
    await within(worker.wait())
    assert.deepStrictEqual(errors, ["boom"])
    assert.strictEqual(worker.metrics.completed, 4)
    assert.strictEqual(worker.metrics.failed, 1)
    assert.strictEqual(worker.metrics.successful, 3)
    worker.stop()
  })
})

/** A persistent mock that also pops a whole batch per call (IBatchAcknowledgeable). */
class BatchStore extends MockPersistentQueue {
  wants: number[] = []
  /** Runs once inside the next pop, after it took its items. */
  duringPop: (() => void | Promise<void>) | null = null
  #n = 0

  async dequeueBatchWithAckIds(max: number): Promise<{ items: PendingItem[]; remaining: number }> {
    this.wants.push(max)
    const items: PendingItem[] = []
    while (items.length < max) {
      const item = this.items.shift()
      if (!item) break
      const ackId = `batch-${this.#n++}`
      this.pending.set(ackId, item.payload)
      items.push({ payload: item.payload, ackId })
    }
    const hook = this.duringPop
    this.duringPop = null
    if (hook) await hook()
    return { items, remaining: this.items.length }
  }

  /** Stores behind the worker's back: no poke, no wake-up. */
  async load(count: number, make: (i: number) => string): Promise<void> {
    for (let i = 0; i < count; i++) this.items.push({ payload: make(i), id: "" })
  }
}

/** A batch store that returns two more items than asked for: a buggy adapter. */
class OverReturningStore extends BatchStore {
  override async dequeueBatchWithAckIds(max: number): Promise<{ items: PendingItem[]; remaining: number }> {
    return super.dequeueBatchWithAckIds(max + 2)
  }
}

/** A batch store whose first pop rejects. */
class FailingFirstPopStore extends BatchStore {
  failures = 1

  override async dequeueBatchWithAckIds(max: number): Promise<{ items: PendingItem[]; remaining: number }> {
    if (this.failures-- > 0) throw new Error("pop failed")
    return super.dequeueBatchWithAckIds(max)
  }
}

/** A batch store that also announces enqueues (distributed storage). */
class DistBatchStore extends BatchStore {
  #listeners: Array<(action: string) => void> = []

  subscribe(listener: (action: string) => void): void {
    this.#listeners.push(listener)
  }

  override enqueue(payload: string, id: string): Promise<boolean> {
    const ok = super.enqueue(payload, id)
    void ok.then((accepted) => {
      if (accepted) for (const l of this.#listeners) l("enqueued")
    })
    return ok
  }
}

/** The JSON a worker-bound persistent queue stores, by adding through a scratch worker. */
async function payloads(count: number, prefix = ""): Promise<string[]> {
  const scratch = new MockPersistentQueue()
  const w = new Worker<string>(() => {}, { autoRun: false })
  const q = w.withQueue(scratch as IPersistentQueue)
  for (let i = 0; i < count; i++) await q.add(`${prefix}${i}`)
  return scratch.items.map((i) => i.payload)
}

describe("credit dispatch for batch-acknowledgeable storage (Go credit_test.go)", () => {
  test("one pop takes a job for every free slot, never more (TestCreditPopsForFreeSlots)", async () => {
    const n = 400
    const conc = 8
    const store = new BatchStore()
    const stored = await payloads(n)
    await store.load(n, (i) => stored[i]!)
    let cur = 0
    let max = 0
    let done = 0
    const worker = new Worker<string>(
      async () => {
        max = Math.max(max, ++cur)
        await sleep(1)
        cur--
        done++
      },
      { concurrency: conc, autoRun: false },
    )
    worker.withQueue(store)
    worker.start()

    await eventually(() => done === n, 15000)
    assert.strictEqual(store.wants[0], conc, "the first pop fills every slot")
    assert.ok(store.wants.length < n, `some pops take several jobs (${store.wants.length} pops)`)
    assert.ok(max <= conc, "never more jobs than slots")
    assert.strictEqual(store.pending.size, 0, "every job acknowledged")
    worker.stop()
  })

  test("above maxCredit free slots a pass pops 64, then the rest (TestCreditCap)", async () => {
    const store = new BatchStore()
    const stored = await payloads(200)
    await store.load(200, (i) => stored[i]!)
    const gate = new Deferred<void>()
    let running = 0
    const worker = new Worker<string>(
      async () => {
        running++
        await gate.promise
      },
      { concurrency: 100, autoRun: false },
    )
    worker.withQueue(store)
    worker.start()
    await eventually(() => running === 100)
    assert.deepStrictEqual(store.wants, [64, 36], "64, then the other 36")
    gate.resolve()
    await within(worker.wait())
    worker.stop()
  })

  test("no pop while the hint says dry: each add pops once (TestCreditNoPopWhileDry)", async () => {
    const store = new BatchStore()
    let ran = 0
    const worker = new Worker<string>(() => void ran++, { concurrency: 4 })
    const queue = worker.withQueue(store)
    for (let i = 0; i < 10; i++) {
      await queue.add(String(i))
      await within(worker.wait())
      await sleep(5) // the job's end wake-up is handled
    }
    assert.strictEqual(ran, 10)
    assert.strictEqual(store.wants.length, 10, "one pop per add, none from a job ending")
    worker.stop()
  })

  test("the credit counts as processing during the pop, so wait() does not return early (TestCreditReservedDuringPop)", async () => {
    const store = new BatchStore()
    const entered = new Deferred<void>()
    const release = new Deferred<void>()
    const seen: string[] = []
    const worker = new Worker<string>((job) => void seen.push(job.data), { concurrency: 4 })
    const queue = worker.withQueue(store)
    store.duringPop = async () => {
      entered.resolve()
      await release.promise
    }
    await queue.add("a")
    await within(entered.promise)

    let waited = false
    const waiting = worker.wait().then(() => (waited = true))
    await sleep(50)
    assert.strictEqual(waited, false, "wait returned while the popped job had not run")
    assert.ok(worker.numProcessing > 0, "the pop holds slots")
    release.resolve()
    await within(waiting)
    assert.deepStrictEqual(seen, ["a"])
    worker.stop()
  })

  test("a pop in flight does not show its credit as pending jobs (TestCreditNumPendingDuringPop)", async () => {
    const store = new BatchStore()
    const entered = new Deferred<void>()
    const release = new Deferred<void>()
    const worker = new Worker<string>(() => {}, { concurrency: 8 })
    const queue = worker.withQueue(store)
    store.duringPop = async () => {
      entered.resolve()
      await release.promise
    }
    await queue.add("a")
    await within(entered.promise)
    assert.ok(worker.numPending <= 1, "not the whole credit of 8")
    assert.ok(worker.numProcessing <= 8)
    release.resolve()
    await within(worker.wait())
    worker.stop()
  })

  test("a pause while a pop is in flight lets every popped job run, parks nothing, and pops no more (TestCreditPauseDuringPop)", async () => {
    const store = new BatchStore()
    const stored = await payloads(3)
    const seen: string[] = []
    const worker = new Worker<string>((job) => void seen.push(job.data), { concurrency: 4, autoRun: false })
    const queue = worker.withQueue(store)
    const entered = new Deferred<void>()
    const release = new Deferred<void>()
    store.duringPop = async () => {
      entered.resolve()
      await release.promise
    }
    await store.load(3, (i) => stored[i]!)
    worker.start()
    await queue.add("d")
    await within(entered.promise)

    worker.pause()
    assert.strictEqual(worker.status, "Pausing", "a popped job is in flight")
    release.resolve()
    await within(worker.waitUntilPaused())
    assert.deepStrictEqual([...seen].sort(), ["0", "1", "2", "d"], "every popped job ran")
    assert.strictEqual(worker.numPending, 0, "nothing was parked")

    const pops = store.wants.length
    await queue.add("e")
    await sleep(40)
    assert.strictEqual(store.wants.length, pops, "no pop while paused")
    assert.ok(!seen.includes("e"))
    worker.stop()
  })

  test("a tunePool shrink while a pop is in flight applies from the next pop (TestCreditTunePoolDuringPop)", async () => {
    const n = 40
    const store = new BatchStore()
    const stored = await payloads(n - 1, "first")
    const worker = new Worker<string>(
      async (job) => {
        const later = !job.data.startsWith("first")
        if (later) {
          laterNow++
          laterMax = Math.max(laterMax, laterNow)
        }
        await sleep(2)
        if (later) laterNow--
        ran++
      },
      { concurrency: n },
    )
    let laterNow = 0
    let laterMax = 0
    let ran = 0
    const queue = worker.withQueue(store)
    await sleep(5)
    store.duringPop = () => worker.tunePool(1) // the pop took its items; the shrink lands before any start
    await store.load(n - 1, (i) => stored[i]!)
    await queue.add("first-x")
    for (let i = 0; i < 10; i++) await queue.add(`later${i}`)
    await eventually(() => ran === n + 10, 10000)
    assert.ok(laterMax <= 1, `later pops respect the new limit (saw ${laterMax})`)
    worker.stop()
  })

  test("a failing handler is rejected, the others acknowledged, a malformed payload reported and left pending", async () => {
    const store = new BatchStore()
    const stored = await payloads(3)
    const errors: string[] = []
    const parseErrors: Error[] = []
    const worker = new Worker<string>(
      (job) => {
        if (job.data === "1") throw new Error("nope")
      },
      {
        concurrency: 4,
        autoRun: false,
        errorHandler: (_w, e) => void (errors.push(e.message), e instanceof JobParseError && parseErrors.push(e)),
      },
    )
    const queue = worker.withQueue(store)
    await store.load(3, (i) => stored[i]!)
    store.items.splice(1, 0, { payload: "not json", id: "" })
    worker.start()
    await queue.add("4")
    await eventually(() => worker.metrics.completed === 4) // wait() would hold: the malformed payload stays pending in storage
    await eventually(() => store.rejected.size === 1)
    assert.strictEqual(store.rejected.size, 1, "the failing job was rejected")
    assert.deepStrictEqual([...store.rejected.values()], ["nope"])
    assert.strictEqual(store.pending.size, 1, "only the malformed payload stays pending, unacknowledged")
    assert.ok(errors.some((e) => e !== "nope"), "the malformed payload was reported")
    assert.ok(parseErrors.length >= 1 && parseErrors.every((e) => e instanceof JobParseError), "credit pop wraps parse failures")
    assert.strictEqual(worker.metrics.completed, 4)
    worker.stop()
  })

  test("a full pop of unrunnable items does not stall credit dispatch (fix 1): malformed head at concurrency 1", async () => {
    const store = new BatchStore()
    const stored = await payloads(2)
    await store.load(3, (i) => (i === 0 ? "garbage" : stored[i - 1]!))
    const errors: string[] = []
    let ran = 0
    const worker = new Worker<string>(() => void ran++, {
      concurrency: 1,
      autoRun: false,
      errorHandler: (_w, e) => void errors.push(e.message),
    })
    worker.withQueue(store)
    worker.start()
    await eventually(() => ran === 2)
    assert.ok(errors.length >= 1, "the malformed payload was reported")
    worker.stop()
  })

  test("N unrunnable items at concurrency N do not stall credit dispatch (fix 1)", async () => {
    const store = new BatchStore()
    const stored = await payloads(2)
    await store.load(5, (i) => (i < 3 ? `garbage${i}` : stored[i - 3]!))
    let ran = 0
    const worker = new Worker<string>(() => void ran++, {
      concurrency: 3,
      autoRun: false,
      errorHandler: () => {},
    })
    worker.withQueue(store)
    worker.start()
    await eventually(() => ran === 2)
    worker.stop()
  })

  test("an all-malformed storage does not spin: pops are bounded and the resync is what retries (fix 1)", async () => {
    const store = new BatchStore()
    await store.load(500, (i) => `garbage${i}`)
    const worker = new Worker<string>(() => {}, { concurrency: 1, autoRun: false, errorHandler: () => {} })
    worker.withQueue(store)
    worker.start()
    await sleep(60)
    const pops = store.wants.length
    assert.ok(pops >= 1, "it did pop")
    assert.ok(pops <= 70, `bounded pops before going dry (saw ${pops})`)
    await sleep(20) // still inside the 100 ms resync delay
    assert.ok(store.wants.length <= 70, "dry: nothing more until the resync")
    await sleep(150) // past persistentResyncMs: the resync pops again
    assert.ok(store.wants.length > pops, `the resync popped again (${pops} -> ${store.wants.length})`)
    worker.stop()
  })

  test("items a pop returns beyond the asked count are reported, not dropped silently (FNC 9)", async () => {
    const store = new OverReturningStore()
    const stored = await payloads(6)
    await store.load(6, (i) => stored[i]!)
    const errors: string[] = []
    const worker = new Worker<string>(() => {}, {
      concurrency: 2,
      autoRun: false,
      errorHandler: (_w, e) => void errors.push(e.message),
    })
    worker.withQueue(store)
    worker.start()
    await eventually(() => errors.length >= 1)
    assert.match(errors[0]!, /returned 4 items.*asked for 2/)
    worker.stop()
  })

  test("a rejected credit pop is reported, and the resync pops again (FNC 10)", async () => {
    const store = new FailingFirstPopStore()
    const stored = await payloads(2)
    await store.load(2, (i) => stored[i]!)
    const errors: string[] = []
    let ran = 0
    const worker = new Worker<string>(() => void ran++, {
      concurrency: 1,
      autoRun: false,
      errorHandler: (_w, e) => void errors.push(e.message),
    })
    worker.withQueue(store)
    worker.start()
    await eventually(() => errors.includes("pop failed"))
    await eventually(() => ran === 2, 3000)
    assert.deepStrictEqual(errors, ["pop failed"])
    worker.stop()
  })

  test("a workflow task taken into a batch with plain jobs runs and completes the workflow (FNC 10)", async () => {
    const store = new MemoryWorkflowStore()
    const ran: string[] = []
    const worker = new Worker<string>((job) => void ran.push(job.data), { concurrency: 2, autoRun: false })
    const queue = worker.bindQueue()
    queue.add("plain-1")
    queue.add("plain-2")
    const wf = new Workflow(store, { id: "in-batch", pollMs: 1 })
    const first = wf.add("first", queue, "task-1")
    wf.add("second", queue, "task-2").after(first)
    await wf.submit()
    queue.add("plain-3")
    worker.start()
    const guard = abortAfter(5000)
    try {
      const record = await wf.wait({ signal: guard.signal })
      assert.strictEqual(record.state, "completed")
    } finally {
      guard.clear()
    }
    assert.deepStrictEqual([...ran].sort(), ["plain-1", "plain-2", "plain-3", "task-1", "task-2"])
    worker.stop()
  })

  test("a distributed batch store wakes the worker on enqueued", async () => {
    const store = new DistBatchStore()
    const seen: string[] = []
    const worker = new Worker<string>((job) => void seen.push(job.data), { concurrency: 3 })
    const queue = worker.withQueue(store)
    for (let i = 0; i < 5; i++) await queue.add(String(i))
    await eventually(() => seen.length === 5)
    assert.ok(store.wants.every((w) => w <= 3))
    worker.stop()
  })

  test("a second source bound mid-drain is served before the batch source ends (TestCreditSecondSourceMidDrain)", async () => {
    const n = 50
    const store = new BatchStore()
    const stored = await payloads(n)
    await store.load(n, (i) => stored[i]!)
    const order: string[] = []
    const worker = new Worker<string>(
      async (job) => {
        await sleep(5)
        order.push(job.data)
      },
      { concurrency: 1, autoRun: false },
    )
    worker.withQueue(store)
    worker.start()
    await eventually(() => order.length >= 3)
    const mem = worker.bindQueue({ priority: -1 })
    mem.add("mem")
    await eventually(() => order.includes("mem"))
    assert.ok(order.length < n, "served before the batch source drained")
    worker.stop()
  })

  test("storage without the batch method keeps one pop per job", async () => {
    const store = new MockPersistentQueue()
    let pops = 0
    const dequeue = store.dequeue.bind(store)
    store.dequeue = () => {
      pops++
      return dequeue()
    }
    let ran = 0
    const worker = new Worker<string>(() => void ran++, { concurrency: 4, autoRun: false })
    const queue = worker.withQueue(store as IPersistentQueue)
    for (let i = 0; i < 6; i++) await queue.add(String(i))
    worker.start()
    await within(worker.wait())
    assert.strictEqual(ran, 6)
    assert.ok(pops >= 6)
    worker.stop()
  })

  test("persistent storage is never batched: one slot holds at most one unacknowledged job", async () => {
    const store = new MockPersistentQueue()
    const gate = new Deferred<void>()
    let running = 0
    const worker = new Worker<string>(
      async () => {
        running++
        await gate.promise
      },
      { concurrency: 1, autoRun: false },
    )
    const queue = worker.withQueue(store as IPersistentQueue)
    for (let i = 0; i < 5; i++) await queue.add(String(i))
    worker.start()
    await eventually(() => running === 1)
    assert.strictEqual(store.pending.size, 1, "one popped, unacknowledged")
    assert.strictEqual(store.items.length, 4, "the rest stay in storage for other consumers")
    gate.resolve()
    await within(worker.wait())
    assert.strictEqual(store.pending.size, 0)
    worker.stop()
  })
})
