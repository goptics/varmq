import { describe, test } from "node:test"
import { strict as assert } from "node:assert"
import { ErrWorker, ResultWorker, Worker } from "../../src/main.ts"
import { Queue, PriorityQueue } from "../../src/queues.ts"
import {
  PersistentQueue,
  PersistentPriorityQueue,
  PersistentErrQueue,
  PersistentErrPriorityQueue,
  PersistentResultQueue,
  PersistentResultPriorityQueue,
} from "../../src/persistent.ts"
import { MemoryQueue, MemoryPriorityQueue } from "../../src/storage/index.ts"
import type { IQueue } from "../../src/storage/interfaces.ts"
import { JobCell, serializeJob } from "../../src/job/job.ts"
import {
  MockDistributedQueue,
  MockPersistentPriorityQueue,
  MockPersistentQueue,
  ResultPersistentQueue,
  SharedStore,
  eventually,
  sleep,
} from "../helpers.ts"

/**
 * A persistent mock with a working capacity and a counted len(), so tests
 * can watch isFull and the dry-source resync.
 */
class CappedQueue extends MockPersistentQueue {
  lens = 0
  #capacity = 0

  override len(): Promise<number> {
    this.lens++
    return super.len()
  }

  setCapacity(capacity: number): void {
    this.#capacity = capacity
  }

  override enqueue(payload: string, id: string): Promise<boolean> {
    if (this.closed) return Promise.resolve(false)
    if (this.#capacity > 0 && this.items.length + this.pending.size >= this.#capacity) {
      return Promise.resolve(false)
    }
    return super.enqueue(payload, id)
  }
}

describe("unified withQueue detection", () => {
  test("an in-memory storage keeps the synchronous facade", () => {
    const worker = new Worker<number>(() => {}, { autoRun: false })
    const queue = worker.withQueue(new MemoryQueue<JobCell>())

    assert.ok(queue instanceof Queue)
    const job = queue.add(1)
    assert.ok(job, "in-memory add stays synchronous and returns a handle")
    assert.strictEqual(typeof queue.len, "number", "in-memory len stays a property")
    assert.strictEqual((queue as unknown as { numPending?: unknown }).numPending, undefined)
  })

  test("an acknowledgeable storage binds the durable facade", () => {
    const worker = new Worker<number>(() => {}, { autoRun: false })
    const queue = worker.withQueue(new MockPersistentQueue())

    assert.ok(queue instanceof PersistentQueue)
    assert.strictEqual(typeof queue.len, "function", "durable len is async")
    assert.strictEqual((queue as unknown as { numPending?: unknown }).numPending, undefined)
  })

  test("a distributed storage binds the durable facade and wakes on notifications", async () => {
    const storage = new MockDistributedQueue()
    const handled: number[] = []
    const worker = new Worker<number>((job) => {
      handled.push(job.data)
    })
    const queue = worker.withQueue(storage)

    assert.ok(queue instanceof PersistentQueue)

    // Another instance feeds the same storage; the notification wakes the worker.
    await storage.enqueue(serializeJob("external", 7), "external")
    await eventually(() => handled.length === 1)
    assert.deepEqual(handled, [7])
    worker.stop()
  })

  test("withPriorityQueue detects in-memory and durable storages", async () => {
    const worker = new Worker<number>(() => {}, { autoRun: false })
    const memory = worker.withPriorityQueue(new MemoryPriorityQueue<JobCell>())
    assert.ok(memory instanceof PriorityQueue)
    assert.strictEqual(typeof memory.len, "number")

    const durable = worker.withPriorityQueue(new MockPersistentPriorityQueue())
    assert.ok(durable instanceof PersistentPriorityQueue)
    assert.strictEqual(typeof durable.len, "function")
  })

  test("error and result workers detect durable storages too", () => {
    const errWorker = new ErrWorker<number>(() => null, { autoRun: false })
    const errQueue = errWorker.withQueue(new MockPersistentQueue())
    assert.ok(errQueue instanceof PersistentErrQueue)
    const errPriority = errWorker.withPriorityQueue(new MockPersistentPriorityQueue())
    assert.ok(errPriority instanceof PersistentErrPriorityQueue)

    const resultWorker = new ResultWorker<number, number>((job) => job.data, { autoRun: false })
    const resultQueue = resultWorker.withQueue(new ResultPersistentQueue())
    assert.ok(resultQueue instanceof PersistentResultQueue)
    const resultPriority = resultWorker.withPriorityQueue(new MockPersistentPriorityQueue())
    assert.ok(resultPriority instanceof PersistentResultPriorityQueue)
  })
})

describe("durable facade adds", () => {
  test("add returns a detached handle for a job without an id", async () => {
    const storage = new MockPersistentQueue()
    const worker = new Worker<number>(() => {}, { autoRun: false })
    const queue = worker.withQueue(storage)

    const job = await queue.add(1)
    assert.ok(job, "a stored job returns a handle")
    assert.strictEqual(job.id, "")
    assert.strictEqual(job.isClosed, true, "a no-id handle never learns the outcome")
    assert.strictEqual(job.status, "Closed")
    await job.wait()
    assert.strictEqual(storage.items.length, 1, "the job is still stored")
    assert.strictEqual(queue.submitted, 1)
  })

  test("add returns a live handle for an id'd job, and close detaches it", async () => {
    const storage = new SharedStore() // reports outcomes: an id'd handle stays open
    const worker = new Worker<number>(() => {}, { autoRun: false })
    const queue = worker.withQueue(storage)

    const job = await queue.add(1, { jobId: "j1" })
    assert.ok(job)
    assert.strictEqual(job.id, "j1")
    assert.strictEqual(job.status, "Queued")
    assert.strictEqual(job.isClosed, false)

    assert.strictEqual(job.close(), true)
    await job.wait()
    assert.strictEqual(job.close(), false, "close is idempotent")
  })

  test("an id'd job on outcome-less storage detaches at once and still runs", async () => {
    // A real id does not imply watchability (Go watchRemote).
    const storage = new MockPersistentQueue()
    const handled: number[] = []
    const worker = new Worker<number>((job) => {
      handled.push(job.data)
    })
    const queue = worker.withQueue(storage)

    const job = await queue.add(42, { jobId: "run" })
    assert.ok(job)
    assert.strictEqual(job.isClosed, true, "no OutcomeWatcher: detached, never left hanging open")
    assert.ok((await (job as unknown as { err(): Promise<Error | null> }).err()) instanceof Error)
    await eventually(() => handled.length === 1)
    await eventually(() => storage.pending.size === 0, 3000) // acknowledged
    worker.stop()
  })

  test("an id'd job on outcome-reporting storage ends with its outcome", async () => {
    const storage = new SharedStore()
    const handled: number[] = []
    const worker = new Worker<number>((job) => {
      handled.push(job.data)
    })
    const queue = worker.withQueue(storage)

    const job = await queue.add(42, { jobId: "run" })
    assert.ok(job)
    assert.strictEqual(job.isClosed, false, "waiting for the outcome")
    await job.wait()
    assert.strictEqual(job.isClosed, true)
    assert.strictEqual(job.status, "Closed")
    assert.deepStrictEqual(handled, [42])
    assert.strictEqual(await (job as unknown as { err(): Promise<Error | null> }).err(), null)
    worker.stop()
  })

  test("only a given id is deduplicated, and refusals return null", async () => {
    const storage = new MockPersistentQueue()
    storage.dedupById = true
    const worker = new Worker<number>(() => {}, { autoRun: false })
    const queue = worker.withQueue(storage)

    assert.ok(await queue.add(1, { jobId: "dup" }))
    assert.strictEqual(await queue.add(2, { jobId: "dup" }), null, "duplicate given id refused")
    assert.ok(await queue.add(3), "a generated/empty id never dedupes")
    assert.strictEqual(queue.submitted, 2)
  })

  test("generated ids are never offered for dedup; caller-given ids are", async () => {
    const storage = new MockPersistentQueue()
    storage.dedupById = true
    const worker = new Worker<number>(() => {}, {
      autoRun: false,
      jobIdGenerator: () => "gen", // constant: a deduped generated id would refuse forever
    })
    const queue = worker.withQueue(storage)

    assert.ok(await queue.add(1), "a generated id is stored, not deduplicated")
    assert.ok(await queue.add(2), "the second generated id stores too")
    assert.strictEqual(JSON.parse(storage.items[0]!.payload).id, "gen", "the payload keeps the real id")

    assert.ok(await queue.add(3, { jobId: "dup" }))
    assert.strictEqual(await queue.add(4, { jobId: "dup" }), null, "a given id dedupes")
    assert.strictEqual(storage.items.length, 3)
    assert.strictEqual(queue.submitted, 3)
  })

  test("generated addAll members are never offered for dedup either", async () => {
    const storage = new MockPersistentQueue()
    storage.dedupById = true
    const worker = new Worker<number>(() => {}, {
      autoRun: false,
      jobIdGenerator: () => "gen",
    })
    const queue = worker.withQueue(storage)

    const group = await queue.addAll([{ data: 1 }, { data: 2 }, { data: 3, id: "a" }])
    assert.strictEqual(storage.items.length, 3, "all three stored; none deduplicated")
    // Durable addAll prefixes only caller-given member ids (Go durable_queue.go);
    // generated ids stay as the generator made them, so a remote watcher
    // subscribes to the exact id stored.
    assert.deepStrictEqual(
      storage.items.map((item) => JSON.parse(item.payload).id),
      ["gen", "gen", "g:a"],
    )
    assert.strictEqual(group.numPending, 0, "outcome-less storage: every member detached at once")
    assert.strictEqual(queue.submitted, 3)
  })

  test("unserializable payloads are refused without throwing", async () => {
    const storage = new MockPersistentQueue()
    const worker = new Worker<unknown>(() => {}, { autoRun: false })
    const queue = worker.withQueue(storage)
    const circular: Record<string, unknown> = {}
    circular.self = circular

    assert.strictEqual(await queue.add(circular), null)
    assert.strictEqual(await queue.add(1n), null)
    assert.strictEqual(storage.items.length, 0)
    assert.strictEqual(queue.submitted, 0)
  })

  test("addAll returns a group whose detached members count off at once", async () => {
    const storage = new SharedStore() // reports outcomes: the id'd member stays open
    const worker = new Worker<number>(() => {}, { autoRun: false })
    const queue = worker.withQueue(storage)

    const group = await queue.addAll([{ data: 1 }, { data: 2, id: "a" }])
    assert.strictEqual(group.numPending, 1, "only the id'd member stays open")
    assert.deepStrictEqual(
      storage.items.map((item) => item.id),
      ["", "g:a"],
    )
    assert.strictEqual(queue.submitted, 2)
  })

  test("addAll counts refused members off and skips them", async () => {
    const storage = new MockPersistentQueue()
    storage.closed = true
    const worker = new Worker<number>(() => {}, { autoRun: false })
    const queue = worker.withQueue(storage)

    const group = await queue.addAll([{ data: 1 }, { data: 2 }])
    assert.strictEqual(group.numPending, 0)
    assert.strictEqual(storage.items.length, 0)
    assert.strictEqual(queue.submitted, 0)
    await group.wait()
  })

  test("addAll wakes the worker at once on plain acknowledgeable storage", async () => {
    const storage = new MockPersistentQueue() // not distributed: only the resync could otherwise see it
    const handled: number[] = []
    const worker = new Worker<number>((job) => {
      handled.push(job.data)
    })
    const queue = worker.withQueue(storage)
    await bounded(worker.wait()) // dry: the resync polls from here

    const group = await queue.addAll([{ data: 1 }, { data: 2 }])
    assert.ok(worker.numPending >= 1, "the add poked the hint; dispatch needs no resync")
    await eventually(() => handled.length === 2)
    await group.wait() // unnamed members detached at once
  })
})

describe("durable facade lengths, capacity, purge and close", () => {
  test("len and isFull are exact async reads", async () => {
    const storage = new CappedQueue()
    storage.setCapacity(1)
    const worker = new Worker<number>(() => {}, { autoRun: false })
    const queue = worker.withQueue(storage, { capacity: 1 })

    assert.strictEqual(await queue.len(), 0)
    assert.strictEqual(await queue.isFull(), false)
    assert.ok(await queue.add(1, { jobId: "a" }))
    assert.strictEqual(await queue.len(), 1)
    assert.strictEqual(await queue.isFull(), true)
    assert.strictEqual(await queue.add(2), null, "full storage refuses")
  })

  test("isFull is always false without a capacity", async () => {
    const worker = new Worker<number>(() => {}, { autoRun: false })
    const queue = worker.withQueue(new MockPersistentQueue())
    assert.strictEqual(await queue.isFull(), false)
  })

  test("purge drops stored jobs and detaches live handles", async () => {
    const storage = new MockPersistentQueue()
    const worker = new Worker<number>(() => {}, { autoRun: false })
    const queue = worker.withQueue(storage)

    const job = await queue.add(1, { jobId: "a" })
    assert.ok(job)
    await queue.purge()
    assert.strictEqual(await queue.len(), 0)
    assert.strictEqual(job.isClosed, true, "a purged job never ends on its storage")
    await job.wait()
  })

  test("close refuses later adds, detaches live handles, and stops the dry resync", async () => {
    const storage = new CappedQueue()
    const handled: number[] = []
    const worker = new Worker<number>((job) => {
      handled.push(job.data)
    })
    const queue = worker.withQueue(storage)
    await bounded(worker.wait()) // dry: the resync polls from here

    const grows = storage.lens
    await sleep(250)
    assert.ok(storage.lens > grows, "the dry source resyncs while open")

    const job = await queue.add(1, { jobId: "live" })
    assert.ok(job)
    await queue.close()
    assert.strictEqual(await queue.add(2), null)
    assert.strictEqual(job.isClosed, true, "a closed facade detaches its live handles")

    const before = storage.lens
    await sleep(250)
    assert.ok(storage.lens - before <= 1, "the resync stops after close")
    worker.stop()
  })
})

describe("durable outcomes per worker kind", () => {
  test("an error worker's durable queue rejects failed jobs with their reason", async () => {
    const storage = new MockPersistentQueue()
    const errWorker = new ErrWorker<number>(
      () => new Error("boom"),
      { autoRun: false, errorHandler: () => {} },
    )
    const queue = errWorker.withQueue(storage)
    const job = await queue.add(1)
    assert.ok(job)
    errWorker.start()
    await eventually(() => storage.rejected.size === 1)
    assert.deepEqual([...storage.rejected.values()], ["boom"])
    assert.strictEqual(storage.pending.size, 0)
    errWorker.stop()
  })

  test("a result worker's durable queue stores results through acknowledgeResult", async () => {
    const storage = new ResultPersistentQueue()
    const resultWorker = new ResultWorker<number, number>((job) => job.data * 2, { autoRun: false })
    const queue = resultWorker.withQueue(storage)
    const job = await queue.add(21, { jobId: "r1" })
    assert.ok(job)
    resultWorker.start()
    await eventually(() => storage.results.size === 1)
    assert.deepEqual(JSON.parse([...storage.results.values()][0] ?? "null"), 42)
    assert.strictEqual(storage.pending.size, 0)
    assert.strictEqual(job.isClosed, true, "outcome-less storage: the handle detached at once")
    resultWorker.stop()
  })
})

describe("durable job-handle close settlement", () => {
  test("a failed job closed by hand is rejected, never acknowledged as success", async () => {
    const storage = new MockPersistentQueue()
    await storage.enqueue(serializeJob("bad", 1), "bad")
    const item = await storage.dequeue()
    assert.ok(item)

    const cell = new JobCell<number>(1, "bad")
    cell.setAck(storage, item.ackId)
    cell.startProcessing()
    cell.finish()
    cell.sendError(new Error("bad data"))

    assert.strictEqual(await cell.close(), true)
    assert.deepEqual([...storage.rejected.values()], ["bad data"], "rejected with its reason")
    assert.strictEqual(storage.pending.size, 0)
    assert.equal(await storage.acknowledge(item.ackId), false, "never acknowledged")
  })

  test("a refused settlement throws out of close and leaves the job open", async () => {
    const storage = new MockPersistentQueue()
    storage.failAcks = true
    await storage.enqueue(serializeJob("stuck", 1), "stuck")
    const item = await storage.dequeue()
    assert.ok(item)

    const cell = new JobCell<number>(1, "stuck")
    cell.setAck(storage, item.ackId)
    cell.startProcessing()
    cell.finish()

    await assert.rejects(
      async () => {
        await cell.close()
      },
      /failed to acknowledge/,
    )
    assert.strictEqual(cell.isClosed, false, "a refused ack cannot falsely claim closure")
    assert.strictEqual(storage.pending.size, 1)
  })
})

describe("worker metrics and queue submission counts", () => {
  test("worker metrics expose only completed, successful and failed", async () => {
    const worker = new Worker<number>((job) => {
      if (job.data < 0) throw new Error("no")
    })
    const queue = worker.withQueue(new MockPersistentQueue())
    assert.ok(await queue.add(1))
    await eventually(() => worker.metrics.completed === 1)

    assert.strictEqual((worker.metrics as unknown as { submitted?: number }).submitted, undefined)
    assert.strictEqual(
      typeof (worker.metrics as unknown as { incSubmitted?: unknown }).incSubmitted,
      "undefined",
    )
    assert.strictEqual(worker.metrics.completed, 1)
    assert.strictEqual(worker.metrics.successful, 1)
    assert.strictEqual(worker.metrics.failed, 0)
    worker.stop()
  })

  test("in-memory queues count their own submissions", () => {
    const worker = new Worker<number>(() => {}, { autoRun: false })
    const storage = new MemoryQueue<JobCell>()
    const queue = worker.withQueue(storage, { capacity: 1 })

    assert.ok(queue.add(1))
    assert.strictEqual(queue.add(2), null, "the storage is full")
    assert.strictEqual(queue.submitted, 1)

    const dedup = worker.withQueue(new MemoryQueue<JobCell>())
    assert.ok(dedup.add(1, { jobId: "x" }))
    assert.strictEqual(dedup.add(2, { jobId: "x" }), null)
    assert.strictEqual(dedup.submitted, 1)
  })
})

describe("in-memory dedup contract", () => {
  test("enqueueOnce is required on IQueue and IPriorityQueue", () => {
    const storage = new MemoryQueue<JobCell>()
    assert.strictEqual(typeof storage.enqueueOnce, "function")
    const priority = new MemoryPriorityQueue<JobCell>()
    assert.strictEqual(typeof priority.enqueueOnce, "function")
  })

  test("a legacy storage without enqueueOnce still binds and stores", () => {
    class LegacyQueue implements Pick<IQueue<JobCell>, "len" | "values" | "purge" | "close" | "enqueue" | "dequeue"> {
      items: JobCell[] = []
      len(): number {
        return this.items.length
      }
      values(): JobCell[] {
        return [...this.items]
      }
      purge(): void {
        this.items = []
      }
      close(): void {}
      enqueue(item: JobCell): boolean {
        this.items.push(item)
        return true
      }
      dequeue(): JobCell | null {
        return this.items.shift() ?? null
      }
    }

    const worker = new Worker<number>(() => {}, { autoRun: false })
    const queue = worker.withQueue(new LegacyQueue() as unknown as IQueue<JobCell>)
    assert.ok(queue.add(1))
    assert.strictEqual(queue.len, 1)
  })
})

/** Rejects if the promise does not settle within ms (keeps hangs visible). */
function bounded<T>(promise: Promise<T>, ms = 3000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`did not settle within ${ms}ms`)), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}
