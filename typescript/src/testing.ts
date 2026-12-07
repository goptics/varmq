/**
 * @goptics/varmq/testing: the persistent adapter contract suite, for adapter
 * packages. Imports node:test and node:assert; runs under `node --test` and
 * `bun test`. Not part of the root export.
 */
import { describe, test } from "node:test"
import { strict as assert } from "node:assert"
import { JobCell, parseStoredJob, serializeJob } from "./job/job.ts"
import type { IPersistentQueue } from "./storage/interfaces.ts"

/** What the contract suite needs beyond the interface. One fresh harness per test. */
export interface PersistentContractHarness {
  queue: IPersistentQueue
  /** Stores a payload the way the adapter's producer side does (enqueue or enqueueWithPriority). */
  store(payload: string, id: string): Promise<boolean>
  /** Hands a pending item back as a visibility timeout would; false when the ack id is not pending. */
  redeliver(ackId: string): boolean | Promise<boolean>
  /** While true, acknowledge refuses (resolves false) and keeps the item pending. */
  refuseAcks(refused: boolean): void | Promise<void>
  /** While true, reject refuses (resolves false) and keeps the item pending. */
  refuseRejects(refused: boolean): void | Promise<void>
  /** Runs after each test, pass or fail: close clients, drop keys. */
  cleanup?(): void | Promise<void>
}

/**
 * Registers the persistent adapter contract under `describe(name)`: settle
 * outcomes exactly once, treat an unknown or settled ack id as success, keep
 * a refused outcome pending for retry, redeliver an unsettled item, and leave
 * a malformed payload harmless to later pops. `make` builds a fresh, empty
 * harness per test.
 */
export function persistentContract(
  name: string,
  make: () => PersistentContractHarness | Promise<PersistentContractHarness>,
): void {
  // An adapter may count dequeued, unsettled items in len() or not (docs/persistence.md).
  const pendingLen = async (queue: IPersistentQueue, msg: string) => {
    const n = await queue.len()
    assert.ok(n === 0 || n === 1, `${msg}: len ${n}`)
  }

  const run = (body: (h: PersistentContractHarness) => Promise<void>) => async () => {
    const h = await make()
    try {
      await body(h)
    } finally {
      await h.cleanup?.()
    }
  }

  describe(`persistent contract: ${name}`, () => {
    test("stores one item, pops it with an ack id, and acknowledges it", run(async (h) => {
      const { queue } = h
      assert.equal(await h.store(serializeJob("a", 1), "a"), true)
      assert.equal(await queue.len(), 1)

      const item = await queue.dequeue()
      assert.ok(item)
      assert.equal(parseStoredJob(item.payload).data, 1)
      assert.equal(await queue.acknowledge(item.ackId), true)
      assert.equal(await queue.len(), 0)
      assert.equal(await queue.acknowledge(item.ackId), true, "already settled: success, no effect")
      assert.equal(await queue.acknowledge("never-issued"), true, "unknown: success, no effect")
      if (queue.acknowledgeResult) {
        assert.equal(await queue.acknowledgeResult(item.ackId, "1"), true, "acknowledgeResult, settled")
        assert.equal(await queue.acknowledgeResult("never-issued", "1"), true, "acknowledgeResult, unknown")
      }
      if (queue.acknowledgeCancelled) {
        assert.equal(await queue.acknowledgeCancelled(item.ackId, "x"), true, "acknowledgeCancelled, settled")
        assert.equal(await queue.acknowledgeCancelled("never-issued", "x"), true, "acknowledgeCancelled, unknown")
      }
      assert.equal(await queue.len(), 0)
    }))

    test("reject settles the item with its reason and never requeues it", run(async (h) => {
      const { queue } = h
      await h.store(serializeJob("a", 1), "a")
      const item = await queue.dequeue()
      assert.ok(item)

      assert.equal(await queue.reject(item.ackId, "bad data"), true)
      assert.equal(await queue.len(), 0)
      assert.equal(await queue.dequeue(), null)
      assert.equal(await queue.reject(item.ackId, "again"), true, "already settled: success, no effect")
      assert.equal(await queue.reject("never-issued", "x"), true, "unknown: success, no effect")
    }))

    test("a refused ack leaves the item pending, and a retry settles it", run(async (h) => {
      const { queue } = h
      await h.store(serializeJob("a", 1), "a")
      const item = await queue.dequeue()
      assert.ok(item)

      await h.refuseAcks(true)
      assert.equal(await queue.acknowledge(item.ackId), false)
      assert.equal(await queue.dequeue(), null, "pending work is not handed out twice")
      await pendingLen(queue, "refused ack")

      await h.refuseAcks(false)
      assert.equal(await queue.acknowledge(item.ackId), true)
      assert.equal(await queue.len(), 0)
      assert.equal(await h.redeliver(item.ackId), false, "settled: no longer pending")
    }))

    test("a refused reject leaves the item pending, and a retry settles it", run(async (h) => {
      const { queue } = h
      await h.store(serializeJob("a", 1), "a")
      const item = await queue.dequeue()
      assert.ok(item)

      await h.refuseRejects(true)
      assert.equal(await queue.reject(item.ackId, "bad"), false)
      assert.equal(await queue.dequeue(), null, "pending work is not handed out twice")
      await pendingLen(queue, "refused reject")

      await h.refuseRejects(false)
      assert.equal(await queue.reject(item.ackId, "bad"), true)
      assert.equal(await queue.len(), 0)
      assert.equal(await h.redeliver(item.ackId), false, "settled: no longer pending")
    }))

    test("redelivery hands the same payload back under a new ack id", run(async (h) => {
      const { queue } = h
      await h.store(serializeJob("a", 1), "a")
      const first = await queue.dequeue()
      assert.ok(first)

      assert.equal(await h.redeliver(first.ackId), true)
      const second = await queue.dequeue()
      assert.ok(second)
      assert.equal(second.payload, first.payload)
      assert.equal(await queue.acknowledge(first.ackId), true, "a late ack of the old attempt: success, no effect")
      assert.equal(await queue.dequeue(), null, "the second attempt is not handed out again")
      await pendingLen(queue, "second attempt pending")
      assert.equal(await queue.acknowledge(second.ackId), true)
      assert.equal(await queue.len(), 0)
    }))

    test("a malformed payload stays pending without blocking later pops", run(async (h) => {
      const { queue } = h
      await h.store("{not json", "bad")
      await h.store(serializeJob("good", 2), "good")

      const bad = await queue.dequeue()
      assert.ok(bad)
      assert.throws(() => parseStoredJob(bad.payload))

      const good = await queue.dequeue()
      assert.ok(good)
      const cell = parseStoredJob(good.payload) as JobCell<number>
      assert.equal(cell.data, 2)
      assert.equal(await queue.acknowledge(good.ackId), true)
      assert.equal(await queue.dequeue(), null, "the malformed item is not handed out again")
      assert.equal(await h.redeliver(bad.ackId), true, "the malformed item remains pending for retry")
    }))
  })
}
