import { describe, test } from "node:test"
import { strict as assert } from "node:assert"
import { Worker } from "../../src/main.ts"
import { ProducerQueue } from "../../src/producer.ts"
import { JobCell, serializeJob } from "../../src/job/job.ts"
import { SourceManager, type Source } from "../../src/source.ts"
import {
  Deferred,
  MockDistributedQueue,
  MockPersistentQueue,
  ResultPersistentQueue,
  eventually,
  tick,
} from "../helpers.ts"

/** A persistent mock whose next dequeue can be held open by the test. */
class GatedQueue extends MockPersistentQueue {
  gate: Deferred<{ payload: string; ackId: string } | null> | null = null
  pops = 0

  override dequeue(): Promise<{ payload: string; ackId: string } | null> {
    this.pops++
    if (this.gate) {
      const gate = this.gate
      this.gate = null
      return gate.promise
    }
    return super.dequeue()
  }
}

function bounded<T>(promise: Promise<T>, ms = 3000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`promise did not settle within ${ms}ms`)), ms)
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

describe("persistent scheduling", () => {
  test("jobs stored before bind run without a local add to wake them", async () => {
    const storage = new MockPersistentQueue()
    await storage.enqueue(serializeJob("a", 1), "a")
    await storage.enqueue(serializeJob("b", 2), "b")

    const handled: number[] = []
    const worker = new Worker<number>((job) => {
      handled.push(job.data)
    })
    worker.withQueue(storage)

    await eventually(() => handled.length === 2)
    assert.deepEqual(handled.sort(), [1, 2])
    await eventually(() => storage.pending.size === 0)
    assert.equal(await storage.len(), 0)
    worker.stop()
  })

  test("jobs added while stopped survive a restart and then run", async () => {
    const storage = new MockPersistentQueue()
    const handled: number[] = []
    const worker = new Worker<number>(
      (job) => {
        handled.push(job.data)
      },
      { autoRun: false },
    )
    const queue = worker.withQueue(storage)

    assert.ok(await queue.add(1), "the stored job returns a handle")
    assert.deepEqual(handled, [])
    worker.start()
    await eventually(() => handled.length === 1)

    await worker.stopAndWait()
    assert.ok(await queue.add(2), "the stored job returns a handle")
    await worker.restart()
    await eventually(() => handled.length === 2)
    assert.deepEqual(handled, [1, 2])
    await eventually(() => storage.pending.size === 0)
    worker.stop()
  })

  test("an add during an empty read is retried, not stranded", async () => {
    const storage = new GatedQueue()
    await storage.enqueue(serializeJob("first", 1), "first")

    const handled: number[] = []
    const worker = new Worker<number>(
      (job) => {
        handled.push(job.data)
      },
      { autoRun: false },
    )
    const queue = worker.withQueue(storage)

    const gate = new Deferred<{ payload: string; ackId: string } | null>()
    storage.gate = gate
    worker.start()
    await eventually(() => storage.pops === 1)

    // The add lands while the storage read is in flight and announces itself.
    assert.ok(await queue.add(9), "the stored job returns a handle")
    gate.resolve(null) // the in-flight read saw nothing
    await eventually(() => handled.length === 2)
    assert.deepEqual(handled.sort(), [1, 9])
    await eventually(() => storage.pending.size === 0)
    worker.stop()
  })

  test("external adds without a local notification are found by the resync", async () => {
    const storage = new MockPersistentQueue()
    const handled: number[] = []
    const worker = new Worker<number>((job) => {
      handled.push(job.data)
    })
    worker.withQueue(storage)
    await bounded(worker.wait()) // the source is now dry and resyncing

    // No source.bump(), no worker.notify(): only the periodic resync can see it.
    await storage.enqueue(serializeJob("external", 7), "external")
    await eventually(() => handled.length === 1)
    assert.deepEqual(handled, [7])
    await eventually(() => storage.pending.size === 0)
    worker.stop()
  })

  test("a wait reads outside additions exactly instead of trusting the hint", async () => {
    const storage = new MockPersistentQueue()
    const handled: number[] = []
    const worker = new Worker<number>((job) => {
      handled.push(job.data)
    })
    worker.withQueue(storage)
    await bounded(worker.wait())

    await storage.enqueue(serializeJob("late", 5), "late")
    assert.equal(worker.numPending, 0, "the synchronous hint cannot see it yet")

    let settled = false
    const waiting = worker.wait().then(() => {
      settled = true
    })
    await tick()
    assert.equal(settled, false, "wait resolved while the storage still held a job")

    await bounded(waiting)
    assert.deepEqual(handled, [5])
    worker.stop()
  })

  test("a lying source hint cannot strand another source's job", async () => {
    const cell = new JobCell<number>(1, "real")
    const lying: Source = {
      len: 1,
      exactLen: () => Promise.resolve(1),
      next: () => null,
      nextAsync: () => Promise.resolve(null),
    }
    const real: Source = {
      len: 1,
      exactLen: () => Promise.resolve(1),
      next: () => cell,
      nextAsync: () => Promise.resolve(cell),
    }

    const sync = new SourceManager("priority")
    sync.add(lying, 0)
    sync.add(real, 1)
    assert.strictEqual(sync.next(), cell)

    const async = new SourceManager("priority")
    async.add(lying, 0)
    async.add(real, 1)
    assert.strictEqual(await async.nextAsync(), cell)
  })
})

describe("durable outcomes", () => {
  test("a failed handler rejects with its reason instead of acknowledging", async () => {
    const storage = new MockPersistentQueue()
    const worker = new Worker<number>(
      () => {
        throw new Error("boom")
      },
      { errorHandler: () => {} },
    )
    const queue = worker.withQueue(storage)
    assert.ok(await queue.add(1), "the stored job returns a handle")

    await eventually(() => storage.rejected.size === 1)
    assert.deepEqual([...storage.rejected.values()], ["boom"])
    assert.equal(storage.pending.size, 0)
    assert.equal(worker.metrics.failed, 1)
    worker.stop()
  })

  test("a refused rejection leaves the job pending and open, and a retry settles it", async () => {
    const storage = new MockPersistentQueue()
    storage.failRejects = true
    await storage.enqueue(serializeJob("bad", 1), "bad")
    const item = await storage.dequeue()
    assert.ok(item)

    const cell = new JobCell<number>(1, "bad")
    cell.setAck(storage, item.ackId)
    cell.startProcessing()
    cell.sendError(new Error("bad data"))
    cell.finish()

    await assert.rejects(async () => {
      await cell.closeInternal()
    }, /failed to reject/)
    assert.equal(cell.isClosed, false)
    assert.equal(storage.pending.size, 1)

    storage.failRejects = false
    assert.equal(await cell.closeInternal(), true)
    assert.equal(cell.isClosed, true)
    assert.equal(storage.rejected.get(item.ackId), "bad data")
    assert.equal(storage.pending.size, 0)
  })

  test("result storage records the result through acknowledgeResult", async () => {
    const storage = new ResultPersistentQueue()
    await storage.enqueue(serializeJob("r", 1), "r")
    const item = await storage.dequeue()
    assert.ok(item)

    const cell = new JobCell<number, { ok: boolean }>(1, "r")
    cell.setAck(storage, item.ackId)
    cell.startProcessing()
    cell.sendResult({ ok: true })
    cell.finish()

    assert.equal(await cell.closeInternal(), true)
    assert.deepEqual(JSON.parse(storage.results.get(item.ackId) ?? "null"), { ok: true })
    assert.equal(storage.pending.size, 0)
  })

  test("result storage without result support falls back to acknowledge", async () => {
    const storage = new MockPersistentQueue()
    await storage.enqueue(serializeJob("r", 1), "r")
    const item = await storage.dequeue()
    assert.ok(item)

    const cell = new JobCell<number, number>(1, "r")
    cell.setAck(storage, item.ackId)
    cell.startProcessing()
    cell.sendResult(42)
    cell.finish()

    assert.equal(await cell.closeInternal(), true)
    assert.equal(storage.pending.size, 0)
    assert.equal(cell.isClosed, true)
  })

  test("a refused or unserializable result acknowledges without one", async () => {
    const refused = new ResultPersistentQueue()
    refused.failResultAcks = true
    await refused.enqueue(serializeJob("r", 1), "r")
    const refusedItem = await refused.dequeue()
    assert.ok(refusedItem)

    const refusedCell = new JobCell<number, number>(1, "r")
    refusedCell.setAck(refused, refusedItem.ackId)
    refusedCell.startProcessing()
    refusedCell.sendResult(5)
    refusedCell.finish()
    assert.equal(await refusedCell.closeInternal(), true)
    assert.equal(refused.results.size, 0)
    assert.equal(refused.pending.size, 0)

    const circularStorage = new ResultPersistentQueue()
    await circularStorage.enqueue(serializeJob("c", 1), "c")
    const circularItem = await circularStorage.dequeue()
    assert.ok(circularItem)
    const circular: Record<string, unknown> = {}
    circular.self = circular

    const circularCell = new JobCell<number, unknown>(1, "c")
    circularCell.setAck(circularStorage, circularItem.ackId)
    circularCell.startProcessing()
    circularCell.sendResult(circular)
    circularCell.finish()
    assert.equal(await circularCell.closeInternal(), true)
    assert.equal(circularStorage.results.size, 0)
    assert.equal(circularStorage.pending.size, 0)
  })
})

describe("persistent payload handling", () => {
  test("circular and BigInt payloads are refused without throwing out of add", async () => {
    const storage = new MockPersistentQueue()
    const worker = new Worker<unknown>(() => {}, { autoRun: false })
    const queue = worker.withQueue(storage)
    const circular: Record<string, unknown> = {}
    circular.self = circular

    assert.equal(await queue.add(circular), null)
    assert.equal(await queue.add(1n), null)
    assert.strictEqual(storage.items.length, 0)
    assert.strictEqual(queue.submitted, 0)

    const distributed = new ProducerQueue<unknown>(new MockDistributedQueue())
    assert.equal(await distributed.add(circular), null)
    assert.equal(await distributed.add(2n), null)
  })

  test("the stored envelope carries enqueued_at", async () => {
    const storage = new MockPersistentQueue()
    const worker = new Worker<number>(() => {}, { autoRun: false })
    const queue = worker.withQueue(storage)

    const before = Date.now()
    assert.ok(await queue.add(1), "the stored job returns a handle")
    const envelope = JSON.parse(storage.items[0]!.payload) as {
      id?: unknown
      status?: unknown
      data?: unknown
      enqueued_at?: unknown
    }
    assert.equal(typeof envelope.enqueued_at, "number")
    assert.ok((envelope.enqueued_at as number) >= before)
    assert.ok((envelope.enqueued_at as number) <= Date.now())
    assert.equal(envelope.status, "Created")
    assert.equal(envelope.data, 1)
  })

  test("malformed stored JSON cannot stall the jobs behind it", async () => {
    const storage = new MockPersistentQueue()
    await storage.enqueue("{not json", "bad")
    await storage.enqueue(serializeJob("good", 3), "good")

    const handled: number[] = []
    const errors: Error[] = []
    const worker = new Worker<number>(
      (job) => {
        handled.push(job.data)
      },
      { errorHandler: (_worker, error) => errors.push(error) },
    )
    worker.withQueue(storage)

    await eventually(() => handled.length === 1)
    assert.deepEqual(handled, [3])
    assert.ok(errors.length >= 1, "the malformed payload is reported")
    assert.equal(await storage.len(), 1) // left pending for the adapter's retry
    worker.stop()
  })
})
