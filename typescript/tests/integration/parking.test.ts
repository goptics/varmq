import { describe, test } from "node:test"
import { strict as assert } from "node:assert"
import { Worker } from "../../src/main.ts"
import { Topic } from "../../src/topic.ts"
import { MemoryQueue } from "../../src/storage/index.ts"
import { JobCell } from "../../src/job/job.ts"
import { ParkedStore, PurgeState, purgeStateFor, type Stamp } from "../../src/dispatch-batch.ts"
import { Deferred, eventually, sleep } from "../helpers.ts"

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

/** True when nothing satisfying cond happens for ms: a negative assertion with a real wait. */
async function stays(cond: () => boolean, message: string, ms = 40): Promise<void> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    assert.strictEqual(cond(), false, message)
    await sleep(5)
  }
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

const num = (j: JobCell<any, any>): number => j.data as number
const seq = (n: number): number[] => [...Array(n).keys()]

/** A concurrency-1 worker whose first job blocks until `gate` opens. */
function lone() {
  const gate = new Deferred<void>()
  const { started, handler } = recorder(gate)
  const worker = new Worker<number>(handler, { concurrency: 1, autoRun: false })
  return { gate, started, worker }
}

const cell = (n: number): JobCell<number> => new JobCell<number>(n, "")
const stampOf = (state: PurgeState | null, seqNo = 0, hold: object | null = null): Stamp => ({
  state,
  epoch: state ? state.gen : 0,
  seq: seqNo,
  hold,
})

describe("parked store (Go TestParkUnparkOrder, TestParkScales, TestParkEdges, TestUnparkSkipsHeld)", () => {
  test("batches come back in dispatch order whatever order they were parked in, and a split batch keeps its place", () => {
    const store = new ParkedStore()
    const state = new PurgeState()
    const batch = (start: number, n: number): [JobCell<number>[], Stamp] => [
      Array.from({ length: n }, (_, i) => cell(start + i)),
      stampOf(state, start),
    ]
    for (const start of [20, 0, 10]) store.park(...batch(start, 5)) // parked out of order
    assert.strictEqual(store.size, 15)

    const first = store.unpark(3)! // smaller than a batch: batches get split
    assert.deepStrictEqual(first.jobs.map((j) => num(j)), [0, 1, 2])
    assert.strictEqual(first.stamp.seq, 0)
    store.park(first.jobs, first.stamp) // a second stop parks the piece handed out

    const got: number[] = []
    for (let next = store.unpark(3); next !== null; next = store.unpark(3)) {
      assert.strictEqual(next.stamp.seq, num(next.jobs[0]!), "the stamp numbers the first job handed out")
      got.push(...next.jobs.map((j) => num(j)))
    }
    assert.deepStrictEqual(got, [0, 1, 2, 3, 4, 10, 11, 12, 13, 14, 20, 21, 22, 23, 24])
    assert.strictEqual(store.size, 0)
  })

  test("parking and draining many one-job batches stays near linear", () => {
    const store = new ParkedStore()
    const state = new PurgeState()
    const n = 100_000
    const order = Array.from({ length: n }, (_, i) => i)
    for (let i = n - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1))
      ;[order[i], order[j]] = [order[j]!, order[i]!]
    }
    const start = Date.now()
    for (const s of order) store.park([cell(s)], stampOf(state, s))
    let prev = -1
    for (let next = store.unpark(1); next !== null; next = store.unpark(1)) {
      assert.ok(num(next.jobs[0]!) > prev, "dispatch order")
      prev = num(next.jobs[0]!)
    }
    assert.strictEqual(prev, n - 1, "every batch came back")
    assert.ok(Date.now() - start < 5000, "park and unpark must be near linear")
  })

  test("a batch purged before it is parked is closed, not parked", () => {
    const store = new ParkedStore()
    const state = new PurgeState()
    const stamp = stampOf(state)
    state.purge() // a purge landed after the batch was taken
    const jobs = [cell(0), cell(1), cell(2)]
    store.park(jobs, stamp)
    assert.strictEqual(store.size, 0)
    for (const j of jobs) assert.strictEqual(j.isClosed, true)
  })

  test("dropState closes only the purged storage's jobs", () => {
    const store = new ParkedStore()
    const purged = new PurgeState()
    const other = new PurgeState()
    const a = [cell(0), cell(1)]
    const b = [cell(2), cell(3), cell(4)]
    store.park(a, stampOf(purged))
    store.park(b, stampOf(other, 2))

    assert.strictEqual(store.dropState(purged), 2)
    assert.strictEqual(store.size, 3, "the other storage's jobs stay parked")
    assert.ok(a.every((j) => j.isClosed))
    assert.ok(b.every((j) => !j.isClosed))
  })

  test("a worker registers once per storage, and custom storage shares or splits state by object", () => {
    const state = new PurgeState()
    const hook = { drop: (): void => {} }
    state.register(hook)
    state.register(hook)
    assert.strictEqual(state.hooks, 1)

    const q = new MemoryQueue<JobCell>()
    assert.strictEqual(purgeStateFor(q), purgeStateFor(q), "one state per storage object")
    assert.notStrictEqual(purgeStateFor(q), purgeStateFor(new MemoryQueue<JobCell>()))
  })

  test("unpark skips batches of a paused queue and hands out a later unheld one", async () => {
    const store = new ParkedStore()
    const state = new PurgeState()
    const held = new MemoryQueue<JobCell>()
    await held.pause()
    store.park([cell(1)], stampOf(state, 1, held))
    store.park([cell(2)], stampOf(state, 2))

    const got = store.unpark(4)!
    assert.deepStrictEqual(got.jobs.map((j) => num(j)), [2], "the unheld batch behind the held one")
    assert.strictEqual(store.unheld(), 0)
    assert.strictEqual(store.unpark(4), null, "only a held batch left")
    assert.strictEqual(store.size, 1)

    await held.resume()
    assert.strictEqual(store.unheld(), 1)
    assert.deepStrictEqual(store.unpark(4)!.jobs.map((j) => num(j)), [1])
  })
})

describe("stop and pause park the rest of a batch (Go TestStopAndPauseParkBatchedJobs)", () => {
  test("stop, then start runs the rest in order", async () => {
    const { gate, started, worker } = lone()
    const queue = worker.bindQueue()
    const jobs = []
    for (let i = 0; i < 40; i++) jobs.push(queue.add(i)!)
    worker.start()
    await eventually(() => started.length === 1)
    assert.strictEqual(queue.len, 8, "31 wait in the batch, 8 in storage")

    worker.stop()
    gate.resolve()
    await within(worker.waitUntilStopped())

    assert.deepStrictEqual(started, [0], "only the job already running ran")
    assert.strictEqual(queue.len, 8, "storage untouched: the batch is parked on the worker")
    assert.strictEqual(worker.numPending, 39, "parked jobs count as pending")
    assert.strictEqual(worker.metrics.completed, 1)
    assert.strictEqual(worker.numProcessing, 0)
    for (const j of jobs.slice(1)) assert.strictEqual(j.status, "Queued")

    worker.start()
    await within(worker.wait())
    assert.deepStrictEqual(started, seq(40), "parked jobs first, then storage, in queue order")
    assert.strictEqual(queue.len, 0)
    assert.strictEqual(worker.numPending, 0)
    worker.stop()
  })

  test("pause, then resume runs the rest in order", async () => {
    const { gate, started, worker } = lone()
    const queue = worker.bindQueue()
    for (let i = 0; i < 40; i++) queue.add(i)
    worker.start()
    await eventually(() => started.length === 1)

    worker.pause()
    assert.strictEqual(worker.status, "Pausing")
    gate.resolve()
    await within(worker.waitUntilPaused())
    assert.deepStrictEqual(started, [0], "only the job already running ran")
    assert.strictEqual(worker.numPending, 39)
    assert.strictEqual(queue.len, 8)

    worker.resume()
    await within(worker.wait())
    assert.deepStrictEqual(started, seq(40))
    worker.stop()
  })

  test("restart runs parked jobs first", async () => {
    const { gate, started, worker } = lone()
    const queue = worker.bindQueue()
    for (let i = 0; i < 40; i++) queue.add(i)
    worker.start()
    await eventually(() => started.length === 1)
    const restarting = worker.restart()
    gate.resolve()
    await restarting
    await within(worker.wait())
    assert.deepStrictEqual(started, seq(40))
    worker.stop()
  })

  test("a worker paused or stopped while Idle has nothing to park, and wait() returns while halted with a parked tail", async () => {
    const { gate, started, worker } = lone()
    const queue = worker.bindQueue()
    for (let i = 0; i < 10; i++) queue.add(i)
    worker.start()
    await eventually(() => started.length === 1)
    worker.pause()
    gate.resolve()
    await within(worker.waitUntilPaused())
    await within(worker.wait()) // paused: only running jobs count
    assert.strictEqual(worker.numPending, 9)
    assert.strictEqual(await worker.numPendingExact(), 9)
    worker.resume()
    await within(worker.wait())
    assert.deepStrictEqual(started, seq(10))
    worker.stop()
  })

  test("resume with an empty storage still drains the parked jobs before wait() returns", async () => {
    const { gate, started, worker } = lone()
    const queue = worker.bindQueue()
    for (let i = 0; i < 20; i++) queue.add(i)
    worker.start()
    await eventually(() => started.length === 1)
    assert.strictEqual(queue.len, 0)
    worker.stop()
    gate.resolve()
    await within(worker.waitUntilStopped())
    assert.strictEqual(worker.numPending, 19)

    worker.start()
    await within(worker.wait())
    assert.deepStrictEqual(started, seq(20), "the loop runs on parked jobs alone")
    worker.stop()
  })

  test("a closed job parked by a pause is skipped on resume", async () => {
    const { gate, started, worker } = lone()
    const queue = worker.bindQueue()
    const jobs = []
    for (let i = 0; i < 5; i++) jobs.push(queue.add(i)!)
    worker.start()
    await eventually(() => started.length === 1)
    worker.pause()
    gate.resolve()
    await within(worker.waitUntilPaused())
    jobs[2]!.close()
    worker.resume()
    await within(worker.wait())
    assert.deepStrictEqual(started, [0, 1, 3, 4])
    assert.strictEqual(worker.numPending, 0)
    assert.strictEqual((await queue.inspector!.queueStats()).counts.processing, 0)
    worker.stop()
  })

  test("a batched job and a parked job are in neither the queue nor the run index but a handle can cancel them", async () => {
    const { gate, started, worker } = lone()
    const queue = worker.bindQueue()
    const jobs = []
    for (let i = 0; i < 4; i++) jobs.push(queue.add(i)!)
    worker.start()
    await eventually(() => started.length === 1)
    worker.pause()
    gate.resolve()
    await within(worker.waitUntilPaused())
    assert.strictEqual(jobs[1]!.status, "Queued")
    await jobs[1]!.cancel()
    assert.strictEqual(jobs[1]!.status, "Closed")
    worker.resume()
    await within(worker.wait())
    assert.deepStrictEqual(started, [0, 2, 3])
    worker.stop()
  })

  test("parked batches of several slots keep dispatch order across a stop and restart (Go TestParkedBatchesKeepDispatchOrder)", async () => {
    const gate = new Deferred<void>()
    const startedBefore: number[] = []
    let phase = 0
    const after: number[] = []
    const worker = new Worker<number>(
      async (job) => {
        if (phase === 0) {
          startedBefore.push(job.data)
          await gate.promise
        } else after.push(job.data)
      },
      { concurrency: 4, autoRun: false },
    )
    worker.seedJobNanos(1_000) // cheap enough to batch: the budget allows the cap
    const queue = worker.bindQueue()
    for (let i = 0; i < 200; i++) queue.add(i)

    worker.start()
    await eventually(() => startedBefore.length === 4)
    assert.strictEqual(queue.len, 78, "four batches (32, 32, 32, 26) left storage")
    worker.stop()
    phase = 1
    gate.resolve()
    await within(worker.waitUntilStopped())
    assert.strictEqual(worker.numPending, 196, "118 parked plus 78 stored")

    worker.start()
    await within(worker.wait())
    assert.strictEqual(after.length, 196)
    assert.strictEqual(new Set([...startedBefore, ...after]).size, 200, "every job ran exactly once")
    const heads = after.slice(0, 4)
    assert.deepStrictEqual(heads, [...heads].sort((a, b) => a - b), "parked batches restart in dispatch order")
    assert.ok(heads.every((h) => h < 122), "parked jobs go before the sources")
    worker.stop()
  })
})

describe("purge reaches batched and parked jobs (Go TestPurgeCancelsBatchedJobs, TestPurgeReachesJobsParkedByAnotherWorker)", () => {
  test("queue purge closes the rest of a running batch as the slot reaches it", async () => {
    const { gate, started, worker } = lone()
    const queue = worker.bindQueue()
    const jobs = []
    for (let i = 0; i < 40; i++) jobs.push(queue.add(i)!)
    worker.start()
    await eventually(() => started.length === 1)
    assert.strictEqual(jobs[0]!.status, "Processing")
    assert.strictEqual(jobs[1]!.status, "Queued", "second job waits in the batch buffer")

    queue.purge()
    gate.resolve()
    await within(worker.wait())

    assert.deepStrictEqual(started, [0], "only the job already running ran")
    for (const j of jobs.slice(1)) {
      await within(j.wait())
      assert.strictEqual(j.status, "Closed")
    }
    assert.strictEqual(worker.numPending, 0)
    assert.strictEqual(worker.numProcessing, 0)
    assert.strictEqual((await queue.inspector!.queueStats()).counts.processing, 0)
    assert.strictEqual(worker.metrics.completed, 1, "purged jobs never count as completed")

    const j = queue.add(99)!
    await within(j.wait())
    assert.deepStrictEqual(started, [0, 99], "the queue still works after a purge")
    worker.stop()
  })

  test("topic subscription purge closes the batch the same way", async () => {
    const { gate, started, worker } = lone()
    const topic = new Topic<number>()
    const sub = worker.withTopic(topic)
    for (let i = 0; i < 40; i++) assert.ok(topic.publish(i))
    worker.start()
    await eventually(() => started.length === 1)
    sub.purge()
    gate.resolve()
    await within(worker.wait())
    assert.deepStrictEqual(started, [0])
    assert.strictEqual(worker.numPending, 0)
    topic.publish(7)
    await eventually(() => started.length === 2)
    worker.stop()
  })

  test("purge while paused closes the parked jobs at once", async () => {
    const { gate, started, worker } = lone()
    const queue = worker.bindQueue()
    const jobs = []
    for (let i = 0; i < 40; i++) jobs.push(queue.add(i)!)
    worker.start()
    await eventually(() => started.length === 1)
    worker.pause()
    gate.resolve()
    await within(worker.waitUntilPaused())
    assert.strictEqual(worker.numPending, 39)

    queue.purge()
    assert.strictEqual(worker.numPending, 0, "parked jobs were dropped by the purge itself")
    for (const j of jobs.slice(1)) assert.strictEqual(j.status, "Closed")
    worker.resume()
    await within(worker.wait())
    assert.deepStrictEqual(started, [0], "nothing purged ran")
    worker.stop()
  })

  test("queue purge while stopped, then start runs nothing purged", async () => {
    const { gate, started, worker } = lone()
    const queue = worker.bindQueue()
    for (let i = 0; i < 40; i++) queue.add(i)
    worker.start()
    await eventually(() => started.length === 1)
    worker.stop()
    gate.resolve()
    await within(worker.waitUntilStopped())
    assert.strictEqual(worker.numPending, 39)
    queue.purge()
    assert.strictEqual(worker.numPending, 0)
    worker.start()
    await within(worker.wait())
    assert.deepStrictEqual(started, [0])
    worker.stop()
  })

  test("a purge through another worker's handle closes the jobs this worker parked", async () => {
    const { gate, started, worker: b } = lone()
    const a = new Worker<number>(() => {}, { autoRun: false })
    const store = new MemoryQueue<JobCell>()
    const qa = a.withQueue(store)
    const qb = b.withQueue(store)
    const jobs = []
    for (let i = 0; i < 40; i++) jobs.push(qb.add(i)!)
    b.start()
    await eventually(() => started.length === 1)
    b.pause()
    gate.resolve()
    await within(b.waitUntilPaused())
    assert.strictEqual(b.numPending, 39, "31 parked on b, 8 in storage")

    qa.purge() // through the other worker's handle

    for (const j of jobs.slice(1)) {
      await within(j.wait())
      assert.strictEqual(j.status, "Closed")
    }
    assert.strictEqual(b.numPending, 0)
    b.stop()
  })

  test("unsubscribe while stopped drops the unread payloads; parked jobs were already taken and still run", async () => {
    const { gate, started, worker } = lone()
    const topic = new Topic<number>()
    const sub = worker.withTopic(topic)
    for (let i = 0; i < 40; i++) topic.publish(i)
    worker.start()
    await eventually(() => started.length === 1)
    worker.stop()
    gate.resolve()
    await within(worker.waitUntilStopped())

    sub.unsubscribe()
    assert.strictEqual(worker.numPending, 31, "the 8 unread payloads are dropped, the 31 parked jobs stay")
    worker.start()
    await within(worker.wait())
    assert.strictEqual(started.length, 32, "the job that ran plus the 31 parked")
    worker.stop()
  })
})

describe("a paused queue holds its batch tail (Go TestQueuePauseParksBatchTail, TestPendingHeldAfterPark)", () => {
  test("the rest of a batch waits while its queue is paused, is not pending, and runs on resume", async () => {
    const gate = new Deferred<void>()
    const ran: number[] = []
    const worker = new Worker<number>(
      async (job) => {
        if (job.data === 0) await gate.promise
        ran.push(job.data)
      },
      1,
    )
    const queue = worker.bindQueue()

    worker.pause()
    for (let i = 0; i < 10; i++) queue.add(i)
    worker.resume() // concurrency 1: one batch of all 10
    await eventually(() => queue.len === 0)

    await queue.pause()
    gate.resolve()
    await eventually(() => ran.length === 1)
    await stays(() => ran.length > 1, "the rest waits")
    assert.strictEqual(worker.numPending, 0, "held jobs are not pending")
    await within(worker.wait())

    await queue.resume()
    await eventually(() => ran.length === 10)
    assert.deepStrictEqual(ran, seq(10))
    worker.stop()
  })

  test("a queue paused after its batch parked is left out of pending at once, and counted again on resume", async () => {
    const { gate, started, worker } = lone()
    const queue = worker.bindQueue()
    for (let i = 0; i < 10; i++) queue.add(i)
    worker.start()
    await eventually(() => started.length === 1)
    worker.pause()
    gate.resolve()
    await within(worker.waitUntilPaused())
    assert.strictEqual(worker.numPending, 9)

    await queue.pause()
    assert.strictEqual(worker.numPending, 0)
    await queue.resume()
    assert.strictEqual(worker.numPending, 9)
    worker.resume()
    await within(worker.wait())
    assert.deepStrictEqual(started, seq(10))
    worker.stop()
  })
})

describe("pending counts", () => {
  test("numPending includes queued, batched and parked jobs; queue len is storage only", async () => {
    const { gate, started, worker } = lone()
    const queue = worker.bindQueue()
    for (let i = 0; i < 100; i++) queue.add(i)
    worker.start()
    await eventually(() => started.length === 1)
    assert.strictEqual(queue.len, 68)
    assert.strictEqual(worker.numPending, 99, "stored 68 + batched 31")
    assert.strictEqual(await worker.numPendingExact(), 99)

    worker.pause()
    gate.resolve()
    await within(worker.waitUntilPaused())
    assert.strictEqual(queue.len, 68, "parking does not touch storage")
    assert.strictEqual(worker.numPending, 99, "stored 68 + parked 31")
    assert.strictEqual(await worker.numPendingExact(), 99)
    worker.resume()
    await within(worker.wait())
    worker.stop()
  })
})
