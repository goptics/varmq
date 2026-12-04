import { describe, test } from "node:test"
import { strict as assert } from "node:assert"
import {
  ProducerQueue,
  ProducerErrQueue,
  ProducerResultQueue,
  ProducerPriorityQueue,
  ProducerErrPriorityQueue,
  ProducerResultPriorityQueue,
} from "../../src/producer.ts"
import {
  MockDistributedQueue,
  MockPersistentPriorityQueue,
  MockPersistentQueue,
  ResultPersistentQueue,
  SharedStore,
  sleep,
} from "../helpers.ts"

describe("producer queue variants", () => {
  test("all six variants construct over acknowledgeable storage", () => {
    assert.ok(new ProducerQueue(new MockPersistentQueue()) instanceof ProducerQueue)
    assert.ok(new ProducerErrQueue(new MockPersistentQueue()) instanceof ProducerErrQueue)
    assert.ok(new ProducerResultQueue(new ResultPersistentQueue()) instanceof ProducerResultQueue)
    assert.ok(
      new ProducerPriorityQueue(new MockPersistentPriorityQueue()) instanceof ProducerPriorityQueue,
    )
    assert.ok(
      new ProducerErrPriorityQueue(new MockPersistentPriorityQueue()) instanceof
        ProducerErrPriorityQueue,
    )
    assert.ok(
      new ProducerResultPriorityQueue(new MockPersistentPriorityQueue()) instanceof
        ProducerResultPriorityQueue,
    )
  })
})

describe("producer adds and handles", () => {
  test("add without an id stores the job and returns a detached handle", async () => {
    const storage = new MockPersistentQueue()
    const queue = new ProducerQueue<number>(storage)

    const job = await queue.add(1)
    assert.ok(job)
    assert.strictEqual(job.id, "", "a producer generates no id")
    assert.strictEqual(job.isClosed, true, "no id: the handle never learns the outcome")
    assert.strictEqual(job.status, "Closed")
    await job.wait()
    assert.strictEqual(storage.items.length, 1, "the job is still stored")
    assert.strictEqual(queue.submitted, 1)
  })

  test("add with an id returns a live handle that close detaches", async () => {
    const storage = new SharedStore() // reports outcomes: an id'd handle stays open
    const queue = new ProducerQueue<number>(storage)

    const job = await queue.add(1, { jobId: "order-42" })
    assert.ok(job)
    assert.strictEqual(job.id, "order-42")
    assert.strictEqual(job.status, "Queued")
    assert.strictEqual(job.isClosed, false)

    assert.strictEqual(job.close(), true, "close stops the wait, not the job")
    await job.wait()
    assert.strictEqual(job.close(), false)
  })

  test("err producers return err handles reporting the detached outcome", async () => {
    const queue = new ProducerErrQueue<number>(new MockPersistentQueue())
    const job = await queue.add(1, { jobId: "e1" })
    assert.ok(job)
    job.close()
    const error = await job.err()
    assert.ok(error instanceof Error, "a detached handle reports it")
    assert.match(error?.message ?? "", /outcome unknown/)
  })

  test("result producers return result handles that reject when detached", async () => {
    const queue = new ProducerResultQueue<number, string>(new ResultPersistentQueue())
    const job = await queue.add(1, { jobId: "r1" })
    assert.ok(job)
    job.close()
    await assert.rejects(job.result(), /outcome unknown/)
  })

  test("refused adds return null: closed storage, unserializable payload, duplicate id", async () => {
    const closed = new MockPersistentQueue()
    await closed.close()
    const closedQueue = new ProducerQueue<number>(closed)
    assert.strictEqual(await closedQueue.add(1), null)
    assert.strictEqual(closedQueue.submitted, 0)

    const circular: Record<string, unknown> = {}
    circular.self = circular
    const queue = new ProducerQueue<unknown>(new MockPersistentQueue())
    assert.strictEqual(await queue.add(circular), null)
    assert.strictEqual(await queue.add(1n), null)
    assert.strictEqual(queue.submitted, 0)

    const dedupStorage = new MockPersistentQueue()
    dedupStorage.dedupById = true
    const dedupQueue = new ProducerQueue<number>(dedupStorage)
    assert.ok(await dedupQueue.add(1, { jobId: "dup" }))
    assert.strictEqual(await dedupQueue.add(2, { jobId: "dup" }), null)
    assert.strictEqual(dedupQueue.submitted, 1)
  })

  test("producer ids are never generated, so two id-less adds both store", async () => {
    const storage = new MockPersistentQueue()
    storage.dedupById = true
    const queue = new ProducerQueue<number>(storage)
    assert.ok(await queue.add(1))
    assert.ok(await queue.add(2))
    assert.strictEqual(storage.items.length, 2)
  })
})

describe("producer addAll", () => {
  test("tracks members; unnamed items detach at once, id'd ones stay open", async () => {
    const storage = new SharedStore()
    const queue = new ProducerQueue<number>(storage)

    const group = await queue.addAll([{ data: 1 }, { data: 2, id: "a" }])
    assert.strictEqual(group.numPending, 1)
    assert.deepStrictEqual(
      storage.items.map((item) => item.id),
      ["", "g:a"],
    )
    assert.strictEqual(queue.submitted, 2)
  })

  test("refused members count off without entering storage", async () => {
    const storage = new SharedStore()
    storage.dedupById = true
    const queue = new ProducerQueue<number>(storage)

    const group = await queue.addAll([
      { data: 1, id: "a" },
      { data: 2, id: "a" }, // duplicate: refused
    ])
    assert.strictEqual(group.numPending, 1)
    assert.strictEqual(storage.items.length, 1)
    assert.strictEqual(queue.submitted, 1)
  })

  test("err and result groups report their member ends", async () => {
    const errQueue = new ProducerErrQueue<number>(new SharedStore())
    const errGroup = await errQueue.addAll([{ data: 1 }, { data: 2, id: "a" }])
    assert.strictEqual(errGroup.numPending, 1)

    const errors: Error[] = []
    const collecting = (async () => {
      for await (const error of errGroup.errs()) errors.push(error)
    })()
    await sleep(20)
    assert.strictEqual(errors.length, 1, "the detached member reported itself at once")

    // Closing the producer detaches the open member, so the group completes.
    await errQueue.close()
    await collecting
    assert.strictEqual(errors.length, 2)

    const resultQueue = new ProducerResultQueue<number, number>(new ResultPersistentQueue())
    const resultGroup = await resultQueue.addAll([{ data: 1 }])
    assert.strictEqual(resultGroup.numPending, 0)
    await resultGroup.wait()
  })
})

describe("producer lengths, purge and close", () => {
  test("len, isFull, purge and close are async and honest", async () => {
    const storage = new MockPersistentQueue()
    const queue = new ProducerQueue<number>(storage)

    assert.strictEqual(await queue.len(), 0)
    assert.strictEqual(await queue.isFull(), false)
    assert.ok(await queue.add(1, { jobId: "a" }))
    assert.strictEqual(await queue.len(), 1)

    await queue.purge()
    assert.strictEqual(await queue.len(), 0)

    await queue.close()
    assert.strictEqual(await queue.add(2), null, "a closed producer refuses")
  })

  test("purge detaches live id'd handles", async () => {
    const queue = new ProducerQueue<number>(new MockPersistentQueue())
    const job = await queue.add(1, { jobId: "a" })
    assert.ok(job)
    await queue.purge()
    assert.strictEqual(job.isClosed, true, "a purged job never ends on its storage")
    await job.wait()
  })
})

describe("producer priority variants", () => {
  test("priority producers store with enqueueWithPriority and order by priority", async () => {
    const storage = new MockPersistentPriorityQueue()
    const queue = new ProducerPriorityQueue<number>(storage)

    assert.ok(await queue.add(5, 5, { jobId: "low" }))
    assert.ok(await queue.add(1, 1, { jobId: "high" }))
    await assert.throws(() => (storage.enqueue as (payload: string, id: string) => Promise<boolean>)("nope", "x"), /enqueueWithPriority/)

    const first = await storage.dequeue()
    assert.ok(first)
    assert.strictEqual(JSON.parse(first.payload).id, "high")
    const second = await storage.dequeue()
    assert.ok(second)
    assert.strictEqual(JSON.parse(second.payload).id, "low")
  })

  test("err and result priority producers return their handle flavors", async () => {
    const errQueue = new ProducerErrPriorityQueue<number>(new MockPersistentPriorityQueue())
    const errJob = await errQueue.add(1, 3, { jobId: "e" })
    assert.ok(errJob)
    assert.strictEqual(typeof errJob.err, "function")

    const resultQueue = new ProducerResultPriorityQueue<number, number>(
      new MockPersistentPriorityQueue(),
    )
    const resultJob = await resultQueue.add(1, 3, { jobId: "r" })
    assert.ok(resultJob)
    assert.strictEqual(typeof resultJob.result, "function")
  })

  test("priority addAll uses each item's priority", async () => {
    const storage = new SharedStore()
    const queue = new ProducerPriorityQueue<number>(storage)
    const group = await queue.addAll([
      { data: 1, priority: 7, id: "a" },
      { data: 2, priority: 2 },
    ])
    assert.strictEqual(group.numPending, 1) // the unnamed member detached
    const first = await storage.dequeue()
    assert.ok(first)
    assert.strictEqual(JSON.parse(first.payload).id, "", "priority 2 before 7")
    const second = await storage.dequeue()
    assert.ok(second)
    assert.strictEqual(JSON.parse(second.payload).id, "g:a")
  })
})
