import { describe, test } from "node:test"
import { strict as assert } from "node:assert"
import { parseStoredJob, serializeJob } from "../../src/job/job.ts"
import { persistentContract } from "../../src/testing.ts"
import {
  CancelStore,
  MockDistributedQueue,
  MockPersistentPriorityQueue,
  MockPersistentQueue,
} from "../helpers.ts"

// The suite lives in src/testing.ts, exported as @goptics/varmq/testing.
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

// len() counting waiting items only, as Go redisq does: the suite must pass both choices.
persistentContract("MockPersistentQueue, len() waiting only", () => {
  const queue = new MockPersistentQueue()
  queue.len = () => Promise.resolve(queue.items.length)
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

// An async harness, as an adapter on real storage builds one: make, redeliver and cleanup await.
// CancelStore also has acknowledgeResult and acknowledgeCancelled.
const cleaned: CancelStore[] = []
let made = 0
persistentContract("CancelStore (async harness)", async () => {
  await Promise.resolve()
  made++
  const queue = new CancelStore()
  return {
    queue,
    store: (payload, id) => queue.enqueue(payload, id),
    redeliver: async (ackId) => queue.redeliver(ackId),
    refuseAcks: async (refused) => {
      queue.failAcks = refused
    },
    refuseRejects: (refused) => {
      queue.failRejects = refused
    },
    cleanup: async () => {
      await queue.close()
      cleaned.push(queue)
    },
  }
})

describe("persistent notifications", () => {
  test("the async harness ran cleanup after each contract test", () => {
    assert.equal(made, 6, "one harness per contract test")
    assert.equal(cleaned.length, made)
    assert.ok(cleaned.every((q) => q.closed))
  })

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
