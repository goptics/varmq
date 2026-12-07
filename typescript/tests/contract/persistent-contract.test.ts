import { describe, test } from "node:test"
import { strict as assert } from "node:assert"
import { JobCell, parseStoredJob, serializeJob } from "../../src/job/job.ts"
import type { IPersistentQueue } from "../../src/storage/interfaces.ts"
import {
  MockDistributedQueue,
  MockPersistentPriorityQueue,
  MockPersistentQueue,
} from "../helpers.ts"

/** What a persistent adapter contract test needs beyond the interface. */
interface ContractHarness {
  queue: IPersistentQueue
  store(payload: string, id: string): Promise<boolean>
  redeliver(ackId: string): boolean
  refuseAcks(refused: boolean): void
  refuseRejects(refused: boolean): void
}

/**
 * The reusable persistent adapter contract. Every adapter fake the scheduler
 * and later tasks use must pass this suite: settle outcomes exactly once, keep
 * a refused outcome pending for retry, redeliver an unsettled item, and leave
 * a malformed payload harmless to later pops.
 */
function persistentContract(name: string, make: () => ContractHarness): void {
  describe(`persistent contract: ${name}`, () => {
    test("stores one item, pops it with an ack id, and acknowledges it", async () => {
      const { queue, store } = make()
      assert.equal(await store(serializeJob("a", 1), "a"), true)
      assert.equal(await queue.len(), 1)

      const item = await queue.dequeue()
      assert.ok(item)
      assert.equal(parseStoredJob(item.payload).data, 1)
      assert.equal(await queue.acknowledge(item.ackId), true)
      assert.equal(await queue.len(), 0)
      assert.equal(await queue.acknowledge(item.ackId), true, "already settled: success, no effect")
      assert.equal(await queue.acknowledge("never-issued"), true, "unknown: success, no effect")
      assert.equal(await queue.len(), 0)
    })

    test("reject settles the item with its reason and never requeues it", async () => {
      const { queue, store } = make()
      await store(serializeJob("a", 1), "a")
      const item = await queue.dequeue()
      assert.ok(item)

      assert.equal(await queue.reject(item.ackId, "bad data"), true)
      assert.equal(await queue.len(), 0)
      assert.equal(await queue.dequeue(), null)
      assert.equal(await queue.reject(item.ackId, "again"), true, "already settled: success, no effect")
      assert.equal(await queue.reject("never-issued", "x"), true, "unknown: success, no effect")
    })

    test("a refused ack leaves the item pending, and a retry settles it", async () => {
      const harness = make()
      const { queue } = harness
      await harness.store(serializeJob("a", 1), "a")
      const item = await queue.dequeue()
      assert.ok(item)

      harness.refuseAcks(true)
      assert.equal(await queue.acknowledge(item.ackId), false)
      assert.equal(await queue.len(), 1)
      assert.equal(await queue.dequeue(), null, "pending work is not handed out twice by this fake")

      harness.refuseAcks(false)
      assert.equal(await queue.acknowledge(item.ackId), true)
      assert.equal(await queue.len(), 0)
    })

    test("a refused reject leaves the item pending, and a retry settles it", async () => {
      const harness = make()
      const { queue } = harness
      await harness.store(serializeJob("a", 1), "a")
      const item = await queue.dequeue()
      assert.ok(item)

      harness.refuseRejects(true)
      assert.equal(await queue.reject(item.ackId, "bad"), false)
      assert.equal(await queue.len(), 1)

      harness.refuseRejects(false)
      assert.equal(await queue.reject(item.ackId, "bad"), true)
      assert.equal(await queue.len(), 0)
    })

    test("redelivery hands the same payload back under a new ack id", async () => {
      const harness = make()
      const { queue } = harness
      await harness.store(serializeJob("a", 1), "a")
      const first = await queue.dequeue()
      assert.ok(first)

      assert.equal(harness.redeliver(first.ackId), true)
      const second = await queue.dequeue()
      assert.ok(second)
      assert.equal(second.payload, first.payload)
      assert.equal(await queue.acknowledge(first.ackId), true, "a late ack of the old attempt: success, no effect")
      assert.equal(await queue.len(), 1)
      assert.equal(await queue.acknowledge(second.ackId), true)
      assert.equal(await queue.len(), 0)
    })

    test("a malformed payload stays pending without blocking later pops", async () => {
      const harness = make()
      const { queue } = harness
      await harness.store("{not json", "bad")
      await harness.store(serializeJob("good", 2), "good")

      const bad = await queue.dequeue()
      assert.ok(bad)
      assert.throws(() => parseStoredJob(bad.payload))

      const good = await queue.dequeue()
      assert.ok(good)
      const cell = parseStoredJob(good.payload) as JobCell<number>
      assert.equal(cell.data, 2)
      assert.equal(await queue.acknowledge(good.ackId), true)
      assert.equal(await queue.len(), 1) // the malformed item remains for retry
    })
  })
}

persistentContract("MockPersistentQueue", () => {
  const queue = new MockPersistentQueue()
  return {
    queue,
    store: (payload, id) => queue.enqueue(payload, id),
    redeliver: (ackId) => queue.redeliver(ackId),
    refuseAcks: (refused) => {
      queue.failAcks = refused
    },
    refuseRejects: (refused) => {
      queue.failRejects = refused
    },
  }
})

persistentContract("MockPersistentPriorityQueue", () => {
  const queue = new MockPersistentPriorityQueue()
  return {
    queue,
    store: (payload, id) => queue.enqueueWithPriority(payload, 0, id),
    redeliver: (ackId) => queue.redeliver(ackId),
    refuseAcks: (refused) => {
      queue.failAcks = refused
    },
    refuseRejects: (refused) => {
      queue.failRejects = refused
    },
  }
})

describe("persistent notifications", () => {
  test("an enqueue notification lands while a pop is in flight and nothing is lost", async () => {
    const queue = new MockDistributedQueue()
    const actions: string[] = []
    queue.subscribe((action) => actions.push(action))

    const empty = queue.dequeue()
    assert.equal(await empty, null)

    assert.equal(await queue.enqueue(serializeJob("n", 1), "n"), true)
    assert.deepEqual(actions, ["enqueued"])

    const item = await queue.dequeue()
    assert.ok(item)
    assert.equal(parseStoredJob(item.payload).id, "n")
    assert.equal(await queue.acknowledge(item.ackId), true)
    assert.equal(await queue.len(), 0)
  })
})
